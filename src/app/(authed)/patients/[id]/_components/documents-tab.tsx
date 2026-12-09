"use client";

import { useEffect, useState } from "react";
import { getSupabaseBrowser } from "@/lib/supabase/client";
import { MAX_DOCUMENT_BYTES, SOFT_DOCUMENT_WARNING_BYTES } from "@/lib/documents/constants";
import { optimiseDocumentImage } from "@/lib/documents/optimise";

const BUCKET = "patient-documents";

type Doc = { id: string; category: string; original_filename: string; mime_type?: string | null; file_size: number; uploaded_at: string };

// Must match PDF_EXPORT_MAX_DOCUMENTS on the server (pdf-export.ts is server-only).
const MAX_EXPORT_DOCUMENTS = 20;

// HEIC photos can't be decoded server-side yet; offer View instead of PDF.
function canExportPdf(d: Doc): boolean {
  const m = (d.mime_type ?? "").toLowerCase();
  return m !== "image/heic" && m !== "image/heif";
}

// Read the download name from Content-Disposition (RFC 5987 form first).
function filenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header)?.[1];
  if (star) { try { return decodeURIComponent(star); } catch { /* fall through */ } }
  return /filename="([^"]+)"/i.exec(header)?.[1] ?? fallback;
}

// Map server error codes to messages a clinician can act on. Falls back to a
// generic line for anything unexpected (the old code surfaced raw codes).
function friendlyUploadError(code: unknown): string {
  switch (code) {
    case "storage_unavailable": return "Storage unavailable. New document uploads are temporarily unavailable. Please contact the practice administrator for assistance.";
    case "file_too_large": return "This document is too large. Please retake the photo closer to the page, crop unnecessary background, or upload a PDF.";
    case "unsupported_media_type": return "Unsupported file type. Use PDF, JPG, PNG, HEIC or WEBP.";
    case "invalid_file_content": return "That file's contents don't match a supported document type.";
    case "invalid_category": return "Please choose a valid category.";
    case "empty_file": return "That file is empty.";
    case "upload_intent_not_found":
    case "upload_intent_expired":
    case "upload_intent_mismatch": return "This upload session is no longer valid. Refresh the page and upload the file again.";
    case "uploaded_object_not_found": return "The upload didn't complete — please try again.";
    default: return "Upload failed.";
  }
}

// Split a filename into an editable base and a display-only extension, so the
// rename UI can lock the extension. Match mirrors the server's forceExtension
// (1–8 alphanumerics after a dot).
function splitFileName(filename: string): { base: string; ext: string } {
  const m = /^(.*)\.([A-Za-z0-9]{1,8})$/.exec(filename);
  if (m && m[1]) return { base: m[1], ext: m[2] ?? "" };
  return { base: filename, ext: "" };
}

const CATEGORIES = [
  "id_copy", "medical_aid_card", "consent_form", "referral_letter",
  "pathology_result", "imaging_report", "correspondence", "other",
];

