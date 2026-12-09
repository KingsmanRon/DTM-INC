// GET /api/v1/public/booking/availability?location=&type=&from=&to=
// Public (no session): free in-person slots per practice-local date. Returns
// start times only; never who is booked.
import type { NextRequest } from "next/server";
import { clientIp, jsonError, jsonOk } from "@/lib/api/http";
import { bookingEnabled } from "@/lib/notify/config";
import { getAvailability, getLocation, getType } from "@/lib/booking/data";
import { consumeRateLimit } from "@/lib/security/rate-limit";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { AvailabilityQuery } from "@/lib/validation/booking";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  if (!bookingEnabled()) return jsonError(404, "not_found");
  // Read-only: fails open if the limiter itself is unavailable.
  if (!(await consumeRateLimit(getSupabaseAdmin(), "avail", clientIp(req), 120, 60, false))) {
    return jsonError(429, "rate_limited", "Too many requests. Please wait a minute and try again.");
  }

  const parsed = AvailabilityQuery.safeParse(Object.fromEntries(req.nextUrl.searchParams));
  if (!parsed.success) return jsonError(422, "validation_error");

  try {
    const [location, type] = await Promise.all([getLocation(parsed.data.location), getType(parsed.data.type)]);
    if (!location || !type) return jsonError(404, "not_found", "That appointment is not available for booking.");
    const days = await getAvailability({ location, type, from: parsed.data.from, to: parsed.data.to });
    return jsonOk({ days }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("[booking] availability failed", (err as Error).message);
    return jsonError(503, "booking_unavailable", "Online booking is unavailable right now. Please call the rooms.");
  }
}
