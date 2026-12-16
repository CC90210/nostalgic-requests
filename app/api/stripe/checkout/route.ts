import { adminData as supabase } from "@/lib/supabase-admin";
import { NextRequest, NextResponse } from "next/server";
import { getStripe } from "@/lib/stripe";
import { z } from "zod";
import { getTursoClient } from "@/lib/turso-client";
import { checkoutBuckets, withinLimits } from "@/lib/request-limits";
import { isPlatformOwner } from "@/lib/platform";


const checkoutSchema = z.object({
  requestId: z.string().uuid(),
  eventSlug: z.string().min(1).max(100),
  requesterEmail: z.string().email().max(254).optional().or(z.literal("")),
});

/**
 * Short, stable tag for the checkout parameters that can differ between two
 * attempts at paying for the same request: the site the fan is on (it builds the
 * return URLs), the event slug the page sent, the email the fan typed, and where
 * the money goes. Stripe rejects a reused idempotency key whose parameters
 * changed, so the key has to vary with exactly these. Hashing keeps the email out
 * of Stripe's idempotency-key log. FNV-1a is 32 bits and not a security hash: on
 * the rare collision between two different sets of details for the same request,
 * Stripe answers with an idempotency error, which surfaces as the 400 below; it
 * never hands back a session built from the other details.
 */
