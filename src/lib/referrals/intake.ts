// Responses for the referrer link: never cached, never sent with a Referer.
import "server-only";
import { NextResponse } from "next/server";

export const INTAKE_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex",
} as const;

export function intakeJson(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: INTAKE_HEADERS });
}
