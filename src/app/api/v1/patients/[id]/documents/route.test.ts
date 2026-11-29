import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ admin: vi.fn(), server: vi.fn(), role: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({
  getSupabaseAdmin: mocks.admin, getSupabaseServer: mocks.server,
}));
vi.mock("@/lib/auth/session", () => ({
  requireRole: mocks.role,
  authErrorResponse: (error: unknown) => { throw error; },
}));
import { GET, POST } from "./route";

const id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const context = { params: Promise.resolve({ id }) };
const document = { id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" };

function request() {
  return new NextRequest("http://localhost/api/documents", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ filename: "synthetic.pdf", category: "other", mime: "application/pdf", size: 10 }),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("DTM_DOCUMENT_UPLOADS_PAUSED", "false");
  mocks.role.mockResolvedValue({ userId: "actor", role: "staff" });
});
afterEach(() => vi.unstubAllEnvs());

describe("document upload maintenance", () => {
  it.each(["doctor", "staff"])("rejects new uploads for %s before storage or database writes", async (role) => {
    vi.stubEnv("DTM_DOCUMENT_UPLOADS_PAUSED", "true");
    mocks.role.mockResolvedValue({ userId: "actor", role });
    const response = await POST(request(), context);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "storage_unavailable" });
    expect(mocks.admin).not.toHaveBeenCalled();
    expect(mocks.server).not.toHaveBeenCalled();
  });
  it("continues listing existing records and exposes the maintenance state", async () => {
    vi.stubEnv("DTM_DOCUMENT_UPLOADS_PAUSED", "true");
    const q = {
      select: vi.fn(() => q), eq: vi.fn(() => q), is: vi.fn(() => q),
      order: vi.fn(async () => ({ data: [document], error: null })),
    };
    mocks.server.mockResolvedValue({ from: () => q });
    const response = await GET(new NextRequest("http://localhost/api/documents"), context);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ documents: [document], uploadsAvailable: false });
  });
  it("restores new upload authority when the flag is off", async () => {
    const insert = vi.fn(async () => ({ error: null }));
    const createSignedUploadUrl = vi.fn(async () => ({ data: { token: "synthetic", path: "synthetic.pdf" }, error: null }));
    mocks.admin.mockReturnValue({ from: () => ({ insert }), storage: { from: () => ({ createSignedUploadUrl }) } });
    const response = await POST(request(), context);
    expect(response.status).toBe(200);
    expect(insert).toHaveBeenCalledOnce();
    expect(createSignedUploadUrl).toHaveBeenCalledOnce();
  });
});
