import { adminData as supabase } from "@/lib/supabase-admin";
import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/require-user";
import { getStripe } from "@/lib/stripe";

/**
 * Where Stripe sends the DJ back at the end of Express onboarding.
 *
 * IDENTITY COMES FROM THE SESSION. Until 2026-12-09 this route took `user_id`
 * off the query string, so opening
 *   /api/stripe/connect/return?user_id=<somebody else>
 * marked THAT DJ's payouts as ready, and checkout trusts that flag when it
 * decides where a fan's money goes. The session cookie is SameSite=Lax, so it
 * rides along on Stripe's top-level redirect back here.
 *
 * REDIRECTS STAY ON THE HOST THE DJ IS ON. The fallback used to be
 * https://nostalgic-requests.vercel.app, a retired deployment that now answers
 * 402 DEPLOYMENT_DISABLED, so a DJ finishing onboarding landed on a dead page.
 *
 * The readiness rule (charges_enabled OR details_submitted) is unchanged here on
 * purpose: nothing else updates the flag yet (the webhook handles no
 * account.updated), so a stricter rule would strand DJs whose verification
 * finishes after they close this tab.
 */
export async function GET(req: NextRequest) {
  const base = new URL(req.url).origin;

  try {
    const auth = await requireUser();
    if (!auth.ok) {
      // A browser redirect target, not an API call: a JSON 401 would show as raw text.
      return NextResponse.redirect(`${base}/login`);
    }
    const userId = auth.ctx.user.id;

    // 1. Fetch Profile
    const { data: profile, error: profileError } = await supabase
      .from("dj_profiles")
      .select("stripe_account_id")
      .eq("user_id", userId)
      .maybeSingle();

    if (profileError) {
      // A failed read is not "no account": say so instead of telling a DJ who
      // just finished onboarding that we cannot find their account.
      console.error("[Connect Return] Profile lookup failed:", profileError.message);
      return NextResponse.redirect(`${base}/dashboard/settings?error=server_error`);
    }

    if (!profile?.stripe_account_id) {
      return NextResponse.redirect(`${base}/dashboard/settings?error=no_account_found`);
    }

    // 2. Verify with Stripe
    const account = await getStripe().accounts.retrieve(profile.stripe_account_id);

    // Allow if charges enabled OR if they submitted details (pending verification)
    if (account.charges_enabled || account.details_submitted) {
      const { error: updateError } = await supabase
        .from("dj_profiles")
        // The live column is INTEGER: write 1, not a boolean.
        .update({ stripe_onboarding_complete: 1 })
        .eq("user_id", userId);

      if (updateError) {
        // A failed write used to show the DJ a success page while checkout kept refusing their fans.
        console.error("[Connect Return] Readiness write failed:", updateError.message);
        return NextResponse.redirect(`${base}/dashboard/settings?error=server_error`);
      }
      return NextResponse.redirect(`${base}/dashboard/settings?onboarding=success`);
    }
    // They likely clicked "Skip this for now" or just closed the window
    return NextResponse.redirect(`${base}/dashboard/settings?onboarding=incomplete`);
  } catch (error: any) {
    console.error("[Connect Return] Error:", error?.message ?? error);
    return NextResponse.redirect(`${base}/dashboard/settings?error=server_error`);
  }
}
