import type { NextRequest } from "next/server";
import { createHash } from "node:crypto";
import { z } from "zod";
import { requireRole } from "@/lib/auth/session";
import { getSupabaseAdmin, getSupabaseServer } from "@/lib/supabase/server";
import { writeAudit } from "@/lib/audit/log";
import { consumeRateLimit } from "@/lib/security/rate-limit";
import { clientIp, handleRouteError, jsonError, parseJson } from "@/lib/api/http";
import { MAX_DOCUMENT_BYTES } from "@/lib/documents/constants";
import {
  PDF_EXPORT_ERROR_MESSAGES,
  PDF_EXPORT_MAX_DOCUMENTS,
  PDF_EXPORT_MAX_SOURCE_BYTES,
  PdfExportError,
  buildDocumentPdf,
  contentDisposition,
  exportFilename,
  pdfStream,
} from "@/lib/documents/pdf-export";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const BUCKET = "patient-documents";
const EXPORT_RATE_LIMIT = 30; // exports per user per window
const EXPORT_RATE_WINDOW_S = 300;

// Operational kill switch, mirroring DTM_DOCUMENT_UPLOADS_PAUSED. Export is on
// unless explicitly disabled; when off the endpoint is invisible (404).
function exportEnabled() {
  return process.env.DTM_DOCUMENT_PDF_EXPORT_DISABLED !== "true";
}

const UUID = z.guid();
const ExportSchema = z.object({
  documentIds: z.array(z.guid()).min(1).max(PDF_EXPORT_MAX_DOCUMENTS),
});

// Download is a POST with a JSON body so it cannot be fired by a cross-site
// link, image or plain form: a browser can only send application/json
// cross-origin after a CORS preflight, which this API never grants. Fetch
// metadata and Origin are checked as well, as a belt-and-braces measure.
function crossSiteRequest(req: NextRequest): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return true;
  const origin = req.headers.get("origin");
  if (origin) {
    const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
    try {
      if (!host || new URL(origin).host !== host) return true;
    } catch {
      return true;
    }
  }
  const type = req.headers.get("content-type") ?? "";
  return !type.toLowerCase().startsWith("application/json");
}

const NO_STORE = "private, no-store, no-cache, max-age=0, must-revalidate";

