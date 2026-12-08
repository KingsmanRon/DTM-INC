// Communications worker tick (src/lib/notify/outbox.ts). Called every five
// minutes by Supabase pg_cron + pg_net (docs/hardening/08-runbook.md) and once a
// day by Vercel Cron as a fallback. Same shared-secret check as the other
// internal jobs: Authorization: Bearer <CRON_SECRET>.
//
// Safe to call concurrently or repeatedly: claims are atomic and every
// message has a dedupe key, so overlapping ticks never send twice.
import type { NextRequest } from "next/server";
import { jsonError, jsonOk } from "@/lib/api/http";
import { runTickNow } from "@/lib/notify/runner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function handle(req: NextRequest) {
  const expected = process.env.CRON_SECRET;
  if (!expected) return jsonError(500, "cron_secret_unset");
  if ((req.headers.get("authorization") ?? "") !== `Bearer ${expected}`) return jsonError(401, "unauthorised");
  const report = await runTickNow(45_000);
  return jsonOk({ ok: report.errors.length === 0, ...report, ran_at: new Date().toISOString() });
}

export const GET = handle;
export const POST = handle;
