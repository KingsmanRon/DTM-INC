import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";

const mocks = vi.hoisted(() => ({
  role: vi.fn(), server: vi.fn(), admin: vi.fn(), audit: vi.fn(), durable: vi.fn(), rate: vi.fn(),
}));
vi.mock("@/lib/auth/session", () => ({
  requireRole: mocks.role,
  // Mirrors the real mapping: unauthenticated → 401, wrong role → 404.
  authErrorResponse: (err: unknown) => {
    const code = (err as { code?: string }).code;
    if (code === "unauthenticated") return NextResponse.json({ error: code }, { status: 401 });
    if (code === "forbidden") return NextResponse.json({ error: "not_found" }, { status: 404 });
    throw err;
  },
}));
vi.mock("@/lib/supabase/server", () => ({ getSupabaseServer: mocks.server, getSupabaseAdmin: mocks.admin }));
vi.mock("@/lib/audit/log", () => ({ writeAudit: mocks.audit, writeAuditDurable: mocks.durable }));
vi.mock("@/lib/security/rate-limit", () => ({ consumeRateLimit: mocks.rate }));
import { POST } from "./route";
import { activeExportCount } from "@/lib/documents/export-limits";

// Synthetic identifiers only.
const PATIENT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_PATIENT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const DOC_PDF = "d0000000-0000-4000-8000-000000000001";
const DOC_JPG = "d0000000-0000-4000-8000-000000000002";
const DOC_HEIC = "d0000000-0000-4000-8000-000000000003";
const FOREIGN_DOC = "e0000000-0000-4000-8000-000000000009";
const ACTOR = "22222222-2222-4222-8222-222222222222";

type Row = { id: string; patient_id: string; storage_key: string; original_filename: string; file_size: number; storage_object_deleted_at: string | null };
let rows: Row[];
let objects: Map<string, Uint8Array>;
let docFilters: Array<[string, string, unknown]>;
let patientRow: { id: string; file_number: string } | null;
let storageCalls: string[];
let tableWrites: string[];

function heic(): Uint8Array {
  const b = Buffer.alloc(88);
  b.writeUInt32BE(24, 0); b.write("ftyp", 4); b.write("heic", 8); b.write("mif1", 16); b.write("heic", 20);
  return new Uint8Array(b);
}

let samplePdf: Uint8Array;
let sampleJpg: Uint8Array;