// POST /api/v1/patients/:id/documents/export   { documentIds: uuid[] }
//
// Returns ONE PDF for the selected documents of ONE patient, generated on
// demand and streamed back. Nothing is written to Storage or the database
// except the audit row. A single stored PDF is returned unchanged; images are
// converted; several documents are combined in the order given.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireRole(["doctor", "staff"]);
    if (!exportEnabled()) return jsonError(404, "not_found");
    if (crossSiteRequest(req)) return jsonError(403, "forbidden");

    const { id } = await params;
    if (!UUID.safeParse(id).success) return jsonError(404, "not_found");
    const body = await parseJson(req, ExportSchema);
    const documentIds = [...new Set(body.documentIds.map((d) => d.toLowerCase()))];

    const admin = getSupabaseAdmin();
    // Keyed by user, not IP: the whole practice shares one public IP.
    const allowed = await consumeRateLimit(admin, "document-pdf-export", `user:${session.userId}`, EXPORT_RATE_LIMIT, EXPORT_RATE_WINDOW_S, false);
    if (!allowed) return jsonError(429, "rate_limited", "Too many downloads in a short time. Please wait a few minutes and try again.");

    // Authorisation reads run under the CALLER's RLS context, so the database
    // independently confirms this user may see this patient and these rows.
    const supabase = await getSupabaseServer();
    const { data: patient, error: patientErr } = await supabase
      .from("patients")
      .select("id, file_number")
      .eq("id", id)
      .maybeSingle();
    if (patientErr) return jsonError(500, "db_error");
    if (!patient) return jsonError(404, "not_found");

    const { data: rows, error: docsErr } = await supabase
      .from("patient_documents")
      .select("id, patient_id, storage_key, original_filename, file_size, storage_object_deleted_at")
      .in("id", documentIds)
      .eq("patient_id", id)
      .is("archived_at", null);
    if (docsErr) return jsonError(500, "db_error");

    // Every requested document must resolve to THIS patient. One stray id —
    // another patient's document, an archived one, or a guess — fails the whole
    // request with the same 404, so the response never reveals which id or
    // whose record it was. Recorded as an access denial for review.
    const byId = new Map((rows ?? []).filter((r) => r.patient_id === id).map((r) => [r.id, r]));
    if (byId.size !== documentIds.length) {
      await writeAudit({
        actorUserId: session.userId,
        actorRole: session.role,
        action: "access_denied",
        entityType: "patient_documents",
        patientId: id,
        metadata: { kind: "pdf_export", reason: "document_not_in_patient_file", requested: documentIds.length, matched: byId.size },
        ipAddress: clientIp(req),
        userAgent: req.headers.get("user-agent"),
      });
      return jsonError(404, "not_found");
    }
    const ordered = documentIds.map((d) => byId.get(d)!);

    if (ordered.some((r) => r.storage_object_deleted_at)) {
      return jsonError(410, "document_unavailable", "One of these documents is no longer available in storage.");
    }
    const declaredTotal = ordered.reduce((sum, r) => sum + Number(r.file_size ?? 0), 0);
    if (declaredTotal > PDF_EXPORT_MAX_SOURCE_BYTES) {
      return jsonError(413, "export_too_large", "These documents are too large to combine. Select fewer documents.");
    }

    const sources = [];
    let actualTotal = 0;
    for (const r of ordered) {
      const { data: blob, error: dlErr } = await admin.storage.from(BUCKET).download(r.storage_key);
      if (dlErr || !blob) return jsonError(502, "storage_unavailable", "The document store couldn't be reached. Please try again.");
      if (blob.size > MAX_DOCUMENT_BYTES) return jsonError(413, "export_too_large", "This document is too large to export.");
      actualTotal += blob.size;
      if (actualTotal > PDF_EXPORT_MAX_SOURCE_BYTES) {
        return jsonError(413, "export_too_large", "These documents are too large to combine. Select fewer documents.");
      }
      sources.push({ id: r.id, filename: r.original_filename, bytes: new Uint8Array(await blob.arrayBuffer()) });
    }

    const exportedAt = new Date();
    let result;
    try {
      result = await buildDocumentPdf(sources, { fileNumber: patient.file_number ?? "", exportedAt });
    } catch (err) {
      if (err instanceof PdfExportError) {
        const name = err.documentId ? byId.get(err.documentId)?.original_filename ?? null : null;
        const status = err.code === "unsupported_format" || err.code === "heic_not_supported" ? 415
          : err.code === "image_too_large" || err.code === "too_many_pages" ? 413
          : 422;
        console.warn("[documents/export] conversion refused", { code: err.code });
        return jsonError(status, err.code, name ? `${name}: ${PDF_EXPORT_ERROR_MESSAGES[err.code]}` : PDF_EXPORT_ERROR_MESSAGES[err.code], { documentId: err.documentId });
      }
      throw err;
    }

    const sha256 = createHash("sha256").update(result.bytes).digest("hex");
    await writeAudit({
      actorUserId: session.userId,
      actorRole: session.role,
      action: "document_download",
      entityType: "patient_documents",
      entityId: ordered.length === 1 ? ordered[0]!.id : null,
      patientId: id,
      metadata: {
        kind: "pdf_export",
        mode: result.mode,
        document_ids: ordered.map((r) => r.id),
        count: ordered.length,
        pages: result.pages,
        bytes: result.bytes.length,
        sha256,
      },
      ipAddress: clientIp(req),
      userAgent: req.headers.get("user-agent"),
    });

    return new Response(pdfStream(result.bytes), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Length": String(result.bytes.length),
        "Content-Disposition": contentDisposition(exportFilename(sources, patient.file_number ?? "", exportedAt)),
        "Cache-Control": NO_STORE,
        Pragma: "no-cache",
        Expires: "0",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "X-Content-SHA256": sha256,
      },
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
