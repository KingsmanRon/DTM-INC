// PATCH /api/v1/messages/settings — messaging settings (kill switch, spend
// limits, credit rates, birthdays, reminders). Doctor only; audited by the
// database with the names of the changed settings.
import type { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { handleRouteError, jsonError, jsonOk, parseJson } from "@/lib/api/http";
import { MessagingSettingsPayload } from "@/lib/validation/booking";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function PATCH(req: NextRequest) {
  try {
    await requireRole("doctor");
    const input = await parseJson(req, MessagingSettingsPayload);
    if (Object.keys(input).length === 0) return jsonError(422, "nothing_to_change");
    const supabase = await getSupabaseServer();
    const { error } = await supabase.rpc("update_messaging_settings", { p_settings: input });
    if (error) {
      if (error.code === "42501") return jsonError(403, "forbidden");
      if (error.code === "22023" || error.code === "23514") return jsonError(422, "invalid_settings", "Some settings are out of range.");
      return jsonError(500, "settings_failed", "Settings could not be saved. Please try again.");
    }
    return jsonOk({ ok: true });
  } catch (err) {
    return handleRouteError(err);
  }
}
