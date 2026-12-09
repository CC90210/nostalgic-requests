/**
 * Read a request body, refusing it once it passes `cap` bytes.
 *
 * `req.formData()` buffers the whole body before anything can look at its size, and a request sent without a
 * Content-Length header (chunked transfer) passes a header check. Counting the bytes as they arrive stops an
 * oversized upload at the cap, instead of after the Worker has held all of it in memory.
 *
 * Returns the body's bytes, or null when the body is larger than `cap`; the rest of the stream is then cancelled
 * unread.
 */
export async function readBodyCapped(req: Request, cap: number): Promise<ArrayBuffer | null> {
    if (!req.body) return new ArrayBuffer(0);
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > cap) {
            // The caller answers 413 whatever cancel() does; a failed cancel only means the stream already ended.
            await reader.cancel().catch(() => undefined);
            return null;
        }
        chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return out.buffer as ArrayBuffer;
}
