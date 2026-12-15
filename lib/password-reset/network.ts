/**
 * Who is asking, as a network: the rate-limit key and the network recorded on a
 * reset token, both derived from Cloudflare's `cf-connecting-ip`.
 *
 * Only `cf-connecting-ip` is read. Cloudflare sets it at the edge and replaces any
 * value a client sends; `x-forwarded-for` is client-controlled and would let a
 * caller pick its own rate-limit bucket.
 *
 * IPv6 is keyed on its /64: one subscriber usually holds a whole /64, so keying on
 * the full address would hand an attacker 2^64 fresh buckets. The network stored
 * with a token is coarser on purpose (IPv4 /24, IPv6 /48): enough to tell where a
 * request came from, without keeping anyone's exact address.
 */

export const UNKNOWN_NETWORK = "unknown";

type Parsed = { v: 4; octets: number[] } | { v: 6; hextets: number[] };

function parseIpv4(s: string): number[] | null {
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

function parseIpv6(input: string): number[] | null {
  let s = input.toLowerCase();
  const zone = s.indexOf("%");
  if (zone !== -1) s = s.slice(0, zone);
  // An embedded IPv4 tail (::ffff:192.0.2.1) becomes its two hextets.
  const lastColon = s.lastIndexOf(":");
  if (lastColon !== -1 && s.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4(s.slice(lastColon + 1));
    if (!v4) return null;
    s = `${s.slice(0, lastColon + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const side = (part: string): number[] | null => {
    if (part === "") return [];
    const out: number[] = [];
    for (const h of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(h)) return null;
      out.push(parseInt(h, 16));
    }
    return out;
  };
  const head = side(halves[0]);
  const tail = halves.length === 2 ? side(halves[1]) : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

export function parseIp(raw: string | null | undefined): Parsed | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  const v4 = parseIpv4(s);
  if (v4) return { v: 4, octets: v4 };
  if (!s.includes(":")) return null;
  const v6 = parseIpv6(s);
  if (!v6) return null;
  // IPv4-mapped (::ffff:a.b.c.d) is an IPv4 client.
  if (v6.slice(0, 5).every((h) => h === 0) && v6[5] === 0xffff) {
    return { v: 4, octets: [v6[6] >> 8, v6[6] & 255, v6[7] >> 8, v6[7] & 255] };
  }
  return { v: 6, hextets: v6 };
}

const hex = (hextets: number[]) => hextets.map((h) => h.toString(16)).join(":");

/** The rate-limit key: the exact IPv4 address, or the IPv6 /64. */
export function rateLimitNetwork(raw: string | null | undefined): string {
  const ip = parseIp(raw);
  if (!ip) return UNKNOWN_NETWORK;
  if (ip.v === 4) return ip.octets.join(".");
  return `${hex(ip.hextets.slice(0, 4))}::/64`;
}

/** The network stored with a reset token: IPv4 /24 or IPv6 /48. */
export function recordedNetwork(raw: string | null | undefined): string {
  const ip = parseIp(raw);
  if (!ip) return UNKNOWN_NETWORK;
  if (ip.v === 4) return `${ip.octets.slice(0, 3).join(".")}.0/24`;
  return `${hex(ip.hextets.slice(0, 3))}::/48`;
}

/** The caller's address as Cloudflare saw it, or null outside Cloudflare. */
export function clientIp(headers: Pick<Headers, "get">): string | null {
  const ip = headers.get("cf-connecting-ip")?.trim();
  return ip ? ip : null;
}
