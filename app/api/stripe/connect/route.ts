import { adminData as supabase } from "@/lib/supabase-admin";
import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/require-user";
import { isPlatformOwner } from "@/lib/platform";
import { getStripe } from "@/lib/stripe";

type PayoutProfile = {
  stripe_account_id: string | null;
  email: string | null;
  dj_name: string | null;
};

/**
 * Short tag for the account details sent to Stripe (the same FNV-1a scheme as
 * checkout's attemptTag). Stripe rejects a reused idempotency key whose
 * parameters changed, so a DJ who renames "New DJ" before retrying would
 * otherwise be locked out for 24 hours. Hashing keeps the email out of Stripe's
 * idempotency-key log.
 */
function detailsTag(...parts: Array<string | null | undefined>): string {
  let h = 0x811c9dc5;
  const s = parts.map((p) => p ?? "").join("\n");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * Stripe Connect onboarding for the SIGNED-IN DJ.
 *
 * Identity comes from the session, never from the request body. Until
 * 2026-08-16 this handler read `userId` and `email` off `req.json()` and ran
 * every query through the service-role client with no session check at all, so
 * an unauthenticated POST could mint an Express onboarding link bound to any
 * DJ's payout account — and the platform-owner guard compared an email supplied
 * by the same caller, so omitting `email` skipped it entirely.
 *
 * `stripe/checkout/route.ts` already did this correctly (it resolves the email
 * from the auth record, then calls isPlatformOwner). This route now matches.
 */
export async function POST(req: NextRequest) {
  try {
    const auth = await requireUser();
    if (!auth.ok) return auth.res;

    const userId = auth.ctx.user.id;
    const email = auth.ctx.user.email;

    // SUPER ADMIN BLOCK — the email is the session's, so this cannot be skipped
    // by omitting a field.
    if (isPlatformOwner(email)) {
        console.log("Platform Owner attempted Connect. Blocking.");
        return NextResponse.json({ error: "Platform Owner cannot connect as a sub-account." }, { status: 400 });
    }

    // 1. Get Profile
    const initial = await supabase
      .from("dj_profiles")
      .select("stripe_account_id, email, dj_name")
      .eq("user_id", userId)
      .maybeSingle();

    if (initial.error) {
      // The Turso client returns errors rather than throwing them. Dropping this
      // one made a failed read look like a missing profile, which sent a real DJ
      // down the self-heal below and renamed them "New DJ".
      console.error("[Connect] Profile lookup failed:", initial.error.message);
      return NextResponse.json({ error: "Could not load your profile." }, { status: 500 });
    }

    let profile: PayoutProfile | null = initial.data;

    // SELF HEALING PROTOCOL
    if (!profile) {
      console.log(`[Connect] Profile missing for ${userId}. Initiating Self-Healing...`);
      // INSERT, not upsert. An upsert keyed on user_id rewrites every column it
      // is given, so a second request racing this one would stamp "New DJ" over
      // a name the DJ had already chosen.
      const { data: newProfile, error: createError } = await supabase
        .from("dj_profiles")
        .insert({
            user_id: userId,
            email: email || undefined,
            dj_name: "New DJ"
        })
        .select("stripe_account_id, email, dj_name")
        .single();

      if (createError) {
        // Losing the insert race is not a failure: re-read the winning row.
        const { data: raced } = await supabase
          .from("dj_profiles")
          .select("stripe_account_id, email, dj_name")
          .eq("user_id", userId)
          .maybeSingle();

        if (!raced) {
          console.error("Self-healing failed:", createError.message);
          return NextResponse.json({ error: "Failed to create profile automatically." }, { status: 500 });
        }
        profile = raced;
      } else {
        profile = newProfile;
      }
    }

    if (!profile) {
      return NextResponse.json({ error: "Failed to create profile automatically." }, { status: 500 });
    }

    // Was `require("stripe")` + `new Stripe(...)`, which skipped the API version
    // every other Stripe call here is pinned to (lib/stripe.ts). connect/return
    // reads the account this route creates, so both now use the same client.
    const stripeServer = getStripe();

    let accountId = profile.stripe_account_id;

    // 2. Create Stripe Account if missing
    if (!accountId) {
      try {
          const account = await stripeServer.accounts.create({
            type: "express",
            country: "US", // Default
            email: profile.email || undefined,
            capabilities: {
              card_payments: { requested: true }, // REQUIRED for transfers to work
              transfers: { requested: true },
            },
            business_profile: {
              name: profile.dj_name || "DJ Platform User",
            },
            // Ties the Stripe account back to its DJ, from Stripe's side too.
            metadata: { user_id: userId },
          }, {
            // A double-click used to create a SECOND Express account and orphan
            // the first. Keyed on the user and the details sent, so a retry gets
            // the same account back, while a retry with a changed name or email
            // goes through instead of hitting Stripe's "same key, different
            // parameters" rejection.
            idempotencyKey: `connect_account_${userId}_${detailsTag(profile.email, profile.dj_name)}`,
          });
          accountId = account.id;

          // Save to DB
          const { error: saveError } = await supabase
            .from("dj_profiles")
            .update({ stripe_account_id: accountId })
            .eq("user_id", userId);

          if (saveError) {
            // The account exists at Stripe but is not recorded here. Stop rather
            // than hand over an onboarding link for an account this platform has
            // already lost track of. A retry within 24 hours gets the same account
            // back (idempotency key above) and saves it.
            console.error("[Connect] Failed to save stripe_account_id:", saveError.message);
            return NextResponse.json(
              { error: "Could not save your payment account. Please try again." },
              { status: 500 }
            );
          }

      } catch (stripeErr: any) {
          console.error("Stripe Account Creation Failed:", stripeErr);
          return NextResponse.json(
              { error: `Stripe Configuration Error: ${stripeErr.message}` }, 
              { status: 400 }
          );
      }
    }

    // 3. Create Account Link (Onboarding)
    try {
        // Back to the host the DJ is on. The old fallback, nostalgic-requests.vercel.app, is a retired
        // deployment (402 DEPLOYMENT_DISABLED). The return route reads the DJ from the session, so no
        // user_id rides in the URL.
        const appUrl = new URL(req.url).origin;
        const refreshUrl = `${appUrl}/dashboard/settings?onboarding=canceled`;
        const returnUrl = `${appUrl}/api/stripe/connect/return`;

        const accountLink = await stripeServer.accountLinks.create({
          account: accountId,
          refresh_url: refreshUrl,
          return_url: returnUrl,
          type: "account_onboarding",
        });

        return NextResponse.json({ url: accountLink.url });
    } catch (linkErr: any) {
         console.error("Stripe Link Creation Failed:", linkErr);
         return NextResponse.json(
            { error: `Stripe Link Error: ${linkErr.message}` }, 
            { status: 400 }
        );
    }

  } catch (error: unknown) {
    // Log the detail, return a generic message: a raw error here can name
    // tables, columns or configuration the caller has no business seeing.
    console.error("Stripe Connect Fatal Error:", error);
    return NextResponse.json({ error: "Could not start payment setup. Please try again." }, { status: 500 });
  }
}
