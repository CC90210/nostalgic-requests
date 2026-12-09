import { adminData as supabase } from "@/lib/supabase-admin";
import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/require-user";
import { isPlatformOwner } from "@/lib/platform";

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
    let { data: profile } = await supabase
      .from("dj_profiles")
      .select("stripe_account_id, email, dj_name")
      .eq("user_id", userId)
      .single();

    // SELF HEALING PROTOCOL
    if (!profile) {
      console.log(`[Connect] Profile missing for ${userId}. Initiating Self-Healing...`);
      const { data: newProfile, error: createError } = await supabase
        .from("dj_profiles")
        .upsert({ 
            user_id: userId, 
            email: email || undefined, 
            dj_name: "New DJ" 
        }, { onConflict: "user_id" })
        .select()
        .single();

      if (createError) {
        console.error("Self-healing failed:", createError);
        return NextResponse.json({ error: "Failed to create profile automatically." }, { status: 500 });
      }
      profile = newProfile;
    }

    // Initialize Stripe Server-Side
    const Stripe = require("stripe");
    const stripeServer = new Stripe(process.env.STRIPE_SECRET_KEY!);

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
          });
          accountId = account.id;

          // Save to DB
          await supabase
            .from("dj_profiles")
            .update({ stripe_account_id: accountId })
            .eq("user_id", userId);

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

  } catch (error: any) {
    console.error("Stripe Connect Fatal Error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
