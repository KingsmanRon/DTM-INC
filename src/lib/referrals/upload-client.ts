"use client";
// Browser side of a referral document upload: ask the server for a one-time
// signed upload, send the bytes straight to private storage, then ask the
// server to measure and register them. Used by reception and the referrer page.
import { getSupabaseBrowser } from "@/lib/supabase/client";
import { MAX_REFERRAL_DOCUMENT_BYTES, REFERRAL_DOCUMENT_MIME } from "@/lib/referrals/schema";

export const REFERRAL_FILE_ACCEPT = REFERRAL_DOCUMENT_MIME.join(",");

export type UploadResult = { ok: true; status: string } | { ok: false; message: string };

async function post(url: string, body: unknown) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
    credentials: "same-origin",
    referrerPolicy: "no-referrer",
  });
  return { ok: res.ok, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

export async function uploadReferralFile(
  file: File,
  urls: { start: string; finalize: string },
  extra: Record<string, unknown> = {}
): Promise<UploadResult> {
  if (!(REFERRAL_DOCUMENT_MIME as readonly string[]).includes(file.type)) {
    return { ok: false, message: `${file.name}: only PDF and photos (JPEG, PNG, HEIC, WebP) can be attached.` };
  }
  if (file.size < 1 || file.size > MAX_REFERRAL_DOCUMENT_BYTES) {
    return { ok: false, message: `${file.name}: files must be smaller than 10 MB.` };
  }
  const start = await post(urls.start, { ...extra, filename: file.name, mime: file.type, size: file.size });
  if (!start.ok) return { ok: false, message: `${file.name}: ${String(start.json.message ?? "the upload could not start.")}` };
  const { intentId, storageKey, token } = start.json as { intentId: string; storageKey: string; token: string };

  const { error } = await getSupabaseBrowser()
    .storage.from("patient-documents")
    .uploadToSignedUrl(storageKey, token, file, { contentType: file.type });
  if (error) return { ok: false, message: `${file.name}: the upload was interrupted. Please try again.` };

  const fin = await post(urls.finalize, { ...extra, intentId, storageKey });
  if (!fin.ok) return { ok: false, message: `${file.name}: ${String(fin.json.message ?? "the file could not be checked.")}` };
  return { ok: true, status: String(fin.json.status) };
}
