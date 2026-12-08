// Server side of native referrals: error mapping and the two-step document
// upload shared by reception and the referrer link.
//
// Upload: (1) the database issues an intent for one object under
// referrals/<referral id>/ and the server hands out a one-time signed upload
// URL for exactly that key; (2) finalize downloads the object, measures size,
// sha256 and magic bytes, and only then registers it. Objects that fail the
// check are deleted. Referrer uploads start quarantined. Nothing is ever
// public: opening a document returns a 5-minute signed URL after an audited
// database check.
import "server-only";
import { createHash, randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { PostgrestError } from "@supabase/supabase-js";
import { jsonError } from "@/lib/api/http";
import { sniffDocumentMime } from "@/lib/documents/validate";
import { MAX_REFERRAL_DOCUMENT_BYTES, REFERRAL_DOCUMENT_MIME } from "@/lib/referrals/schema";

export const REFERRAL_BUCKET = "patient-documents";

export function newReferrerToken(): { token: string; sha256: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, sha256: hashReferrerToken(token) };
}

export function hashReferrerToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

// SQLSTATEs raised by the referral functions → HTTP. The message shown is the
// function's own (written for reception), never a stack or a column name.
export function referralRpcError(error: Pick<PostgrestError, "code" | "message"> | null, fallback = "referral_failed") {
  switch (error?.code) {
    case "PT404":
      return jsonError(404, "not_found", "That referral or record was not found.");
    case "PT409":
      return jsonError(409, "conflict", error.message);
    case "PT410":
      return jsonError(410, "expired", "The upload took too long. Please try again.");
    case "PT403":
      return jsonError(403, "invitation_unusable", "This referral link has expired, been used or been withdrawn.");
    case "PT429":
      return jsonError(429, "too_many_files", "Too many files for this referral.");
    case "22023":
    case "23514":
      return jsonError(422, "validation_error", error.message);
    case "42501":
      return jsonError(403, "forbidden");
    default:
      console.error("[referrals] rpc failed", { code: error?.code });
      return jsonError(500, fallback);
  }
}

type Actor = { userId: string } | { tokenSha256: string };

function actorArgs(actor: Actor) {
  return "userId" in actor
    ? { p_actor_user_id: actor.userId, p_invitation_token_sha256: null }
    : { p_actor_user_id: null, p_invitation_token_sha256: actor.tokenSha256 };
}

export async function startReferralUpload(
  admin: SupabaseClient,
  actor: Actor,
  referralId: string,
  file: { filename: string; mime: string; size: number }
) {
  const { data, error } = await admin
    .rpc("create_referral_upload_intent", {
      p_referral_id: referralId,
      ...actorArgs(actor),
      p_filename: file.filename,
      p_mime: file.mime,
      p_size: file.size,
    })
    .maybeSingle<{ intent_id: string; storage_key: string; expires_at: string }>();
  if (error || !data) return referralRpcError(error, "upload_intent_failed");

  const { data: signed, error: sErr } = await admin.storage.from(REFERRAL_BUCKET).createSignedUploadUrl(data.storage_key);
  if (sErr || !signed) {
    console.error("[referrals] signed upload url failed");
    return jsonError(500, "upload_unavailable");
  }
  return Response.json({
    intentId: data.intent_id,
    storageKey: data.storage_key,
    token: signed.token,
    expiresAt: data.expires_at,
    maxBytes: MAX_REFERRAL_DOCUMENT_BYTES,
  }, { headers: { "Cache-Control": "no-store" } });
}

type Fetched = { ok: true; bytes: Buffer } | { ok: false; status: number; code: string };

async function fetchObject(admin: SupabaseClient, storageKey: string): Promise<Fetched> {
  const { data: blob, error } = await admin.storage.from(REFERRAL_BUCKET).download(storageKey);
  if (error || !blob) return { ok: false, status: 404, code: "uploaded_object_not_found" };
  const bytes = Buffer.from(await blob.arrayBuffer());
  if (!bytes.byteLength) return { ok: false, status: 400, code: "empty_file" };
  if (bytes.byteLength > MAX_REFERRAL_DOCUMENT_BYTES) return { ok: false, status: 413, code: "file_too_large" };
  return { ok: true, bytes };
}

export async function finishReferralUpload(
  admin: SupabaseClient,
  actor: Actor,
  intent: { intentId: string; storageKey: string }
) {
  // Only objects under referrals/ can be attested; the database also binds the
  // key to the intent, so a client cannot point at another object.
  if (!/^referrals\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/.test(intent.storageKey)) return jsonError(404, "not_found");

  const fetched = await fetchObject(admin, intent.storageKey);
  if (!fetched.ok) {
    // A signed upload URL does not cap the size: an empty or oversized object
    // is removed rather than left in the bucket.
    if (fetched.status !== 404) await admin.storage.from(REFERRAL_BUCKET).remove([intent.storageKey]);
    return jsonError(fetched.status, fetched.code);
  }
  // The type comes from the bytes, never from the client; the database then
  // requires it to match what the intent declared.
  const sniffed = await sniffDocumentMime(fetched.bytes);
  if (!sniffed || !(REFERRAL_DOCUMENT_MIME as readonly string[]).includes(sniffed)) {
    await admin.storage.from(REFERRAL_BUCKET).remove([intent.storageKey]);
    return jsonError(415, "invalid_file_content", "That file is not a PDF or a photo.");
  }

  const { data, error } = await admin
    .rpc("finalize_referral_document", {
      p_intent_id: intent.intentId,
      ...actorArgs(actor),
      p_storage_key: intent.storageKey,
      p_file_size: fetched.bytes.byteLength,
      p_sha256: createHash("sha256").update(fetched.bytes).digest("hex"),
      p_mime: sniffed,
    })
    .maybeSingle<{ document_id: string; status: string }>();
  if (error || !data) {
    // A size or type that differs from what was declared: the object goes.
    if (error?.code === "22023") await admin.storage.from(REFERRAL_BUCKET).remove([intent.storageKey]);
    return referralRpcError(error, "could_not_record_document");
  }
  return Response.json({ documentId: data.document_id, status: data.status }, { status: 201 });
}
