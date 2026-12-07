import { describe, expect, it } from "vitest";
import { formatSaMobile, normalizeSaMobile } from "@/lib/booking/phone";

describe("normalizeSaMobile", () => {
  it.each([
    ["082 123 4567", "+27821234567"],
    ["(082) 123-4567", "+27821234567"],
    ["+27 82 123 4567", "+27821234567"],
    ["0027821234567", "+27821234567"],
    ["27711234567", "+27711234567"],
    ["0612345678", "+27612345678"],
  ])("%s -> %s", (input, out) => expect(normalizeSaMobile(input)).toBe(out));

  it.each(["016 420 3160", "+44 7700 900123", "08212345", "", null, "abc"])("rejects %s", (input) => {
    expect(normalizeSaMobile(input)).toBeNull();
  });

  it("formats for display", () => expect(formatSaMobile("+27821234567")).toBe("082 123 4567"));
});