beforeEach(async () => {
  vi.clearAllMocks();
  delete process.env.DTM_DOCUMENT_PDF_EXPORT_DISABLED;
  const d = await PDFDocument.create(); d.addPage(); d.addPage();
  samplePdf = await d.save();
  sampleJpg = new Uint8Array(await sharp({ create: { width: 900, height: 1200, channels: 3, background: "#eee" } }).jpeg().toBuffer());

  docFilters = []; storageCalls = []; tableWrites = [];
  patientRow = { id: PATIENT, file_number: "DTM-0042" };
  objects = new Map([
    [`${PATIENT}/k1/report.pdf`, samplePdf],
    [`${PATIENT}/k2/scan.jpg`, sampleJpg],
    [`${PATIENT}/k3/photo.heic`, heic()],
    [`${OTHER_PATIENT}/k9/theirs.pdf`, samplePdf],
  ]);
  rows = [
    { id: DOC_PDF, patient_id: PATIENT, storage_key: `${PATIENT}/k1/report.pdf`, original_filename: "Pathology report.pdf", file_size: samplePdf.length, storage_object_deleted_at: null },
    { id: DOC_JPG, patient_id: PATIENT, storage_key: `${PATIENT}/k2/scan.jpg`, original_filename: "Referral scan.jpg", file_size: sampleJpg.length, storage_object_deleted_at: null },
    { id: DOC_HEIC, patient_id: PATIENT, storage_key: `${PATIENT}/k3/photo.heic`, original_filename: "Card.heic", file_size: 88, storage_object_deleted_at: null },
    { id: FOREIGN_DOC, patient_id: OTHER_PATIENT, storage_key: `${OTHER_PATIENT}/k9/theirs.pdf`, original_filename: "Other patient.pdf", file_size: samplePdf.length, storage_object_deleted_at: null },
  ];

  mocks.role.mockResolvedValue({ userId: ACTOR, role: "staff" });
  mocks.rate.mockResolvedValue(true);
  mocks.audit.mockResolvedValue(undefined);
  mocks.durable.mockResolvedValue(true);

  // Caller-context client: emulates the patient_id / id / archived filters the
  // route applies, the way Postgres would.
  mocks.server.mockResolvedValue({
    from: (table: string) => {
      const filters: Array<[string, string, unknown]> = [];
      const q = {
        select: () => q,
        eq: (c: string, v: unknown) => { filters.push(["eq", c, v]); if (table === "patient_documents") docFilters.push(["eq", c, v]); return q; },
        in: (c: string, v: unknown) => { filters.push(["in", c, v]); if (table === "patient_documents") docFilters.push(["in", c, v]); return q; },
        is: (c: string, v: unknown) => { if (table === "patient_documents") docFilters.push(["is", c, v]); return q; },
        insert: () => { tableWrites.push(table); return q; },
        update: () => { tableWrites.push(table); return q; },
        delete: () => { tableWrites.push(table); return q; },
        maybeSingle: async () => ({ data: table === "patients" && filters.some(([, c, v]) => c === "id" && v === patientRow?.id) ? patientRow : null, error: null }),
        then: (resolve: (v: unknown) => void) => {
          const ids = (filters.find(([k, c]) => k === "in" && c === "id")?.[2] ?? []) as string[];
          const pid = filters.find(([k, c]) => k === "eq" && c === "patient_id")?.[2];
          resolve({ data: rows.filter((r) => ids.includes(r.id) && (pid === undefined || r.patient_id === pid)), error: null });
        },
      };
      return q;
    },
  });

  mocks.admin.mockReturnValue({
    from: (table: string) => { tableWrites.push(`admin:${table}`); throw new Error("admin table access is not expected"); },
    storage: {
      from: () => ({
        download: async (key: string) => {
          storageCalls.push(`download:${key}`);
          const b = objects.get(key);
          return b ? { data: new Blob([Buffer.from(b)]), error: null } : { data: null, error: { message: "not found" } };
        },
        upload: async () => { storageCalls.push("upload"); return { error: null }; },
        remove: async () => { storageCalls.push("remove"); return { error: null }; },
        update: async () => { storageCalls.push("update"); return { error: null }; },
        createSignedUrl: async () => { storageCalls.push("sign"); return { error: null }; },
      }),
    },
  });
});
// Like a client that disconnects: cancel any response body a test didn't read,
// which hands the export slot back.
const issued: Response[] = [];
afterEach(async () => {
  delete process.env.DTM_DOCUMENT_PDF_EXPORT_DISABLED;
  for (const r of issued.splice(0)) if (r.body && !r.bodyUsed) await r.body.cancel().catch(() => {});
  expect(activeExportCount()).toBe(0);
});

function exportReq(body: unknown, opts: { patient?: string; headers?: Record<string, string> } = {}) {
  const req = new NextRequest(`http://dtm.local/api/v1/patients/${opts.patient ?? PATIENT}/documents/export`, {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json", host: "dtm.local", origin: "http://dtm.local", "sec-fetch-site": "same-origin", ...opts.headers },
  });
  return POST(req, { params: Promise.resolve({ id: opts.patient ?? PATIENT }) }).then((r) => { issued.push(r); return r; });
}
const audited = (action: string) => [...mocks.audit.mock.calls, ...mocks.durable.mock.calls].map((c) => c[0]).filter((a) => a.action === action);
const limiterCalls = (scope: string) => mocks.rate.mock.calls.filter((c) => c[1] === scope);
const bytesOf = async (res: Response) => new Uint8Array(await res.arrayBuffer());

describe("authorisation", () => {
  it("rejects unauthenticated callers before any data access", async () => {
    mocks.role.mockRejectedValue(Object.assign(new Error("unauthenticated"), { code: "unauthenticated" }));
    expect((await exportReq({ documentIds: [DOC_PDF] })).status).toBe(401);
    expect(storageCalls).toEqual([]);
    expect(mocks.server).not.toHaveBeenCalled();
  });
  it("hides the endpoint from roles other than doctor/staff", async () => {
    mocks.role.mockRejectedValue(Object.assign(new Error("forbidden"), { code: "forbidden" }));
    expect((await exportReq({ documentIds: [DOC_PDF] })).status).toBe(404);
    expect(storageCalls).toEqual([]);
  });
  it("requires doctor or staff", async () => {
    await exportReq({ documentIds: [DOC_PDF] });
    expect(mocks.role).toHaveBeenCalledWith(["doctor", "staff"]);
  });
  it("reads documents under the caller's RLS context, scoped to the route patient and excluding archived rows", async () => {
    await exportReq({ documentIds: [DOC_PDF] });
    expect(docFilters).toEqual(expect.arrayContaining([["eq", "patient_id", PATIENT], ["is", "archived_at", null], ["in", "id", [DOC_PDF]]]));
  });
});

