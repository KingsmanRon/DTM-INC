// Zoom Connect adapter: contract and failure handling. All network calls are
// mocked; numbers are synthetic (+27 82 555 0xxx style), never real patients.
import { describe, expect, it, vi } from "vitest";
import {
  BATCH_SIZE,
  ZOOMCONNECT_DEFAULT_BASE,
  createZoomConnectProvider,
  findByDataField,
  getBalance,
  getMessage,
  normalizeZoomConnectStatus,
  providerCode,
  scrubError,
  submitBatch,
} from "@/lib/notify/zoomconnect";
import { smsConfig, type SmsConfig } from "@/lib/notify/config";

const config: SmsConfig = { enabled: true, email: "practice@example.test", token: "tok-123" };

function msgs(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    dispatchId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    recipient: `+2782555${String(i).padStart(4, "0")}`,
    body: `Hello ${i}`,
  }));
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function mockFetch(...responses: (Response | Error)[]) {
  const fn = vi.fn(async () => {
    const next = responses.shift();
    if (!next) throw new Error("no more responses");
    if (next instanceof Error) throw next;
    return next;
  });
  return fn as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

describe("submitBatch: request", () => {
  it("posts to the documented /app/ base with email/token headers and the dispatch id as dataField", async () => {
    const f = mockFetch(json({ sendSmsResponses: [{ messageId: "m1", error: null }, { messageId: "m2", error: null }] }));
    const out = await submitBatch(msgs(2), config, f);
    expect(out.halt).toBeNull();
    expect(out.outcomes.map((o) => o.outcome)).toEqual(["submitted", "submitted"]);
    expect(out.outcomes[1]).toMatchObject({ provider_message_id: "m2" });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${ZOOMCONNECT_DEFAULT_BASE}/sms/send-bulk`);
    expect(url).toBe("https://www.zoomconnect.com/app/api/rest/v1/sms/send-bulk");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    const h = init.headers as Record<string, string>;
    expect(h.email).toBe("practice@example.test");
    expect(h.token).toBe("tok-123");
    const sent = JSON.parse(init.body as string).sendSmsRequests;
    expect(sent[0]).toEqual({ recipientNumber: "+27825550000", message: "Hello 0", dataField: msgs(1)[0]!.dispatchId });
    // No scheduling on the provider side: cancellation must stay in DTM.
    expect(sent[0]).not.toHaveProperty("dateToSend");
  });

  it("uses an allowlisted alternative base when configured", async () => {
    const f = mockFetch(json({ sendSmsResponses: [{ messageId: "m1" }] }));
    await submitBatch(msgs(1), { ...config, baseUrl: "https://www.zoomconnect.com/api/rest/v1" } as SmsConfig, f);
    expect((f.mock.calls[0] as unknown as [string])[0]).toBe("https://www.zoomconnect.com/api/rest/v1/sms/send-bulk");
  });

  it("refuses batches larger than the batch size and sends nothing", async () => {
    const f = mockFetch();
    await expect(submitBatch(msgs(BATCH_SIZE + 1), config, f)).rejects.toThrow("batch_too_large");
    expect(f).not.toHaveBeenCalled();
  });

  it("sends nothing and releases everything when not configured", async () => {
    const f = mockFetch();
    const out = await submitBatch(msgs(2), { enabled: false }, f);
    expect(out.halt).toBe("not_configured");
    expect(out.outcomes.every((o) => o.outcome === "released")).toBe(true);
    expect(f).not.toHaveBeenCalled();
  });
});

describe("submitBatch: HTTP 200 is not acceptance", () => {
  it("judges each message alone (partial acceptance)", async () => {
    const f = mockFetch(
      json({
        sendSmsResponses: [
          { messageId: "m1", error: null },
          { messageId: null, error: "Invalid recipient number +27825550001" },
          { messageId: "", error: "" },
          { messageId: "m4", error: "" },
        ],
      })
    );
    const out = await submitBatch(msgs(4), config, f);
    expect(out.outcomes.map((o) => o.outcome)).toEqual(["submitted", "rejected", "unknown", "submitted"]);
    // The provider's error echoed the number: it must not be stored.
    expect(out.outcomes[1]!.error).not.toMatch(/5550001/);
    expect(out.halt).toBeNull();
  });

  it("treats a message with both an id and an error as unknown (reconcile, never resend)", async () => {
    const f = mockFetch(json({ sendSmsResponses: [{ messageId: "m1", error: "queued with warning" }] }));
    const out = await submitBatch(msgs(1), config, f);
    expect(out.outcomes[0]!.outcome).toBe("unknown");
  });

  it("treats an empty 200 body as unknown for every message", async () => {
    const out = await submitBatch(msgs(2), config, mockFetch(new Response("", { status: 200 })));
    expect(out.outcomes.map((o) => o.outcome)).toEqual(["unknown", "unknown"]);
  });

  it("accepts 201 Created like 200", async () => {
    const out = await submitBatch(msgs(1), config, mockFetch(json({ sendSmsResponses: [{ messageId: "m1" }] }, 201)));
    expect(out.outcomes[0]!.outcome).toBe("submitted");
  });
});

describe("submitBatch: malformed responses", () => {
  it.each([
    ["not JSON", new Response("<html>oops</html>", { status: 200 })],
    ["no sendSmsResponses", json({ ok: true })],
    ["sendSmsResponses not an array", json({ sendSmsResponses: { messageId: "m1" } })],
    ["fewer responses than messages", json({ sendSmsResponses: [{ messageId: "m1" }] })],
    ["more responses than messages", json({ sendSmsResponses: [{ messageId: "m1" }, { messageId: "m2" }, { messageId: "m3" }] })],
    ["null body", json(null)],
  ])("%s -> every message unknown, no halt", async (_label, response) => {
    const out = await submitBatch(msgs(2), config, mockFetch(response));
    expect(out.halt).toBeNull();
    expect(out.outcomes).toHaveLength(2);
    expect(out.outcomes.every((o) => o.outcome === "unknown")).toBe(true);
  });
});

describe("submitBatch: authentication failure", () => {
  it.each([401, 403])("HTTP %i releases every message and halts the worker", async (status) => {
    const out = await submitBatch(msgs(3), config, mockFetch(json({ code: status, message: "Unauthorized" }, status)));
    expect(out.halt).toBe("auth");
    expect(out.outcomes.every((o) => o.outcome === "released")).toBe(true);
  });
});

describe("submitBatch: insufficient credits", () => {
  it("HTTP 402 releases and halts, keeping status and code only", async () => {
    const out = await submitBatch(msgs(2), config, mockFetch(json({ code: "PAYMENT", message: "Payment required" }, 402)));
    expect(out.halt).toBe("insufficient_credits");
    expect(out.outcomes.every((o) => o.outcome === "released" && o.error === "insufficient_credits:http_402:PAYMENT")).toBe(true);
  });

  it("HTTP 402 without a body still releases and halts", async () => {
    const out = await submitBatch(msgs(1), config, mockFetch(new Response("", { status: 402 })));
    expect(out).toEqual({ halt: "insufficient_credits", outcomes: [expect.objectContaining({ outcome: "released", error: "insufficient_credits:http_402" })] });
  });

  it("HTTP 400 with a RestErrorDTO saying credit is insufficient releases and halts", async () => {
    const body = { code: 400, status: "BAD_REQUEST", message: "Insufficient credits to send message", developerMessage: "" };
    const out = await submitBatch(msgs(2), config, mockFetch(json(body, 400)));
    expect(out.halt).toBe("insufficient_credits");
    expect(out.outcomes.every((o) => o.outcome === "released" && o.error === "insufficient_credits:http_400:400")).toBe(true);
  });

  it("an explicit credit error code is enough", async () => {
    const out = await submitBatch(msgs(1), config, mockFetch(json({ code: "INSUFFICIENT_CREDITS", message: "" }, 400)));
    expect(out.halt).toBe("insufficient_credits");
    expect(out.outcomes[0]!.error).toBe("insufficient_credits:http_400:INSUFFICIENT_CREDITS");
  });

  it.each([
    "Your account balance could not be determined",
    "Credit card details invalid",
    "Invalid request: see balance documentation",
  ])("a 4xx that only mentions credit or balance (%s) is not a credit halt", async (message) => {
    const out = await submitBatch(msgs(1), config, mockFetch(json({ code: "BAD_REQUEST", message }, 400)));
    expect(out.halt).toBe("provider_rejected");
    expect(out.outcomes[0]).toMatchObject({ outcome: "needs_review", error: "http_400:BAD_REQUEST" });
  });

  it("a per-message credit error releases that message only, keeps the accepted ones, and halts", async () => {
    const f = mockFetch(
      json({ sendSmsResponses: [{ messageId: "m1", error: null }, { messageId: null, error: "Insufficient credits" }] })
    );
    const out = await submitBatch(msgs(2), config, f);
    expect(out.outcomes.map((o) => o.outcome)).toEqual(["submitted", "released"]);
    expect(out.outcomes[1]!.error).toBe("insufficient_credits:message");
    expect(out.halt).toBe("insufficient_credits");
  });

  it("a per-message error that only mentions balance rejects that message without halting", async () => {
    const f = mockFetch(json({ sendSmsResponses: [{ messageId: null, error: "Recipient balance check failed" }] }));
    const out = await submitBatch(msgs(1), config, f);
    expect(out).toEqual({ halt: null, outcomes: [expect.objectContaining({ outcome: "rejected", error: "provider_rejected" })] });
  });
});

describe("providerCode", () => {
  it.each([
    ["INVALID_REQUEST", "INVALID_REQUEST"],
    [400, "400"],
    ["  E-12.3 ", "E-12.3"],
    ["has spaces", null],
    ["+27825550000", null],
    ["27825550000", null],
    ["x".repeat(41), null],
    [{ nested: true }, null],
    [null, null],
  ])("%j -> %j", (input, expected) => {
    expect(providerCode(input)).toBe(expected);
  });
});

describe("submitBatch: other failures", () => {
  it("429 releases and halts", async () => {
    const out = await submitBatch(msgs(1), config, mockFetch(new Response("", { status: 429 })));
    expect(out).toEqual({ halt: "rate_limited", outcomes: [expect.objectContaining({ outcome: "released" })] });
  });

  it.each([500, 502, 503, 504])("HTTP %i is unknown: it may have been accepted", async (status) => {
    const out = await submitBatch(msgs(2), config, mockFetch(new Response("", { status })));
    expect(out.halt).toBeNull();
    expect(out.outcomes.every((o) => o.outcome === "unknown")).toBe(true);
  });

  it("another 4xx holds the batch for review (never an endless retry) with status and code only", async () => {
    const body = { code: "INVALID_NUMBER", status: "BAD_REQUEST", message: "Bad number +27825550000", developerMessage: "Hello 0" };
    const out = await submitBatch(msgs(2), config, mockFetch(json(body, 400)));
    expect(out.halt).toBe("provider_rejected");
    expect(out.outcomes.every((o) => o.outcome === "needs_review" && o.error === "http_400:INVALID_NUMBER")).toBe(true);
    expect(JSON.stringify(out)).not.toMatch(/5550000|Hello 0|Bad number/);
  });

  it.each([
    [404, new Response("<html>Not found</html>", { status: 404 })],
    [422, json({ code: "+27825550000", message: "x" }, 422)],
  ])("HTTP %i with no usable code keeps the status only", async (status, response) => {
    const out = await submitBatch(msgs(1), config, mockFetch(response));
    expect(out).toEqual({ halt: "provider_rejected", outcomes: [expect.objectContaining({ outcome: "needs_review", error: `http_${status}` })] });
  });

  it("interrupted dispatch: a timeout or dropped connection is unknown, never retried blindly", async () => {
    const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    const out = await submitBatch(msgs(2), config, mockFetch(timeout));
    expect(out.halt).toBeNull();
    expect(out.outcomes.every((o) => o.outcome === "unknown" && o.error === "network:TimeoutError")).toBe(true);
  });

  it("never puts credentials, numbers or text in an outcome", async () => {
    const out = await submitBatch(msgs(1), config, mockFetch(new TypeError("fetch failed")));
    const text = JSON.stringify(out);
    expect(text).not.toContain("tok-123");
    expect(text).not.toContain("+2782555");
    expect(text).not.toContain("Hello 0");
  });
});

describe("reconciliation and lookups", () => {
  it("findByDataField queries OUTBOUND by dataField and matches exactly", async () => {
    const f = mockFetch(
      json({
        webServiceMessages: [
          { messageId: "x", userDataField: "other", messageStatus: "DELIVERED" },
          { messageId: "m9", userDataField: "d-1", messageStatus: "delivered", creditCost: 1 },
        ],
      })
    );
    const found = await findByDataField("d-1", config, f);
    expect(found).toEqual({ messageId: "m9", status: "DELIVERED", credits: 1 });
    const url = new URL((f.mock.calls[0] as unknown as [string])[0]);
    expect(url.pathname).toBe("/app/api/rest/v1/messages/all");
    expect(url.searchParams.get("dataField")).toBe("d-1");
    expect(url.searchParams.get("type")).toBe("OUTBOUND");
  });

  it("findByDataField returns null when nothing matches (filter ignored by the server)", async () => {
    const f = mockFetch(json({ webServiceMessages: [{ messageId: "x", userDataField: "someone-else" }] }));
    expect(await findByDataField("d-1", config, f)).toBeNull();
  });

  it("findByDataField throws when Zoom Connect cannot answer, so the message stays unknown", async () => {
    await expect(findByDataField("d-1", config, mockFetch(new Response("", { status: 503 })))).rejects.toThrow("http_503");
    await expect(findByDataField("d-1", config, mockFetch(json({})))).rejects.toThrow("unexpected_response");
    await expect(findByDataField("d-1", config, mockFetch(new Response("nope")))).rejects.toThrow("unreadable_response");
  });

  it("getMessage normalises the status", async () => {
    const m = await getMessage("m1", config, mockFetch(json({ messageStatus: "FAILED_OPTOUT", creditCost: 0 })));
    expect(m).toEqual({ messageId: "m1", status: "FAILED_OPTOUT", credits: 0 });
  });

  it("getBalance reads creditBalance and rejects a malformed reply", async () => {
    expect(await getBalance(config, mockFetch(json({ creditBalance: 1234.5 })))).toBe(1234.5);
    await expect(getBalance(config, mockFetch(json({})))).rejects.toThrow("unexpected_response");
  });

  it("normalizeZoomConnectStatus maps known statuses and treats others as not final", () => {
    expect(normalizeZoomConnectStatus("delivered")).toBe("DELIVERED");
    expect(normalizeZoomConnectStatus("FAILED_REFUNDED")).toBe("FAILED_REFUNDED");
    expect(normalizeZoomConnectStatus("SCHEDULED")).toBe("PENDING");
    expect(normalizeZoomConnectStatus("")).toBeNull();
    expect(normalizeZoomConnectStatus(7)).toBeNull();
  });

  it("the provider object implements the neutral contract", async () => {
    const p = createZoomConnectProvider(config, mockFetch(json({ sendSmsResponses: [{ messageId: "m1" }] })));
    expect(p).toMatchObject({ id: "zoomconnect", configured: true, maxBatch: BATCH_SIZE });
    expect((await p.submit(msgs(1))).outcomes[0]!.outcome).toBe("submitted");
  });
});

describe("configuration", () => {
  it("is off without credentials", () => {
    expect(smsConfig({})).toEqual({ enabled: false, reason: "missing_credentials" });
  });
  it("accepts only the documented base URLs", () => {
    const env = { ZOOMCONNECT_EMAIL: "a@example.test", ZOOMCONNECT_TOKEN: "t" };
    expect(smsConfig(env)).toEqual({ enabled: true, email: "a@example.test", token: "t" });
    expect(smsConfig({ ...env, ZOOMCONNECT_API_BASE: "https://www.zoomconnect.com/api/rest/v1/" })).toMatchObject({
      enabled: true,
      baseUrl: "https://www.zoomconnect.com/api/rest/v1",
    });
    expect(smsConfig({ ...env, ZOOMCONNECT_API_BASE: "https://attacker.example/api" })).toEqual({
      enabled: false,
      reason: "invalid_base_url",
    });
  });
  it("scrubError removes numbers and caps length", () => {
    expect(scrubError("Number 082 555 1234 invalid")).toBe("Number # invalid");
    expect(scrubError("x".repeat(500))).toHaveLength(200);
  });
});

describe("uncertain provider outcomes", () => {
  it("reconciles an HTTP 408 before any further submission", async () => {
    const result = await submitBatch(msgs(1), config, mockFetch(json({}, 408)));
    expect(result.outcomes).toMatchObject([{ outcome: "unknown", error: "http_408" }]);
  });
});
