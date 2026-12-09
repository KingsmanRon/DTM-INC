import { describe, expect, it } from "vitest";
import { fillTemplate, firstNameOf, smsLength } from "@/lib/notify/sms-text";

describe("smsLength", () => {
  it("counts GSM-7 parts", () => {
    expect(smsLength("a".repeat(160))).toEqual({ encoding: "GSM-7", units: 160, parts: 1 });
    expect(smsLength("a".repeat(161)).parts).toBe(2);
    expect(smsLength("€").units).toBe(2);
  });
  it("switches to UCS-2 for emoji", () => {
    const r = smsLength("Hi 😀");
    expect(r.encoding).toBe("UCS-2");
    expect(r.parts).toBe(1);
  });
});

describe("fillTemplate", () => {
  it("fills known fields and tidies gaps", () => {
    expect(fillTemplate("Hi {first_name}, see you at {time}.", { first_name: "Thandi", time: "09:30" })).toBe(
      "Hi Thandi, see you at 09:30."
    );
    expect(fillTemplate("Hi {first_name}, hello", {})).toBe("Hi, hello");
    expect(fillTemplate("{unknown} stays", {})).toBe("{unknown} stays");
  });
  it("takes a tidy first name", () => {
    expect(firstNameOf("THANDI grace Mokoena")).toBe("Thandi");
    expect(firstNameOf("")).toBe("");
  });
});
