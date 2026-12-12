import { adminData as supabase } from "@/lib/supabase-admin";
import { headers } from "next/headers";
import Stripe from "stripe";
import { getStripe } from "@/lib/stripe";

/**
 * The Stripe client is built INSIDE the handler, never at module scope.
 *
 * `new Stripe(process.env.STRIPE_SECRET_KEY as string)` used to run at import
 * time. `next build` imports every route to collect its page data, and that step
 * has no STRIPE_SECRET_KEY, so the constructor threw "Neither apiKey nor
 * config.authenticator provided" and failed the build. That is why every GitHub
 * Actions run on main has failed since August. The `Stripe` import above is for
 * types only.
 *
 * Status codes are chosen for Stripe's retry rules: any 2xx tells Stripe the
 * event is done and it never sends it again; anything else is retried for days.
 * So a failed database write answers 500 (retry; the is_paid check makes the
 * replay safe), and an event about a request this database has never heard of
 * answers 200 (a retry cannot make that row appear).
 */
export async function POST(req: Request) {
    const body = await req.text();
    const signature = (await headers()).get("stripe-signature") as string;
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

    if (!webhookSecret) {
        console.error("STRIPE_WEBHOOK_SECRET is not set");
        return new Response("Webhook configuration error", { status: 500 });
    }

    // A missing secret key is a configuration fault: 500 keeps the event in
    // Stripe's retry queue. Falling through to the signature catch below would
    // answer 400, and every payment during the outage would be dropped for good.
    let stripe: Stripe;
    try {
        stripe = getStripe();
    } catch (err: unknown) {
        console.error("[Webhook] Stripe client unavailable:", err instanceof Error ? err.message : err);
        return new Response("Webhook configuration error", { status: 500 });
    }

    let event: Stripe.Event;

    try {
        event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
    } catch (err: unknown) {
        console.error(`Webhook Signature Error: ${err instanceof Error ? err.message : err}`);
        return new Response("Invalid signature", { status: 400 });
    }

    // 1. Checkout Success
    if (event.type === "checkout.session.completed") {
        const session = event.data.object as Stripe.Checkout.Session;
        const meta = session.metadata || {};
        const requestId = meta.request_id;

        if (!requestId) {
            console.error("? Missing request_id in metadata.");
            return new Response("Missing request_id", { status: 200 });
        }

        // IDEMPOTENCY CHECK
        const { data: existingRequest, error: lookupError } = await supabase
            .from("requests")
            .select("is_paid, id, status, stripe_session_id")
            .eq("id", requestId)
            .maybeSingle();

        if (lookupError) {
            // The database could not answer. Retry rather than guess.
            console.error("[Webhook] Request lookup failed:", lookupError.message);
            return new Response("Lookup Failed", { status: 500 });
        }

        if (!existingRequest) {
            // Paid for a request this database does not have: its event was
            // deleted while the fan was in checkout (requests cascade with their
            // event), or the session came from another environment. Retrying
            // cannot create the row, so acknowledge it, and log everything needed
            // to refund the fan from the Stripe dashboard.
            console.error(
                `[Webhook] UNMATCHED PAYMENT: session ${session.id}, payment ${String(session.payment_intent)}, ` +
                `${session.amount_total ?? "?"} ${session.currency ?? ""}, unknown request ${requestId}. Refund it in Stripe.`
            );
            return new Response("Unknown request", { status: 200 });
        }

        if (existingRequest.is_paid) {
            console.log(`[Webhook] Request ${requestId} already processed. Skipping.`);
            return new Response("Idempotent Success", { status: 200 });
        }

        // This exact payment was already refunded (is_paid went back to 0 when
        // the refund was recorded). Stripe can deliver an event more than once,
        // and a resend must not mark a refunded request paid again.
        if (existingRequest.status === "refunded" && existingRequest.stripe_session_id === session.id) {
            console.log(`[Webhook] Session ${session.id} was refunded; not marking request ${requestId} paid.`);
            return new Response("Already refunded", { status: 200 });
        }

        console.log(`?? Processing Payment for Request ID: ${requestId}`);

        const { data: updatedReq, error: updateError } = await supabase
            .from("requests")
            .update({
                is_paid: true,
                status: "pending",
                stripe_payment_id: session.payment_intent as string,
                stripe_session_id: session.id
            })
            .eq("id", requestId)
            // Only flips an unpaid row: of two deliveries racing here, one marks
            // it paid and the other matches nothing (and does not count the lead
            // twice).
            .eq("is_paid", false)
            // ...and only if THIS session is not already recorded on the row. A
            // refund sets is_paid back to 0, so the filter above alone would let
            // a delivery that read the row before the refund mark the refunded
            // request paid again. A different, later session still gets through.
            // session.id comes from the signature-checked event; Stripe session
            // ids are letters, digits and underscores, so it is safe in this
            // filter string.
            .or(`stripe_session_id.is.null,stripe_session_id.neq.${session.id}`)
            .select()
            .maybeSingle();

        if (updateError) {
            // 500, NOT 200. A 200 told Stripe the event was handled, so it never
            // retried: the fan's card was charged and the request stayed unpaid,
            // invisible to the DJ. The idempotency check above makes the replay safe.
            console.error("[Webhook] Failed to mark request paid:", updateError.message);
            return new Response("Update Failed", { status: 500 });
        }

        if (!updatedReq) {
            console.log(`[Webhook] Request ${requestId}: already paid or session ${session.id} already recorded (a concurrent delivery). Skipping.`);
            return new Response("Idempotent Success", { status: 200 });
        }

        // Scoped Lead Logic (Multi-Tenant)
        if (updatedReq && updatedReq.requester_phone) {
            const { data: eventData } = await supabase
                .from("events")
                .select("user_id")
                .eq("id", updatedReq.event_id)
                .single();

            const djId = eventData?.user_id;

            if (djId) {
                const amount = updatedReq.amount_paid;
                const email = updatedReq.requester_email || session.customer_details?.email;

                // Find Lead for THIS DJ
                const { data: existingLead } = await supabase
                    .from("leads")
                    .select("*")
                    .eq("user_id", djId)
                    .eq("phone", updatedReq.requester_phone)
                    .maybeSingle();

                // The lead row is built on top of a payment that has already been
                // recorded, so its failure must not fail the webhook and replay
                // the payment write. It IS logged: a dropped lead looks exactly
                // like a DJ with no fans.
                if (existingLead) {
                    const { error: leadErr } = await supabase.from("leads").update({
                        total_spent: (Number(existingLead.total_spent) || 0) + amount,
                        request_count: (existingLead.request_count || 0) + 1,
                        last_seen_at: new Date().toISOString(),
                        email
                    }).eq("id", existingLead.id);
                    if (leadErr) console.error("[Webhook] Lead update failed:", leadErr.message);
                } else {
                    const { error: leadErr } = await supabase.from("leads").insert({
                        user_id: djId,
                        name: updatedReq.requester_name,
                        phone: updatedReq.requester_phone,
                        email,
                        total_spent: amount,
                        request_count: 1,
                        first_seen_at: new Date().toISOString(),
                        last_seen_at: new Date().toISOString()
                    });
                    if (leadErr) console.error("[Webhook] Lead insert failed:", leadErr.message);
                }
            }
        }
    }

    // 2. Refund Handling
    else if (event.type === "charge.refunded") {
        const charge = event.data.object as Stripe.Charge;
        const paymentIntentId = charge.payment_intent as string;

        const { error } = await supabase.from("requests")
            .update({ status: "refunded", is_paid: false })
            .eq("stripe_payment_id", paymentIntentId);

        if (error) {
            // Same rule as above: 500 so Stripe retries, or the refund is
            // never recorded and the DJ's dashboard still counts the money.
            console.error("[Webhook] Failed to process refund:", error.message);
            return new Response("Update Failed", { status: 500 });
        }
    }

    return new Response("Received", { status: 200 });
}
