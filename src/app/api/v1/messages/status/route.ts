// GET /api/v1/messages/status — spend against limits, and the live Zoom
// Connect balance with a low-credit warning. Doctor + staff.
import { requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { handleRouteError, jsonError, jsonOk } from "@/lib/api/http";
import { getSmsProvider } from "@/lib/notify/runner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const session = await requireRole(["doctor", "staff"]);
    const supabase = await getSupabaseServer();
    if (session.role === "staff") {
      const {data: settings} = await supabase.from("clinical_sms_availability").select("sms_enabled").single();
      if (!settings) return jsonError(503, "unavailable", "Messaging availability could not be checked.");
      return jsonOk({ available: settings.sms_enabled && getSmsProvider().configured });
    }
    const [{ data: spend }, { data: settings }] = await Promise.all([
      supabase.rpc("doctor_sms_spend").maybeSingle(),
      supabase.from("doctor_sms_settings").select("sms_enabled,low_credit_threshold").single(),
    ]);
    if (!settings || !spend) return jsonError(503, "unavailable", "Messaging settings could not be loaded.");
    const provider = getSmsProvider();
    let balance: number | null = null;
    if (provider.configured) {
      try {
        balance = await provider.getBalance();
      } catch {
        balance = null;
      }
    }
    return jsonOk({
      configured: provider.configured,
      smsEnabled: settings.sms_enabled,
      balance,
      lowCredit: balance !== null && balance < settings.low_credit_threshold,
      spend,
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
