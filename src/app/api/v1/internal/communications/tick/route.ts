import { timingSafeEqual, createHash } from "node:crypto";
import type { NextRequest } from "next/server";
import { jsonError, jsonOk } from "@/lib/api/http";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { runTickNow } from "@/lib/notify/runner";
import type { TickReport } from "@/lib/notify/outbox";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function handle(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return jsonError(503, "cron_secret_unset");
  const digest = (s: string) => createHash("sha256").update(s).digest();
  if (!timingSafeEqual(digest(req.headers.get("authorization") ?? ""), digest(`Bearer ${secret}`))) {
    return jsonError(401, "unauthorised");
  }
  try {
    const admin = getSupabaseAdmin();
    const { data: run, error } = await admin.from("communication_worker_runs").insert({}).select("id").single();
    if (error || !run) {
      console.error("[communications] worker run start failed", { code: error?.code ?? null });
      return jsonError(503, "worker_telemetry_unavailable");
    }

    let report: TickReport | undefined;
    try {
      report = await runTickNow(40_000);
    } finally {
      const ok = !!report && report.errors.length === 0 && !report.halted;
      const { error: writeError } = await admin.rpc("finish_communication_worker_run", {
        p_id: run.id, p_ok: ok, p_claimed: report?.claimed ?? 0,
        p_submitted: report?.submitted ?? 0, p_failed: (report?.rejected ?? 0) + (report?.needs_review ?? 0),
        p_released: report?.released ?? 0, p_halt: report?.halted ?? null,
      });
      if (writeError) {
        // Codes only: never request data. Dispatch has already happened.
        console.error("[communications] worker run finish failed", { code: writeError.code ?? null });
        throw new Error("worker_telemetry_unavailable");
      }
    }
    const ok = report.errors.length === 0 && !report.halted;
    return jsonOk({ ...report, errors: report.errors.map(e => e.split(":")[0]), ok, ran_at: new Date().toISOString() },
      { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } });
  } catch {
    return jsonError(503, "worker_execution_failed");
  }
}

export const GET = handle;
export const POST = handle;
