import { describe, expect, it, vi } from "vitest";
import { ZOOMCONNECT_BULK_URL, sendSms } from "@/lib/notify/zoomconnect";

const config = { enabled: true as const, email: "practice@example.com", token: "tok" };

describe("sendSms", () => {
  it("posts personalised messages in one bulk request with email/token headers", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const result = await sendSms(
      [
        { recipientNumber: "+27821234567", message: "Hi Thandi" },
        { recipientNumber: "+27831234567", message: "Hi Sipho" },
      ],
      config,
      fetchImpl as unknown as typeof fetch
    );
    expect(result).toEqual({ status: "sent", accepted: 2, failed: 0 });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(ZOOMCONNECT_BULK_URL);
    const headers = init.headers as Record<string, string>;
    expect(headers.email).toBe("practice@example.com");
    expect(headers.token).toBe("tok");
    expect(JSON.parse(init.body as string).sendSmsRequests).toHaveLength(2);
  });

  it("batches large sends and reports partial failure", async () => {
    let call = 0;
    const fetchImpl = vi.fn(async () => new Response("{}", { status: call++ === 0 ? 200 : 500 }));
    const messages = Array.from({ length: 150 }, (_, i) => ({ recipientNumber: `+278212${String(i).padStart(5, "0")}`, message: "x" }));
    const result = await sendSms(messages, config, fetchImpl as unknown as typeof fetch);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ status: "partial", accepted: 100, failed: 50 });
  });

  it("does nothing when not configured", async () => {
    const fetchImpl = vi.fn();
    const result = await sendSms([{ recipientNumber: "+27821234567", message: "x" }], { enabled: false }, fetchImpl as unknown as typeof fetch);
    expect(result.status).toBe("not_configured");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