describe("cross-patient access is impossible", () => {
  it("refuses another patient's document requested under this patient, without touching Storage", async () => {
    const res = await exportReq({ documentIds: [FOREIGN_DOC] });
    expect(res.status).toBe(404);
    expect(storageCalls).toEqual([]);
    expect(audited("document_download")).toHaveLength(0);
    expect(audited("access_denied")[0]).toMatchObject({ patientId: PATIENT, metadata: { reason: "document_not_in_patient_file", requested: 1, matched: 0 } });
  });
  it("refuses a mixed selection as a whole — no partial export of the permitted documents", async () => {
    const res = await exportReq({ documentIds: [DOC_PDF, FOREIGN_DOC] });
    expect(res.status).toBe(404);
    expect(storageCalls).toEqual([]);
    expect(audited("document_download")).toHaveLength(0);
  });
  it("gives the same response for another patient's id and a non-existent id", async () => {
    const a = await exportReq({ documentIds: [FOREIGN_DOC] });
    const b = await exportReq({ documentIds: ["f0000000-0000-4000-8000-00000000000f"] });
    expect([a.status, await a.json()]).toEqual([b.status, await b.json()]);
  });
  it("defends in depth even if a row for another patient came back from the query", async () => {
    rows = rows.map((r) => r.id === FOREIGN_DOC ? { ...r } : r);
    // Simulate a broken filter: the query returns the foreign row regardless.
    const server = await mocks.server();
    mocks.server.mockResolvedValue({
      from: (table: string) => {
        const q = server.from(table);
        if (table !== "patient_documents") return q;
        return { ...q, select: () => leaky, };
      },
    });
    const leaky = {
      in: () => leaky, eq: () => leaky, is: () => leaky,
      then: (resolve: (v: unknown) => void) => resolve({ data: rows.filter((r) => r.id === FOREIGN_DOC), error: null }),
    };
    const res = await exportReq({ documentIds: [FOREIGN_DOC] });
    expect(res.status).toBe(404);
    expect(storageCalls).toEqual([]);
  });
  it("404s when the patient is not visible to the caller", async () => {
    patientRow = null;
    expect((await exportReq({ documentIds: [DOC_PDF] })).status).toBe(404);
    expect(storageCalls).toEqual([]);
  });
});

describe("request hygiene", () => {
  it.each([
    [{ "sec-fetch-site": "cross-site" }],
    [{ "sec-fetch-site": "same-site" }],
    [{ origin: "https://evil.example" }],
    [{ "content-type": "text/plain" }],
  ])("rejects cross-site or non-JSON requests %j", async (headers) => {
    expect((await exportReq({ documentIds: [DOC_PDF] }, { headers })).status).toBe(403);
    expect(storageCalls).toEqual([]);
  });
  it.each([
    [{ documentIds: [] }],
    [{ documentIds: ["not-a-uuid"] }],
    [{ documentIds: Array.from({ length: 21 }, (_, i) => `d0000000-0000-4000-8000-${String(i).padStart(12, "0")}`) }],
    [{}],
  ])("rejects an invalid body %#", async (body) => {
    expect((await exportReq(body)).status).toBe(422);
    expect(storageCalls).toEqual([]);
  });
  it("404s a malformed patient id", async () => {
    expect((await exportReq({ documentIds: [DOC_PDF] }, { patient: "../../etc" })).status).toBe(404);
  });
  it("is invisible when the kill switch is set", async () => {
    process.env.DTM_DOCUMENT_PDF_EXPORT_DISABLED = "true";
    expect((await exportReq({ documentIds: [DOC_PDF] })).status).toBe(404);
    expect(storageCalls).toEqual([]);
  });
  it("rate-limits per user (not the shared practice IP) at 10 per 5 minutes, failing closed", async () => {
    mocks.rate.mockResolvedValue(false);
    const res = await exportReq({ documentIds: [DOC_PDF] });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(limiterCalls("document-pdf-export")).toEqual([[expect.anything(), "document-pdf-export", `user:${ACTOR}`, 10, 300, true]]);
    expect(mocks.server).not.toHaveBeenCalled();
    expect(storageCalls).toEqual([]);
  });
});