export function DocumentsTab({ patientId }: { patientId: string }) {
  const [docs, setDocs] = useState<Doc[]>([]);
  const [uploadsAvailable, setUploadsAvailable] = useState<boolean | null>(null);
  const [category, setCategory] = useState("other");
  const [busy, setBusy] = useState(false);
  const [uploadStatus, setUploadStatus] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [removeReason, setRemoveReason] = useState("");
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  async function refresh() {
    const res = await fetch(`/api/v1/patients/${patientId}/documents`, { credentials: "same-origin" });
    if (res.ok) {
      const j = await res.json();
      const list: Doc[] = j.documents ?? [];
      setDocs(list);
      // Drop selections for documents that are no longer listed.
      setSelected((prev) => prev.filter((id) => list.some((d) => d.id === id)));
      setUploadsAvailable(j.uploadsAvailable === true);
    } else { setUploadsAvailable(null); }
  }
  useEffect(() => { refresh(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [patientId]);

  async function onUpload(file: File) {
    if (busy || uploadsAvailable !== true) return;
    setBusy(true); setError(null); setWarning(null); setUploadStatus("Optimising document…");
    try {
      const originalFilename = file.name;
      const optimised = await optimiseDocumentImage(file);
      const uploadFile = optimised.file;

      // 0. Post-optimisation size checks — the server enforces the same hard limit.
      if (uploadFile.size > MAX_DOCUMENT_BYTES) {
        setError("This document is too large. Please retake the photo closer to the page, crop unnecessary background, or upload a PDF.");
        return;
      }
      if (uploadFile.size > SOFT_DOCUMENT_WARNING_BYTES) {
        setWarning("This document is larger than 5 MB after optimisation and may take longer to upload.");
      }

      setUploadStatus("Uploading document…");

      // 1. Ask the API for a single-use signed upload URL (tiny JSON request,
      //    no file bytes — so it never hits Vercel's serverless body cap).
      const initRes = await fetch(`/api/v1/patients/${patientId}/documents`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ filename: uploadFile.name, originalFilename, category, mime: uploadFile.type, size: uploadFile.size }),
      });
      if (!initRes.ok) {
        const j = await initRes.json().catch(() => ({}));
        if (j.error === "storage_unavailable") setUploadsAvailable(false);
        setError(friendlyUploadError(j.error));
        return;
      }
      const { path, token } = await initRes.json();

      // 2. Send the bytes straight to Supabase Storage. Browser -> Supabase,
      //    never through our function, so the 4.5 MB cap is out of the path.
      const supabase = getSupabaseBrowser();
      const { error: upErr } = await supabase.storage
        .from(BUCKET)
        .uploadToSignedUrl(path, token, uploadFile, { contentType: uploadFile.type });
      if (upErr) { setError("Upload failed while sending the file."); return; }

      // 3. Finalise: server re-checks size, sniffs content, hashes and records.
      const finRes = await fetch(`/api/v1/patients/${patientId}/documents/finalize`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ storageKey: path, filename: originalFilename, category, mime: uploadFile.type }),
      });
      if (!finRes.ok) {
        const j = await finRes.json().catch(() => ({}));
        setError(friendlyUploadError(j.error));
        return;
      }

      await refresh();
    } finally {
      setBusy(false); setUploadStatus(null);
    }
  }

  async function openDoc(docId: string) {
    const res = await fetch(`/api/v1/patients/${patientId}/documents/${docId}`, { credentials: "same-origin" });
    if (!res.ok) return;
    const j = await res.json();
    window.open(j.url, "_blank", "noopener,noreferrer");
  }

  // Generate the PDF on demand and save it. The server streams it with
  // no-store headers; the bytes only live in this tab's memory until saved.
  async function downloadPdf(documentIds: string[]) {
    if (exporting || documentIds.length === 0) return;
    setExporting(true); setExportError(null);
    try {
      const res = await fetch(`/api/v1/patients/${patientId}/documents/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        body: JSON.stringify({ documentIds }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        setExportError(j.message && j.message !== "Request failed." ? j.message : "Couldn't create the PDF — please try again.");
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filenameFromDisposition(res.headers.get("content-disposition"), "documents.pdf");
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch {
      setExportError("Couldn't create the PDF — please check your connection and try again.");
    } finally {
      setExporting(false);
    }
  }

  function toggleSelected(id: string) {
    setSelected((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : prev.length >= MAX_EXPORT_DOCUMENTS ? prev : [...prev, id]);
  }

  // Edit the base name only — the extension is shown locked beside the field
  // and re-applied server-side, so it can't be changed or duplicated.
  function startRename(d: Doc) { setEditingId(d.id); setDraftName(splitFileName(d.original_filename).base); setRenameError(null); setRemovingId(null); }
  function cancelRename() { setEditingId(null); setDraftName(""); setRenameError(null); }

  // Remove = SOFT archive (mis-upload correction). The server keeps the bytes
  // and the row for the audit trail; the document just leaves this list.
  function startRemove(d: Doc) { setRemovingId(d.id); setRemoveReason(""); setRemoveError(null); setEditingId(null); }
  function cancelRemove() { setRemovingId(null); setRemoveReason(""); setRemoveError(null); }

  async function onRemove(docId: string) {
    setRemoving(true); setRemoveError(null);
    try {
      const res = await fetch(`/api/v1/patients/${patientId}/documents/${docId}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(removeReason.trim() ? { reason: removeReason.trim() } : {}),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        setRemoveError(j.message ?? "Couldn't remove — please try again.");
        return;
      }
      setRemovingId(null); setRemoveReason("");
      await refresh();
    } finally {
      setRemoving(false);
    }
  }

  async function onRename(docId: string) {
    const name = draftName.trim();
    if (!name) { setRenameError("Name can't be empty."); return; }
    setRenaming(true); setRenameError(null);
    try {
      const res = await fetch(`/api/v1/patients/${patientId}/documents/${docId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ filename: name }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        setRenameError(j.message ?? "Couldn't rename — please try again.");
        return;
      }
      setEditingId(null); setDraftName("");
      await refresh();
    } finally {
      setRenaming(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="card flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
        {uploadsAvailable === false ? <p role="status" className="w-full text-state-danger text-sm font-medium"><strong className="block">Storage unavailable</strong>New document uploads are temporarily unavailable. Please contact the practice administrator for assistance.</p> : null}
        {uploadsAvailable === null ? <p role="status" className="w-full text-text-secondary text-sm">Checking storage availability…</p> : null}
        <div className="w-full sm:w-auto">
          <label className="label">Category</label>
          <select className="input sm:w-56" value={category} disabled={uploadsAvailable !== true || busy} onChange={(e) => setCategory(e.target.value)}>
            {CATEGORIES.map((c) => <option key={c} value={c}>{c.replace(/_/g, " ")}</option>)}
          </select>
        </div>
        <div className="w-full sm:w-auto">
          <label className="label">File (PDF, JPG, PNG, HEIC, WEBP — max 10 MB after optimisation)</label>
          <input type="file" accept="application/pdf,image/jpeg,image/png,image/heic,image/heif,image/webp"
                 disabled={busy || uploadsAvailable !== true}
                 className="block w-full max-w-full text-sm file:mr-3 file:rounded file:border file:border-border-subtle file:bg-surface-elevated file:px-3 file:py-1.5 file:text-text-primary"
                 onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) onUpload(f); }} />
        </div>
        {busy ? <span className="text-text-secondary text-sm">{uploadStatus ?? "Uploading document…"}</span> : null}
        {warning ? <span className="text-amber-600 text-sm">{warning}</span> : null}
        {error ? <span className="text-state-danger text-sm">{error}</span> : null}
      </div>

      <div className="card">
        <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <h3 className="section-title">Documents on file</h3>
          {docs.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              {selected.length > 0 ? <span className="text-xs text-text-secondary">{selected.length} selected</span> : null}
              <button type="button" className="btn-secondary" disabled={exporting || selected.length === 0}
                      onClick={() => downloadPdf(selected)}>
                {exporting ? "Preparing PDF…" : selected.length > 1 ? `Download ${selected.length} as one PDF` : "Download selected as PDF"}
              </button>
              {selected.length > 0 ? <button type="button" className="btn-secondary" disabled={exporting} onClick={() => setSelected([])}>Clear</button> : null}
            </div>
          ) : null}
        </div>
        {exportError ? <p role="alert" className="text-state-danger text-sm mb-2">{exportError}</p> : null}
        {selected.length >= MAX_EXPORT_DOCUMENTS ? <p className="text-xs text-text-secondary mb-2">Up to {MAX_EXPORT_DOCUMENTS} documents can be combined at once.</p> : null}
        {docs.length === 0 ? <p className="text-text-secondary text-sm">No documents yet.</p> : (
          <ul className="divide-y divide-border-subtle">
            {docs.map((d) => {
              const ext = splitFileName(d.original_filename).ext;
              return (
              <li key={d.id} className="py-2 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                {editingId === d.id ? (
                  <div className="flex-1">
                    <form className="flex flex-wrap items-center gap-2"
                          onSubmit={(e) => { e.preventDefault(); onRename(d.id); }}>
                      <input className="input min-w-0 flex-1" value={draftName} autoFocus disabled={renaming}
                             aria-label="New file name"
                             onChange={(e) => setDraftName(e.target.value)}
                             onKeyDown={(e) => { if (e.key === "Escape") cancelRename(); }} />
                      {ext ? <span className="text-text-secondary text-sm shrink-0">.{ext}</span> : null}
                      <button type="submit" className="btn-secondary" disabled={renaming}>Save</button>
                      <button type="button" className="btn-secondary" disabled={renaming} onClick={cancelRename}>Cancel</button>
                    </form>
                    {renameError ? <p className="text-state-danger text-xs mt-1">{renameError}</p> : null}
                  </div>
                ) : removingId === d.id ? (
                  <div className="flex-1 space-y-2">
                    <p className="text-sm">
                      Remove <span className="font-medium">{d.original_filename}</span> from this patient&apos;s file?
                    </p>
                    <p className="text-xs text-text-secondary">
                      The document leaves this list but is preserved for the audit record. Use this to
                      correct a wrong upload.
                    </p>
                    <input
                      className="input w-full"
                      placeholder="Reason (optional) — e.g. uploaded to the wrong patient"
                      value={removeReason}
                      disabled={removing}
                      onChange={(e) => setRemoveReason(e.target.value)}
                    />
                    <div className="flex items-center gap-2">
                      <button type="button" className="btn-primary" disabled={removing} onClick={() => onRemove(d.id)}>
                        {removing ? "Removing…" : "Remove document"}
                      </button>
                      <button type="button" className="btn-secondary" disabled={removing} onClick={cancelRemove}>Cancel</button>
                    </div>
                    {removeError ? <p className="text-state-danger text-xs">{removeError}</p> : null}
                  </div>
                ) : (
                  <>
                    <div className="min-w-0 flex items-start gap-2">
                      <input type="checkbox" className="mt-1 shrink-0"
                             aria-label={`Select ${d.original_filename} for PDF download`}
                             checked={selected.includes(d.id)}
                             disabled={exporting || !canExportPdf(d) || (!selected.includes(d.id) && selected.length >= MAX_EXPORT_DOCUMENTS)}
                             title={canExportPdf(d) ? undefined : "HEIC photos can't be converted to PDF yet"}
                             onChange={() => toggleSelected(d.id)} />
                      <div className="min-w-0">
                      <div className="font-medium truncate">{d.original_filename}</div>
                      <div className="text-xs text-text-secondary">
                        {d.category.replace(/_/g, " ")} · {(d.file_size / 1024).toFixed(0)} KB · {new Date(d.uploaded_at).toLocaleString()}
                      </div>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
                      <button className="btn-secondary" onClick={() => startRename(d)}>Rename</button>
                      <button className="btn-secondary" onClick={() => openDoc(d.id)}>View</button>
                      <button className="btn-secondary" disabled={exporting || !canExportPdf(d)}
                              title={canExportPdf(d) ? undefined : "HEIC photos can't be converted to PDF yet — use View"}
                              onClick={() => downloadPdf([d.id])}>Download PDF</button>
                      <button className="btn-secondary text-state-danger" onClick={() => startRemove(d)}>Remove</button>
                    </div>
                  </>
                )}
              </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
