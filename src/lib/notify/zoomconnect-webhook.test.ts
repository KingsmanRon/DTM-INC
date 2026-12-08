import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import {
  checksumMessage,
  parseNonceDate,
  verifyDeliveryReport,
  zoomConnectChecksum,
} from "@/lib/notify/zoomconnect-webhook";

describe("zoomConnectChecksum", () => {
  // The worked example from zoomconnect.com/api ("Delivery reports / reply
  // callbacks", PHP sample).
  const params = {
    to: "+27725551234",
    from: "+27726661234",
    campaign: "campaign",
    dataField: "data",
    date: "201405161005",
    messageId: "24567",
    message: "Test + Message",
    nonce: "e273f177-6275-974f-1a12-0d8b92c5b3cb",
    "nonce-date": "2014051610050102",
  };

  it("builds exactly the string the official example says is hashed", () => {
    expect(checksumMessage({ ...params, checksum: "ignored" })).toBe(
      "campaign=campaign&dataField=data&date=201405161005&from=+27726661234&message=Test + Message" +
        "&messageId=24567&nonce=e273f177-6275-974f-1a12-0d8b92c5b3cb&nonce-date=2014051610050102&to=+27725551234"
    );
  });

  it("is HMAC-SHA1 (hex) of that string with the shared secret", () => {
    expect(zoomConnectChecksum(params, "secret")).toBe(
      createHmac("sha1", "secret").update(checksumMessage(params)).digest("hex")
    );
    expect(zoomConnectChecksum(params, "secret")).toMatch(/^[0-9a-f]{40}$/);
  });

  it("documents that the published example digest does not reproduce (see API contract doc)", () => {
    // If Zoom Connect corrects its example, or our construction is wrong,
    // this flips: then revisit checksumMessage and the contract doc.
    expect(zoomConnectChecksum(params, "secret")).not.toBe("9d0e933a457eabf94a73d7e15dd8849e89834464");
  });

  it("ignores the checksum parameter itself", () => {
    const p = { a: "1", b: "2" };
    expect(zoomConnectChecksum({ ...p, checksum: "zzz" }, "s")).toBe(zoomConnectChecksum(p, "s"));
  });
});

describe("verifyDeliveryReport", () => {
  const secret = "test-secret";
  const now = Date.UTC(2026, 11, 8, 10, 0, 0); // 12:00 practice time
  function report(overrides: Record<string, string> = {}) {
    const p: Record<string, string> = {
      nonce: "6110900b-a3e3-4ae7-9c80-c446086f8882",
      status: "DELIVERED",
      messageId: "40124213",
      "nonce-date": "20261208120500", // expires 12:05 practice time
      ...overrides,
    };
    return { ...p, checksum: zoomConnectChecksum(p, secret) };
  }

  it("accepts a correctly signed, unexpired report", () => {
    expect(verifyDeliveryReport(report(), { secret, now })).toEqual({
      ok: true,
      report: { nonce: "6110900b-a3e3-4ae7-9c80-c446086f8882", status: "DELIVERED", messageId: "40124213" },
    });
  });

  it("is off without a secret", () => {
    expect(verifyDeliveryReport(report(), { secret: undefined, now })).toEqual({ ok: false, reason: "not_configured" });
  });

  it("rejects a tampered status", () => {
    const r = { ...report(), status: "FAILED" };
    expect(verifyDeliveryReport(r, { secret, now })).toEqual({ ok: false, reason: "bad_checksum" });
  });

  it("rejects a report signed with another secret", () => {
    const p = { nonce: "n", status: "DELIVERED", messageId: "1", "nonce-date": "20261208120500" };
    const r = { ...p, checksum: zoomConnectChecksum(p, "other") };
    expect(verifyDeliveryReport(r, { secret, now })).toEqual({ ok: false, reason: "bad_checksum" });
  });

  it("rejects an expired report (replay of an old capture)", () => {
    const r = report({ "nonce-date": "20261208090000" }); // 3 hours earlier
    expect(verifyDeliveryReport(r, { secret, now })).toEqual({ ok: false, reason: "expired" });
  });

  it("requires the custom header when configured", () => {
    const opts = { secret, now, headerToken: "hdr" };
    expect(verifyDeliveryReport(report(), { ...opts, authorization: null })).toEqual({ ok: false, reason: "bad_header" });
    expect(verifyDeliveryReport(report(), { ...opts, authorization: "Bearer nope" })).toEqual({
      ok: false,
      reason: "bad_header",
    });
    expect(verifyDeliveryReport(report(), { ...opts, authorization: "Bearer hdr" }).ok).toBe(true);
  });

  it("rejects missing fields even when signed", () => {
    const p = { nonce: "n", status: "", messageId: "1", "nonce-date": "20261208120500" };
    expect(verifyDeliveryReport({ ...p, checksum: zoomConnectChecksum(p, secret) }, { secret, now })).toEqual({
      ok: false,
      reason: "missing_fields",
    });
  });

  it("parseNonceDate reads practice time (UTC+2)", () => {
    expect(parseNonceDate("20160120103235")).toBe(Date.UTC(2016, 0, 20, 8, 32, 35));
    expect(parseNonceDate("garbage")).toBeNull();
  });
});
