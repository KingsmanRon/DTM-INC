// Delivery reports from Zoom Connect (POST to /api/v1/webhooks/zoomconnect).
//
// Zoom Connect signs every callback: checksum = HMAC-SHA1(secret, the other
// parameters sorted by name and joined as "k=v&k=v", values unencoded). The
// secret is set in Zoom Connect under Developer settings and given to DTM as
// ZOOMCONNECT_WEBHOOK_SECRET. A custom header (Authorization: Bearer ...) can
// be configured there too; DTM then also requires ZOOMCONNECT_WEBHOOK_TOKEN.
//
// nonce-date is an expiry stamp (yyyyMMddHHmmss, practice time). Replays are
// stopped by the nonce: the database stores each event once.
import { createHmac, timingSafeEqual } from "node:crypto";

// The string Zoom Connect signs: every parameter except checksum, sorted by
// name (byte order, like PHP ksort), joined as "k=v&k=v", values unencoded.
export function checksumMessage(params: Record<string, string>): string {
  return Object.keys(params)
    .filter((k) => k !== "checksum")
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join("&");
}

// NOTE: the worked example on zoomconnect.com/api documents the signed string
// exactly (checksumMessage reproduces it) but its published digest
// (9d0e933a...) does not match HMAC-SHA1 of that string with the key
// "secret". Until a real callback has been verified in staging
// (docs/hardening/04-zoomconnect-api-contract.md), delivery reports are an
// optimisation: polling remains the source of truth, and a mismatch only
// means reports are rejected (fail closed), never that forged ones pass.
export function zoomConnectChecksum(params: Record<string, string>, secret: string): string {
  return createHmac("sha1", secret).update(checksumMessage(params), "utf8").digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// "20160120103235" (Africa/Johannesburg, UTC+2 all year) -> epoch ms
export function parseNonceDate(value: string | undefined): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(value ?? "");
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const ms = Date.UTC(y, mo - 1, d, h - 2, mi, s);
  return Number.isFinite(ms) ? ms : null;
}

export type DeliveryReport = { nonce: string; status: string; messageId: string };
export type VerifyResult = { ok: true; report: DeliveryReport } | { ok: false; reason: string };

export function verifyDeliveryReport(
  params: Record<string, string>,
  opts: { secret: string | undefined; headerToken?: string | undefined; authorization?: string | null; now?: number }
): VerifyResult {
  if (!opts.secret) return { ok: false, reason: "not_configured" };
  if (opts.headerToken) {
    const expected = `Bearer ${opts.headerToken}`;
    if (!opts.authorization || !safeEqual(opts.authorization, expected)) return { ok: false, reason: "bad_header" };
  }
  const given = (params.checksum ?? "").toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(given) || !safeEqual(given, zoomConnectChecksum(params, opts.secret))) {
    return { ok: false, reason: "bad_checksum" };
  }
  const expiry = parseNonceDate(params["nonce-date"]);
  // An hour of slack for clock and time-zone differences.
  if (expiry === null || expiry < (opts.now ?? Date.now()) - 60 * 60_000) return { ok: false, reason: "expired" };
  const { nonce, status, messageId } = params;
  if (!nonce || !status || !messageId || nonce.length > 100 || messageId.length > 100 || status.length > 40) {
    return { ok: false, reason: "missing_fields" };
  }
  return { ok: true, report: { nonce, status: status.toUpperCase(), messageId } };
}
