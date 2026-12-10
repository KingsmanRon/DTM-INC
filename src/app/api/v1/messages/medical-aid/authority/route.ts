import type { NextRequest } from "next/server";
import { z } from "zod";
import { requireRole } from "@/lib/auth/session";
import { handleRouteError, jsonError, jsonOk, parseJson } from "@/lib/api/http";
import { getSupabaseServer } from "@/lib/supabase/server";

export async function PATCH(req: NextRequest) {
  try {
    await requireRole("doctor");
    const { dailyCap } = await parseJson(req, z.object({ dailyCap: z.number().int().min(0).max(100) }).strict());
    const db = await getSupabaseServer();
    const { error } = await db.rpc("set_medical_aid_authority", { p_daily_cap: dailyCap });
    if (error?.code === "42501") return jsonError(403, "forbidden", "Doctor verification is required.");
    if (error) return jsonError(503, "policy_unavailable", "The authorisation could not be saved.");
    return jsonOk({ dailyCap });
  } catch (error) { return handleRouteError(error); }
}
