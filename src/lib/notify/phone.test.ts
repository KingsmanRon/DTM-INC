import { describe, expect, it } from "vitest";
import { formatMobile, maskPhone, normalizeMobile, parseMobile } from "@/lib/notify/phone";

// Synthetic numbers in valid mobile ranges; none belong to patients.
describe("parseMobile", () => {
  it.each([
    ["082 555 0123", "+27825550123"],
    ["0825550123", "+27825550123"],
    ["+27 82 555 0123", "+27825550123"],
    ["0027825550123", "+27825550123"],
    ["27825550123", "+27825550123"],
  ])("South African %s -> %s", (input, e164) => {
    expect(parseMobile(input)).toEqual({ ok: true, value: { e164, country: "ZA" } });
  });

  it.each([
    ["+267 71 123 456", "BW"],
    ["+266 5012 3456", "LS"],
    ["+268 7612 3456", "SZ"],
    ["+264 81 123 4567", "NA"],
    ["+263 71 234 5678", "ZW"],
    ["+258 82 123 4567", "MZ"],
  ])("neighbouring country %s -> %s", (input, country) => {
    const r = parseMobile(input);
    expect(r.ok && r.value.country).toBe(country);
  });

  it("rejects landlines: they cannot receive SMS", () => {
    expect(parseMobile("011 555 0123")).toEqual({ ok: false, problem: "not_mobile" });
  });

  it("rejects countries outside the supported list", () => {
    expect(parseMobile("+1 202 555 0123")).toEqual({ ok: false, problem: "unsupported_country" });
  });

  it.each(["", "   ", null, undefined])("empty %p", (v) => {
    expect(parseMobile(v)).toEqual({ ok: false, problem: "empty" });
  });

  it.each(["abc", "082", "+27 82 555 01234567"])("invalid %p", (v) => {
    expect(parseMobile(v)).toEqual({ ok: false, problem: "invalid" });
  });
});

describe("helpers", () => {
  it("normalizeMobile returns E.164 or null", () => {
    expect(normalizeMobile("082 555 0123")).toBe("+27825550123");
    expect(normalizeMobile("011 555 0123")).toBeNull();
  });
  it("formatMobile shows SA numbers nationally, others internationally", () => {
    expect(formatMobile("+27825550123")).toBe("082 555 0123");
    expect(formatMobile("+26771123456")).toMatch(/^\+267 /);
  });
  it("maskPhone keeps only the last three digits", () => {
    expect(maskPhone("+27825550123")).toBe("•••••••••123");
    expect(maskPhone("+27825550123")).not.toContain("555");
  });
});
