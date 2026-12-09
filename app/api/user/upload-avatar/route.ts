import { NextRequest, NextResponse } from "next/server";
import { adminData as supabase } from "@/lib/supabase-admin";
import { r2Configured } from "@/lib/r2-storage";
import { requireUser } from "@/lib/require-user";
import { readBodyCapped } from "@/lib/read-body-capped";

/**
 * Upload the SIGNED-IN DJ's profile picture.
 *
 * Until 2026-12-09 this route had no session check and took `userId` and the file's type and extension from the
 * form, so anyone could store any file (an .html page served as text/html, say) in the public avatars bucket under
 * any DJ's id. Now:
 *  - the caller must be signed in, and the object is keyed by the session's user id (the form's userId is ignored);
 *  - the type is read from the file's first bytes (PNG, JPEG or WebP only), never from the browser's claim or the
 *    file name, and the stored content type and extension come from that check;
 *  - the 5 MB limit the settings page promises is enforced here too.
 */

const MAX_BYTES = 5 * 1024 * 1024;
// The whole request may be a little larger than the file: the allowance covers the multipart wrapping around it.
const MAX_BODY_BYTES = MAX_BYTES + 64 * 1024;

function startsWith(bytes: Uint8Array, offset: number, sig: number[]): boolean {
    if (bytes.length < offset + sig.length) return false;
    return sig.every((b, i) => bytes[offset + i] === b);
}

function imageKind(bytes: Uint8Array): { mime: string; ext: string } | null {
    if (startsWith(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { mime: "image/png", ext: "png" };
    if (startsWith(bytes, 0, [0xff, 0xd8, 0xff])) return { mime: "image/jpeg", ext: "jpg" };
    // RIFF....WEBP
    if (startsWith(bytes, 0, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, 8, [0x57, 0x45, 0x42, 0x50])) {
        return { mime: "image/webp", ext: "webp" };
    }
    return null;
}

export async function POST(req: NextRequest) {
    const auth = await requireUser();
    if (!auth.ok) return auth.res;
    const userId = auth.ctx.user.id;

    // Refuse a body that declares itself too large before reading any of it. The exact file size is checked again
    // below.
    const declared = Number(req.headers.get("content-length") || 0);
    if (declared > MAX_BODY_BYTES) {
        return NextResponse.json({ error: "Image too large. Max 5MB." }, { status: 413 });
    }

    try {
        // Count the bytes as they arrive: a body sent without Content-Length (chunked) passes the header check
        // above, and req.formData() would buffer all of it before the file-size check below could run.
        const body = await readBodyCapped(req, MAX_BODY_BYTES);
        if (body === null) {
            return NextResponse.json({ error: "Image too large. Max 5MB." }, { status: 413 });
        }
        const formData = await new Response(body, {
            headers: { "content-type": req.headers.get("content-type") ?? "" },
        }).formData();
        const file = formData.get("file");

        if (!file || typeof file === "string") {
            return NextResponse.json({ error: "Missing file" }, { status: 400 });
        }
        if (file.size > MAX_BYTES) {
            return NextResponse.json({ error: "Image too large. Max 5MB." }, { status: 413 });
        }

        const bytes = new Uint8Array(await file.arrayBuffer());
        const kind = imageKind(bytes);
        if (!kind) {
            return NextResponse.json({ error: "Upload a PNG, JPEG or WebP image." }, { status: 415 });
        }

        // 1. Ensure "avatars" bucket exists.
        // Supabase-only ceremony: on R2 the bucket is provisioned once, out of
        // band, and the adapter refuses listBuckets rather than returning an
        // empty list that would read as "no buckets exist" and trigger a
        // pointless create attempt on every upload.
        if (!r2Configured()) {
            const { data: buckets } = await supabase.storage.listBuckets();
            const avatarBucket = buckets?.find(b => b.name === "avatars");

            if (!avatarBucket) {
                const { error: createError } = await supabase.storage.createBucket("avatars", {
                    public: true,
                    fileSizeLimit: MAX_BYTES,
                    allowedMimeTypes: ["image/png", "image/jpeg", "image/webp"]
                });
                if (createError) {
                    console.error("Bucket creation failed:", createError);
                }
            }
        }

        // 2. Upload under the session's id, with the type the bytes proved.
        const fileName = `${userId}-${Date.now()}.${kind.ext}`;
        const { error: uploadError } = await supabase.storage
            .from("avatars")
            .upload(fileName, Buffer.from(bytes), {
                contentType: kind.mime,
                upsert: true
            });

        if (uploadError) {
            throw new Error(`Storage Error: ${uploadError.message}`);
        }

        // 3. Generate Public URL
        const { data: { publicUrl } } = supabase.storage
            .from("avatars")
            .getPublicUrl(fileName);

        return NextResponse.json({ success: true, url: publicUrl });

    } catch (err: any) {
        // The detail goes to the log; the browser gets a plain message, not storage internals.
        console.error("Server Upload Error:", err);
        return NextResponse.json({ error: "Upload failed. Please try again." }, { status: 500 });
    }
}
