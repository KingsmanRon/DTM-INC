import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { finishReferralUpload, hashReferrerToken, newReferrerToken, referralRpcError, startReferralUpload } from "./server";

const REF = "11111111-1111-4111-8111-111111111111";
const OBJ = "22222222-2222-4222-8222-222222222222";
const INTENT = "33333333-3333-4333-8333-333333333333";
const KEY = `referrals/${REF}/${OBJ}`;
const PDF = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(200, 0x20), Buffer.from("\n%%EOF\n")]);

function fakeAdmin(opts: { bytes?: Buffer | null; rpc?: { data: unknown; error: { code: string; message: string } | null } }) {
  const removed: string[][] = [];
  const rpcCalls: { fn: string; args: Record<string, unknown> }[] = [];
  const bucket = {
    download: vi.fn(async () =>
      opts.bytes ? { data: new Blob([new Uint8Array(opts.bytes)]), error: null } : { data: null, error: { message: "nope" } }
    ),
    remove: vi.fn(async (keys: string[]) => { removed.push(keys); return { data: null, error: null }; }),
    createSignedUploadUrl: vi.fn(async (key: string) => ({ data: { token: "upload-token", path: key, signedUrl: "x" }, error: null })),
  };
  const admin = {
    storage: { from: vi.fn(() => bucket) },
    rpc: vi.fn((fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args });
      return { maybeSingle: async () => opts.rpc ?? { data: null, error: null } };
    }),
  };
  return { admin: admin as unknown as SupabaseClient, removed, rpcCalls, bucket };
}

describe("referrer tokens", () => {
  it("are 32 random bytes and stored only as sha256", () => {
    const a = newReferrerToken();
    const b = newReferrerToken();
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.token).not.toBe(b.token);
    expect(a.sha256).toBe(createHash("sha256").update(a.token).digest("hex"));
    expect(hashReferrerToken(a.token)).toBe(a.sha256);
  });
});

describe("referralRpcError", () => {
  it.each([
    ["PT404", 404], ["PT409", 409], ["PT410", 410], ["PT403", 403], ["PT429", 429], ["22023", 422], ["42501", 403], ["XX000", 500],
  ])("maps %s to %i", async (code, status) => {
    const res = referralRpcError({ code, message: "detail" });
    expect(res.status).toBe(status);
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain("XX000");
  });
});

describe("startReferralUpload", () => {
  it("signs an upload for exactly the key the database issued", async () => {
    const { admin, bucket, rpcCalls } = fakeAdmin({
      rpc: { data: { intent_id: INTENT, storage_key: KEY, expires_at: "2026-12-08T10:00:00Z" }, error: null },
    });
    const res = await startReferralUpload(admin, { tokenSha256: "a".repeat(64) }, REF, { filename: "l.pdf", mime: "application/pdf", size: 100 });
    expect(res.status).toBe(200);
    expect(bucket.createSignedUploadUrl).toHaveBeenCalledWith(KEY);
    expect(rpcCalls[0]!.args).toMatchObject({ p_actor_user_id: null, p_invitation_token_sha256: "a".repeat(64), p_referral_id: REF });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("signs nothing when the database refuses", async () => {
    const { admin, bucket } = fakeAdmin({ rpc: { data: null, error: { code: "42501", message: "not authorised" } } });
    const res = await startReferralUpload(admin, { tokenSha256: "a".repeat(64) }, REF, { filename: "l.pdf", mime: "application/pdf", size: 100 });
    expect(res.status).toBe(403);
    expect(bucket.createSignedUploadUrl).not.toHaveBeenCalled();
  });
});

describe("finishReferralUpload", () => {
  it("attests the measured size, sha256 and sniffed type of the named object", async () => {
    const { admin, rpcCalls, removed } = fakeAdmin({ bytes: PDF, rpc: { data: { document_id: "d", status: "quarantined" }, error: null } });
    const res = await finishReferralUpload(admin, { tokenSha256: "a".repeat(64) }, { intentId: INTENT, storageKey: KEY });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ documentId: "d", status: "quarantined" });
    expect(rpcCalls[0]!.fn).toBe("finalize_referral_document");
    expect(rpcCalls[0]!.args).toMatchObject({
      p_intent_id: INTENT,
      p_storage_key: KEY,
      p_file_size: PDF.byteLength,
      p_sha256: createHash("sha256").update(PDF).digest("hex"),
      p_mime: "application/pdf",
    });
    expect(removed).toEqual([]);
  });

  it("refuses keys outside referrals/ without touching storage", async () => {
    const { admin, bucket } = fakeAdmin({ bytes: PDF });
    for (const key of [`patients/${REF}/${OBJ}`, `referrals/${REF}/../x`, `referrals/${REF}/${OBJ}/more`]) {
      const res = await finishReferralUpload(admin, { userId: REF }, { intentId: INTENT, storageKey: key });
      expect(res.status).toBe(404);
    }
    expect(bucket.download).not.toHaveBeenCalled();
  });

  it("deletes an object whose bytes are not a PDF or photo, whatever it was declared as", async () => {
    const html = Buffer.from("<html><script>alert(1)</script></html>");
    const { admin, removed, rpcCalls } = fakeAdmin({ bytes: html });
    const res = await finishReferralUpload(admin, { userId: REF }, { intentId: INTENT, storageKey: KEY });
    expect(res.status).toBe(415);
    expect(removed).toEqual([[KEY]]);
    expect(rpcCalls).toEqual([]);
  });

  it("deletes the object when the database refuses the attestation (size or type differs)", async () => {
    const { admin, removed } = fakeAdmin({ bytes: PDF, rpc: { data: null, error: { code: "22023", message: "invalid upload attestation" } } });
    const res = await finishReferralUpload(admin, { userId: REF }, { intentId: INTENT, storageKey: KEY });
    expect(res.status).toBe(422);
    expect(removed).toEqual([[KEY]]);
  });

  it("keeps the object when the intent is unknown (it may belong to someone else)", async () => {
    const { admin, removed } = fakeAdmin({ bytes: PDF, rpc: { data: null, error: { code: "PT404", message: "upload intent not found" } } });
    const res = await finishReferralUpload(admin, { tokenSha256: "b".repeat(64) }, { intentId: INTENT, storageKey: KEY });
    expect(res.status).toBe(404);
    expect(removed).toEqual([]);
  });

  it("reports a missing object and an empty file", async () => {
    const missing = fakeAdmin({ bytes: null });
    expect((await finishReferralUpload(missing.admin, { userId: REF }, { intentId: INTENT, storageKey: KEY })).status).toBe(404);
    expect(missing.removed).toEqual([]);
    const empty = fakeAdmin({ bytes: Buffer.alloc(0) });
    expect((await finishReferralUpload(empty.admin, { userId: REF }, { intentId: INTENT, storageKey: KEY })).status).toBe(400);
    expect(empty.removed).toEqual([[KEY]]);
  });

  it("removes an object larger than 10 MB (signed uploads do not cap size)", async () => {
    const big = fakeAdmin({ bytes: Buffer.concat([PDF, Buffer.alloc(10 * 1024 * 1024)]) });
    const res = await finishReferralUpload(big.admin, { userId: REF }, { intentId: INTENT, storageKey: KEY });
    expect(res.status).toBe(413);
    expect(big.removed).toEqual([[KEY]]);
    expect(big.rpcCalls).toEqual([]);
  });
});
