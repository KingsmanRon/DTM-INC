import { describe, expect, it } from "vitest";
import { isRouterResponse } from "@/lib/router-commit";

const origin = "https://dtm.example";
const entry = (name: string, initiatorType = "fetch", entryType = "resource") => ({ name, initiatorType, entryType });

describe("isRouterResponse", () => {
  it("matches App Router data fetches", () => {
    expect(isRouterResponse(entry(`${origin}/messages?section=history&_rsc=abc12`), origin)).toBe(true);
    expect(isRouterResponse(entry(`${origin}/patients?_rsc=x`), origin)).toBe(true);
  });
  it("ignores API calls, other origins, and non-fetch resources", () => {
    expect(isRouterResponse(entry(`${origin}/api/v1/messages/campaigns`), origin)).toBe(false);
    expect(isRouterResponse(entry("https://other.example/page?_rsc=1"), origin)).toBe(false);
    expect(isRouterResponse(entry(`${origin}/_next/static/chunks/app.js?_rsc=1`, "script"), origin)).toBe(false);
    expect(isRouterResponse(entry(`${origin}/x?_rsc=1`, "fetch", "navigation"), origin)).toBe(false);
  });
});
