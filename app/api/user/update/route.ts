import { NextRequest, NextResponse } from "next/server";
import { adminData as supabase } from "@/lib/supabase-admin";
import { requireUser } from "@/lib/require-user";

/**
 * Update the SIGNED-IN DJ's own profile.
 *
 * The target user comes from the session. Until 2026-08-16 `userId` was read
 * from the request body and everything ran through the service-role client with
 * no session check, so an unauthenticated POST could overwrite any DJ's profile
 * row AND their Supabase auth user_metadata, with the victim chosen by a body
 * field.
 *
 * The remaining body fields are the caller's own profile content and stay
 * caller-supplied — they are destructured explicitly rather than spread, so a
 * client cannot smuggle extra columns into the upsert.
 */
export async function POST(req: NextRequest) {
    try {
        const auth = await requireUser();
        if (!auth.ok) return auth.res;

        const userId = auth.ctx.user.id;
        const body = await req.json();
        const { dj_name, full_name, phone, bio, profile_image_url } = body;

        // 1. The email comes from the session.
        //
        // This used to ask Supabase Auth (auth.admin.getUserById). Supabase is
        // retired and its host no longer resolves, so the lookup failed and
        // every profile save answered 500 before touching the database.
        const email = auth.ctx.user.email;

        if (!email) {
            return NextResponse.json({ error: "Session has no email" }, { status: 400 });
        }

        // 2. Upsert Profile Row (DB)
        const { error: dbError } = await supabase.from("dj_profiles")
            .upsert({
                user_id: userId,
                email: email,
                dj_name,
                full_name,
                // `username` is deliberately not written. It used to be
                // regenerated as "<name>-<random 0-999>" on every save, so a
                // DJ's username changed each time they edited their bio. The
                // column is nullable, so a new row does not need it.
                phone,
                bio,
                profile_image_url,
                updated_at: new Date().toISOString()
            }, { onConflict: "user_id" }); 
            // Note: Supabase-js upsert updates ALL columns provided in the object if conflict matches.

        if (dbError) {
            console.error("Profile DB Upsert Failed:", dbError);
            throw dbError;
        }

        // This step used to mirror the fields into Supabase Auth user_metadata.
        // Supabase is retired, so there is nothing to mirror into. The Turso
        // session carries only id and email (api/auth/turso-me), so the
        // dashboard's name and photo fall back to dj_profiles, written above.

        return NextResponse.json({ success: true });
    } catch(err: any) {
        // Log the detail, return a generic message — the raw error names
        // columns and constraints the caller has no business seeing.
        console.error("Profile update failed (API):", err);
        return NextResponse.json({ error: "Could not update profile" }, { status: 500 });
    }
}
