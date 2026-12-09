// PUT /api/v1/patients/:id/communications/guardian — record the verified
// parent or legal guardian who may receive a minor's birthday SMS.
// DELETE — revoke it. Doctor and staff.
//
// The staff member confirms they saw the guardian's identity document and the
// birth certificate or court order; only the method is kept, never copies.
// The RPCs check the role, refuse adults (22023) and write the audit row.
import type { NextRequest } from "next/server";
import { z } from "zod";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseServer } from "@/lib/supabase/server";
import { handleRouteError, jsonError, jsonOk, parseJson } from "@/lib/api/http";
import { formatMobile } from "@/lib/notify/phone";
import { SmsGuardianPayload } from "@/lib/validation/communications";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PatientId = z.guid();

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireRole(["doctor", "staff"]);
    const { id } = await params;
    if (!PatientId.safeParse(id).success) return jsonError(404, "not_found");
    const input = await parseJson(req, SmsGuardianPayload);
    const supabase = await getSupabaseServer();
    const { error } = await supabase.rpc("set_patient_sms_guardian", {
      p_patient_id: id,
      p_full_name: input.full_name,
      p_phone_e164: input.phone,
      p_relationship: input.relationship,
      p_verification_method: input.verification_method,
    });
    if (error) {
      if (error.code === "PT404" || error.code === "42501") return jsonError(404, "not_found");
      if (error.code === "22023") {
        return jsonError(422, "not_a_minor", "A guardian contact can only be recorded for a patient under 18.");
      }
      return jsonError(500, "update_failed", "Could not record the guardian.");
    }
    return jsonOk({
      guardian: {
        full_name: input.full_name,
        phone_display: formatMobile(input.phone),
        relationship: input.relationship,
        verification_method: input.verification_method,
        verified_at: new Date().toISOString(),
      },
    });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireRole(["doctor", "staff"]);
    const { id } = await params;
    if (!PatientId.safeParse(id).success) return jsonError(404, "not_found");
    const supabase = await getSupabaseServer();
    const { error } = await supabase.rpc("revoke_patient_sms_guardian", { p_patient_id: id });
    if (error) {
      if (error.code === "42501") return jsonError(404, "not_found");
      if (error.code === "PT404") return jsonError(404, "no_active_guardian", "There is no active guardian contact to revoke.");
      return jsonError(500, "update_failed", "Could not revoke the guardian.");
    }
    return jsonOk({ guardian: null });
  } catch (err) {
    return handleRouteError(err);
  }
}