describe("successful exports", () => {
  it("returns a stored PDF unchanged with private, no-store attachment headers and audits it", async () => {
    const res = await exportReq({ documentIds: [DOC_PDF] });
    expect(res.status).toBe(200);
    const body = await bytesOf(res);
    const sha = createHash("sha256").update(samplePdf).digest("hex");
    expect(createHash("sha256").update(body).digest("hex")).toBe(sha);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(res.headers.get("cache-control")).toContain("private");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="Pathology report\.pdf"/);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-content-sha256")).toBe(sha);
    const [entry] = audited("document_download");
    expect(entry).toMatchObject({
      actorUserId: ACTOR, actorRole: "staff", entityType: "patient_documents", entityId: DOC_PDF, patientId: PATIENT,
      metadata: { kind: "pdf_export", mode: "original_pdf", document_ids: [DOC_PDF], count: 1, sha256: sha, bytes: samplePdf.length },
    });
  });
  it("converts an image to a PDF", async () => {
    const res = await exportReq({ documentIds: [DOC_JPG] });
    expect(res.status).toBe(200);
    const body = await bytesOf(res);
    expect(Buffer.from(body.slice(0, 5)).toString()).toBe("%PDF-");
    expect((await PDFDocument.load(body)).getPageCount()).toBe(1);
    expect(res.headers.get("content-disposition")).toMatch(/filename="Referral scan\.pdf"/);
    expect(audited("document_download")[0]?.metadata).toMatchObject({ mode: "converted", pages: 1 });
  });
  it("combines several documents of the same patient in the selected order, de-duplicating ids", async () => {
    const res = await exportReq({ documentIds: [DOC_JPG, DOC_PDF, DOC_JPG] });
    expect(res.status).toBe(200);
    expect((await PDFDocument.load(await bytesOf(res))).getPageCount()).toBe(3);
    expect(storageCalls).toEqual([`download:${PATIENT}/k2/scan.jpg`, `download:${PATIENT}/k1/report.pdf`]);
    const [entry] = audited("document_download");
    expect(entry).toMatchObject({ entityId: null, metadata: { mode: "combined", document_ids: [DOC_JPG, DOC_PDF], count: 2, pages: 3 } });
    expect(res.headers.get("content-disposition")).toMatch(/filename="patient-documents-DTM-0042-\d{4}-\d{2}-\d{2}\.pdf"/);
  });
  it("creates no storage objects and writes no rows: only reads plus the audit entry", async () => {
    await exportReq({ documentIds: [DOC_JPG, DOC_PDF] });
    expect(storageCalls.every((c) => c.startsWith("download:"))).toBe(true);
    expect(tableWrites).toEqual([]);
    expect(mocks.durable).toHaveBeenCalledTimes(1);
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});

describe("failures are safe and not audited as downloads", () => {
  it("refuses HEIC with a clear, named message", async () => {
    const res = await exportReq({ documentIds: [DOC_HEIC] });
    expect(res.status).toBe(415);
    const j = await res.json();
    expect(j).toMatchObject({ error: "heic_not_supported", documentId: DOC_HEIC });
    expect(j.message).toContain("Card.heic");
    expect(audited("document_download")).toHaveLength(0);
  });
  it("refuses a combined export that contains an unsupported document instead of skipping it", async () => {
    expect((await exportReq({ documentIds: [DOC_PDF, DOC_HEIC] })).status).toBe(415);
    expect(audited("document_download")).toHaveLength(0);
  });
  it("rejects corrupt content found in Storage", async () => {
    objects.set(`${PATIENT}/k2/scan.jpg`, sampleJpg.slice(0, Math.floor(sampleJpg.length / 2)));
    const res = await exportReq({ documentIds: [DOC_JPG] });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe("malformed_document");
    expect(audited("document_download")).toHaveLength(0);
  });
  it("rejects oversize selections before downloading anything", async () => {
    rows = rows.map((r) => ({ ...r, file_size: 30 * 1024 * 1024 }));
    expect((await exportReq({ documentIds: [DOC_PDF, DOC_JPG] })).status).toBe(413);
    expect(storageCalls).toEqual([]);
  });
  it("reports a document whose storage object was removed", async () => {
    rows = rows.map((r) => r.id === DOC_PDF ? { ...r, storage_object_deleted_at: "2026-12-01T00:00:00Z" } : r);
    expect((await exportReq({ documentIds: [DOC_PDF] })).status).toBe(410);
    expect(storageCalls).toEqual([]);
  });
  it("reports a Storage outage without auditing a download", async () => {
    objects.delete(`${PATIENT}/k1/report.pdf`);
    expect((await exportReq({ documentIds: [DOC_PDF] })).status).toBe(502);
    expect(audited("document_download")).toHaveLength(0);
  });
});

describe("hourly document budget", () => {
  it("charges one unit per distinct document (100 per hour, failing closed) before any extraction", async () => {
    await exportReq({ documentIds: [DOC_JPG, DOC_PDF, DOC_JPG] });
    const budget = limiterCalls("document-pdf-export-docs");
    expect(budget).toHaveLength(2);
    for (const c of budget) expect(c.slice(1)).toEqual(["document-pdf-export-docs", `user:${ACTOR}`, 100, 3600, true]);
  });
  it("refuses when the budget is exhausted, without downloading or auditing a download", async () => {
    mocks.rate.mockImplementation(async (_a: unknown, scope: string) => scope !== "document-pdf-export-docs");
    const res = await exportReq({ documentIds: [DOC_PDF] });
    expect(res.status).toBe(429);
    expect(storageCalls).toEqual([]);
    expect(audited("document_download")).toHaveLength(0);
  });
  it("is not charged for unauthorised or invalid selections", async () => {
    await exportReq({ documentIds: [FOREIGN_DOC] });
    rows = rows.map((r) => ({ ...r, file_size: 30 * 1024 * 1024 }));
    await exportReq({ documentIds: [DOC_PDF] });
    expect(limiterCalls("document-pdf-export-docs")).toHaveLength(0);
  });
});

describe("durable audit gate", () => {
  it("withholds the PDF when the event could not be persisted to the chain or the outbox", async () => {
    mocks.durable.mockResolvedValue(false);
    const res = await exportReq({ documentIds: [DOC_PDF] });
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toMatchObject({ error: "audit_unavailable" });
    expect(activeExportCount()).toBe(0);
  });
  it("records the event before the response is created", async () => {
    let recordedFirst = false;
    mocks.durable.mockImplementation(async () => { recordedFirst = true; return true; });
    const res = await exportReq({ documentIds: [DOC_PDF] });
    expect(recordedFirst).toBe(true);
    expect(res.status).toBe(200);
  });
});

describe("size and concurrency bounds", () => {
  it("accepts stored objects up to the 25 MiB bucket limit and refuses larger ones before downloading", async () => {
    rows = rows.map((r) => r.id === DOC_PDF ? { ...r, file_size: 20 * 1024 * 1024 } : r);
    expect((await exportReq({ documentIds: [DOC_PDF] })).status).toBe(200);
    rows = rows.map((r) => r.id === DOC_PDF ? { ...r, file_size: 25 * 1024 * 1024 + 1 } : r);
    storageCalls = [];
    expect((await exportReq({ documentIds: [DOC_PDF] })).status).toBe(413);
    expect(storageCalls).toEqual([]);
  });
  it("refuses an object whose real size exceeds the limit even if the row under-reports it", async () => {
    objects.set(`${PATIENT}/k1/report.pdf`, new Uint8Array(25 * 1024 * 1024 + 1));
    expect((await exportReq({ documentIds: [DOC_PDF] })).status).toBe(413);
  });
  it("caps concurrent exports per instance and returns every slot afterwards", async () => {
    // Hold the first two exports inside Storage so they occupy both slots.
    const gates: Array<() => void> = [];
    const admin = mocks.admin();
    const realFrom = admin.storage.from;
    mocks.admin.mockReturnValue({
      ...admin,
      storage: { from: () => ({ ...realFrom(), download: async (key: string) => {
        await new Promise<void>((r) => gates.push(r));
        return realFrom().download(key);
      } }) },
    });
    const first = exportReq({ documentIds: [DOC_PDF] });
    const second = exportReq({ documentIds: [DOC_JPG] });
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    expect(activeExportCount()).toBe(2);

    const third = await exportReq({ documentIds: [DOC_PDF] });
    expect(third.status).toBe(503);
    expect(third.headers.get("retry-after")).toBe("5");
    expect(await third.json()).toMatchObject({ error: "export_busy" });

    gates.forEach((open) => open());
    const [a, b] = await Promise.all([first, second]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(activeExportCount()).toBe(2); // still held while the PDFs stream
    await bytesOf(a); await bytesOf(b);
    expect(activeExportCount()).toBe(0);
  });
  it("returns the slot on every failure path", async () => {
    await exportReq({ documentIds: [DOC_HEIC] });
    mocks.durable.mockResolvedValue(false);
    await exportReq({ documentIds: [DOC_PDF] });
    objects.delete(`${PATIENT}/k2/scan.jpg`);
    await exportReq({ documentIds: [DOC_JPG] });
    expect(activeExportCount()).toBe(0);
  });
});
