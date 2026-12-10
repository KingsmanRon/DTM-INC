// GET /api/v1/messages/status — spend against limits, and the live Zoom
// Connect balance with a low-credit warning. Doctor + staff.
import { requireRole } from "@/lib/auth/session";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { handleRouteError, jsonOk } from "@/lib/api/http";
import { getSmsProvider } from "@/lib/notify/runner";
import { loadSettings } from "@/lib/notify/campaigns";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const session = await requireRole(["doctor", "staff"]);
    const supabase = getSupabaseAdmin();
    if (session.role === "staff") {
      const settings = await loadSettings(getSupabaseAdmin());
      return jsonOk({ available: settings.sms_enabled && getSmsProvider().configured });
    }
    const [{ data: spend }, settings] = await Promise.all([
      supabase.rpc("sms_spend_status").maybeSingle(),
      loadSettings(getSupabaseAdmin()),
    ]);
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