function attemptTag(...parts: Array<string | undefined>): string {
  let h = 0x811c9dc5;
  const s = parts.map((p) => p ?? "").join("\n");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export async function POST(request: NextRequest) {
  try {
    // Counted per network (cf-connecting-ip) in Turso, not in Worker memory
    // (lib/request-limits.ts). A limiter that cannot count refuses.
    const db = getTursoClient();
    if (!db) {
      console.error("Checkout: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN are not set.");
      return NextResponse.json({ error: "Checkout is unavailable right now. Please try again." }, { status: 503 });
    }
    let allowed: boolean;
    try {
      allowed = await withinLimits(db, checkoutBuckets(request.headers));
    } catch (err) {
      console.error("Checkout: rate limit check failed; refusing:", err);
      return NextResponse.json({ error: "Checkout is unavailable right now. Please try again." }, { status: 503 });
    }
    if (!allowed) {
      return NextResponse.json({ error: "Too many requests. Please wait a moment." }, { status: 429 });
    }

    const body = await request.json();

    const validation = checkoutSchema.safeParse(body);
    if (!validation.success) {
      return NextResponse.json({ error: "Invalid request data" }, { status: 400 });
    }

    const { requestId, eventSlug, requesterEmail } = validation.data;
    const stripe = getStripe();
    const siteOrigin = new URL(request.url).origin;

    const { data: reqData, error: reqError } = await supabase
      .from("requests")
      .select("*")
      .eq("id", requestId)
      .single();

    if (reqError || !reqData) {
      console.error("Checkout: Request not found", requestId);
      return NextResponse.json({ error: "Request not found" }, { status: 404 });
    }

    // A request that is already paid must never reach Stripe a second time, or
    // the fan could be charged twice for one song.
    if (reqData.is_paid) {
      return NextResponse.json(
        { error: "This request has already been paid for." },
        { status: 409 }
      );
    }

    const { data: eventData, error: eventError } = await supabase
      .from("events")
      .select("user_id, status")
      .eq("id", reqData.event_id)
      .maybeSingle();

    // maybeSingle: a missing event comes back as no row and no error, so an error
    // here is a failed lookup (the database, not the event) and must not be
    // reported to the fan or to monitoring as "Event not found".
    if (eventError) {
      console.error("[Checkout API] Event lookup failed:", eventError.message);
      return NextResponse.json(
        { error: "Could not start checkout. Please try again." },
        { status: 500 }
      );
    }
    if (!eventData) {
      return NextResponse.json({ error: "Event not found" }, { status: 404 });
    }

    // Only a LIVE event takes money. The request may have been drafted while the
    // event was live; if the DJ has ended it since, nobody is going to play the song.
    if (eventData.status !== "live") {
      return NextResponse.json({
        error: eventData.status === "ended"
          ? "This event has ended and is no longer taking requests."
          : "This event is not accepting requests yet.",
      }, { status: 403 });
    }

    let destinationAccount = null;
    let isPlatformOwnerCheck = false;
    let djEmail = "";

    if (eventData.user_id) {
      // The DJ's email and payout state both live on dj_profiles, so one query
      // answers both. This used to ask Supabase Auth (auth.admin.getUserById) for
      // the email. Supabase is retired and its host no longer resolves, so the
      // call came back empty: the platform owner was never recognised and
      // their fans were told "This DJ hasn't set up payments yet".
      const { data: profile, error: profileError } = await supabase
        .from("dj_profiles")
        .select("email, stripe_account_id, stripe_onboarding_complete")
        .eq("user_id", eventData.user_id)
        .maybeSingle();

      if (profileError) {
        // The Turso client returns errors rather than throwing them; a dropped
        // error would read as "no profile" and refuse a DJ who is set up.
        console.error("[Checkout API] Profile lookup failed:", profileError.message);
        return NextResponse.json(
          { error: "Could not start checkout. Please try again." },
          { status: 500 }
        );
      }

      djEmail = profile?.email || "";
      if (djEmail && isPlatformOwner(djEmail)) {
        isPlatformOwnerCheck = true;
        destinationAccount = "PLATFORM_OWNER";
      }

      if (!isPlatformOwnerCheck) {
        if (profile?.stripe_account_id && profile?.stripe_onboarding_complete) {
          destinationAccount = profile.stripe_account_id;
        } else {
          return NextResponse.json(
            { error: "This DJ hasn't set up payments yet. Please ask them to complete setup." },
            { status: 400 }
          );
        }
      }
    }

    if (!destinationAccount) {
      return NextResponse.json({ error: "Payment setup incomplete for this event." }, { status: 400 });
    }

    // Kept in a variable because the idempotency key below has to vary with it.
    const customerEmail = requesterEmail || reqData.requester_email || undefined;

    const amount = reqData.amount_paid;
    let description = "Song Request";
    if (reqData.has_priority) description += " + Priority";
    if (reqData.has_shoutout) description += " + Shoutout";
    if (reqData.has_guaranteed_next) description += " + Guaranteed Next";

    const sessionParams: any = {
      payment_method_types: ["card"],
      mode: "payment",
      line_items: [
        {
          price_data: {
            currency: "usd",
            product_data: {
              name: `Request: ${reqData.song_title}`,
              description: description,
              images: reqData.song_artwork_url ? [reqData.song_artwork_url] : [],
            },
            unit_amount: Math.round(amount * 100),
          },
          quantity: 1,
        },
      ],
      metadata: {
        request_id: requestId,
        event_slug: eventSlug || "unknown",
      },
      // Back to the host the fan is on. NEXT_PUBLIC_APP_URL is not trusted for this: the live Connect flow
      // resolved its base to a retired Vercel deployment (402 DEPLOYMENT_DISABLED), and unset it would
      // make "undefined/e/...".
      success_url: `${siteOrigin}/e/${encodeURIComponent(eventSlug)}/success?session_id={CHECKOUT_SESSION_ID}&song=${encodeURIComponent(reqData.song_title)}&artist=${encodeURIComponent(reqData.song_artist)}`,
      cancel_url: `${siteOrigin}/e/${encodeURIComponent(eventSlug)}`,
      customer_email: customerEmail,
    };

    if (!isPlatformOwnerCheck) {
      sessionParams.payment_intent_data = {
        transfer_data: {
          destination: destinationAccount,
        },
        application_fee_amount: Math.round(amount * 100 * 0.05),
      };
    }

    try {
      // A replayed submit with the same details gets the SAME session back instead
      // of a second one the fan could also pay. The key varies with the details
      // that can change between attempts (see attemptTag), so a corrected email
      // still gets through rather than hitting Stripe's "same key, different
      // parameters" rejection. Once the request is paid, the is_paid check above
      // refuses any new session. Two sessions opened before that could both be
      // paid; the webhook records only the first.
      const session = await stripe.checkout.sessions.create(sessionParams, {
        idempotencyKey: `checkout_${requestId}_${attemptTag(siteOrigin, eventSlug, customerEmail, destinationAccount)}`,
      });
      return NextResponse.json({ url: session.url, sessionId: session.id });
    } catch (stripeErr: any) {
      console.error("Stripe Session Error:", stripeErr);
      return NextResponse.json({ error: "Transaction initiation failed." }, { status: 400 });
    }

  } catch (error: any) {
    console.error("[Checkout API] Error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
