"use client";

import Link from "next/link";

import { useCallback, useEffect, useRef, useState } from "react";
import { getSupabaseBrowser } from "@/lib/supabase/client";
import { DOCUMENT_CATEGORIES, type DocumentCategory, MAX_DOCUMENT_BYTES, SOFT_DOCUMENT_WARNING_BYTES } from "@/lib/documents/constants";
import { optimiseDocumentImage } from "@/lib/documents/optimise";

const BUCKET = "patient-documents";

type Doc = { id: string; category: string; original_filename: string; mime_type?: string | null; file_size: number; uploaded_at: string };

// Must match PDF_EXPORT_MAX_DOCUMENTS on the server (pdf-export.ts is server-only).
const MAX_EXPORT_DOCUMENTS = 20;

// HEIC photos can't be decoded server-side yet; offer View instead of PDF.
function canExportPdf(d: Doc): boolean {
  const m = (d.mime_type ?? "").toLowerCase();
  // Older rows may lack reliable MIME metadata. The export route still sniffs bytes.
  if (!m || m === "application/octet-stream") return true;
  return ["application/pdf", "image/jpeg", "image/jpg", "image/png", "image/webp"].includes(m);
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

const categoryNames: Record<DocumentCategory, string> = {
  id_copy: "ID copy", medical_aid_card: "Medical aid card", consent_form: "Consent form",
  referral_letter: "Referral letter", pathology_result: "Pathology result", imaging_report: "Imaging report",
  correspondence: "Correspondence", other: "Other",
};

function DocumentIcon({ image }: { image: boolean }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" className="w-5 h-5 mt-0.5 shrink-0 text-accent-teal" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
    {image ? <><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8" cy="9" r="1.5"/><path d="m4 18 5-5 3 3 4-6 5 7"/></>
      : <><path d="M5 3h9l5 5v13H5z M14 3v6h5"/><path d="M8 13h8m-8 4h6"/></>}
  </svg>;
}

export function DocumentsTab({ patientId }: { patientId: string }) {
  return <PatientDocuments key={patientId} patientId={patientId} />;
}

function PatientDocuments({ patientId }: { patientId: string }) {
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [dragging, setDragging] = useState(false);
  const [notice, setNotice] = useState("");
  const refreshVersion = useRef(0);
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
  const [pdfJob, setPdfJob] = useState<string | null>(null);
  const exporting = pdfJob !== null;
  const [exportError, setExportError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const version = ++refreshVersion.current;
    try {
      const res = await fetch(`/api/v1/patients/${patientId}/documents`, { credentials: "same-origin", cache: "no-store" });
      if (!res.ok) throw new Error();
      const j = await res.json();
      if (version !== refreshVersion.current) return;
      const list: Doc[] = j.documents;
      setDocs(list);
      setSelected(prev => prev.filter(id => list.some(d => d.id === id && canExportPdf(d))));
      setUploadsAvailable(j.uploadsAvailable === true);
      setLoadState("ready");
    } catch {
      if (version !== refreshVersion.current) return;
      setLoadState("error"); setUploadsAvailable(null); setSelected([]); setDocs([]);
    }
  }, [patientId]);
  useEffect(() => { void refresh(); }, [refresh]);

  async function onUpload(file: File) {
    if (busy || uploadsAvailable !== true) return;
    if (file.size === 0) { setError("That file is empty."); return; }
    setNotice(""); setBusy(true); setError(null); setWarning(null); setUploadStatus("Optimising document…");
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

      setUploadStatus("Requesting a secure upload…");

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
      setUploadStatus("Transferring the file…");
      const supabase = getSupabaseBrowser();
      const { error: upErr } = await supabase.storage
        .from(BUCKET)
        .uploadToSignedUrl(path, token, uploadFile, { contentType: uploadFile.type });
      if (upErr) { setError("Upload failed while sending the file."); return; }

      // 3. Finalise: server re-checks size, sniffs content, hashes and records.
      setUploadStatus("Verifying and saving the document…");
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

      setNotice("Document uploaded.");
      await refresh();
    } catch {
      setError("Could not confirm the upload. Refresh the documents before trying again.");
    } finally {
      setBusy(false); setUploadStatus(null);
    }
  }

  async function openDoc(docId: string) {
    setError(null);
    const tab = window.open("about:blank", "_blank");
    if (!tab) { setError("Allow a new tab to view the document."); return; }
    tab.opener = null;
    try {
      const res = await fetch(`/api/v1/patients/${patientId}/documents/${docId}`, { credentials: "same-origin", cache: "no-store" });
      if (!res.ok) throw new Error();
      const { url } = await res.json();
      const link = tab.document.createElement("a");
      link.href = url;
      link.rel = "noreferrer";
      link.referrerPolicy = "no-referrer";
      tab.document.body.appendChild(link);
      link.click();
    } catch { tab.close(); setError("Could not open the document. Please try again."); }
  }

  // Generate the PDF on demand and save it. The server streams it with
  // no-store headers; the bytes only live in this tab's memory until saved.
  async function downloadPdf(documentIds: string[], job: string) {
    if (exporting || documentIds.length === 0) return;
    setPdfJob(job); setExportError(null);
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
      setPdfJob(null);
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
    } catch { setRemoveError("Could not confirm removal. Refresh the list before trying again."); } finally {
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
    } catch { setRenameError("Could not confirm the rename. Refresh the list before trying again."); } finally {
      setRenaming(false);
    }
  }

  const eligible = docs.filter(canExportPdf);
  return (
    <div className="space-y-4">
      <section className="card !p-4 sm:!p-5 space-y-3" aria-labelledby="upload-heading">
        <h3 id="upload-heading" className="section-title">Upload a document</h3>
        {uploadsAvailable === false && <p role="status" className="text-sm text-state-warning"><strong>Storage unavailable.</strong> New uploads are temporarily paused.</p>}
        {loadState === "loading" && <p role="status" className="text-sm">Checking storage availability…</p>}
        <div className="grid gap-3 sm:grid-cols-[minmax(10rem,1fr)_minmax(0,2fr)] items-center">
          <div><label className="label" htmlFor="doc-category">Document category</label>
            <select id="doc-category" className="input" value={category} disabled={uploadsAvailable !== true || busy} onChange={e => setCategory(e.target.value)}>
              {DOCUMENT_CATEGORIES.map(c => <option key={c} value={c}>{categoryNames[c]}</option>)}
            </select></div>
          <div className={`min-w-0 rounded-lg border border-dashed p-3 ${dragging ? "border-accent-teal" : "border-border-subtle"}`}
            onDragOver={e => { e.preventDefault(); setDragging(!busy && uploadsAvailable === true); }}
            onDragLeave={() => setDragging(false)} onDrop={e => {
              e.preventDefault(); setDragging(false);
              if (busy || uploadsAvailable !== true) return;
              if (e.dataTransfer.files.length !== 1) { setError("Choose one document at a time."); return; }
              void onUpload(e.dataTransfer.files[0]!);
            }}>
            <label className="label" htmlFor="doc-file">Drop one document here or choose a file</label>
            <input id="doc-file" type="file" aria-describedby="doc-formats" accept="application/pdf,image/jpeg,image/png,image/heic,image/heif,image/webp"
              disabled={busy || uploadsAvailable !== true} className="block w-full min-w-0 text-sm file:mr-2 file:rounded file:border file:border-border-subtle file:bg-bg-primary file:px-3 file:py-1 file:text-text-primary"
              onChange={e => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void onUpload(f); }} />
            <p id="doc-formats" className="mt-1 text-xs text-text-secondary">PDF, JPG, PNG, HEIC or WebP · Up to 10 MB after optimisation</p>
          </div>
        </div>
        {busy && <p role="status" className="text-sm">{uploadStatus}</p>}
        {notice && <p role="status" className="text-sm text-state-success">{notice}</p>}
        {warning && <p role="status" className="text-state-warning text-sm">{warning}</p>}
        {error && <p role="alert" className="text-state-danger text-sm">{error}</p>}
      </section>
      <section className="card !p-4 sm:!p-5" aria-labelledby="file-heading">
        <div className="mb-3 flex flex-wrap gap-2 items-center justify-between">
          <h3 className="section-title" id="file-heading">Documents on file</h3>
          <Link prefetch={false} className="btn-secondary" href={`/messages?medicalAidPatient=${patientId}`}>Prepare medical aid SMS</Link>
          {eligible.length > 0 && <div className="flex flex-wrap items-center gap-2 text-sm">
            <button type="button" className="btn-secondary" disabled={exporting}
              onClick={() => setSelected(eligible.slice(0, MAX_EXPORT_DOCUMENTS).map(d => d.id))}>{eligible.length > MAX_EXPORT_DOCUMENTS ? "Select first 20" : "Select all"}</button>
            {selected.length > 0 && <>
              <button type="button" className="btn-secondary" disabled={exporting} onClick={() => setSelected([])}>Clear selection</button>
              <button type="button" className="btn-primary" disabled={exporting} onClick={() => downloadPdf(selected, "combined")}>
                {pdfJob === "combined" ? "Preparing PDF…" : `Download selected (${selected.length}) as PDF`}
              </button></>}
          </div>}
        </div>
        {exporting && <p role="status" className="text-sm">Preparing your PDF…</p>}
        {exportError ? <p role="alert" className="text-state-danger text-sm mb-2">{exportError}</p> : null}
        {selected.length >= MAX_EXPORT_DOCUMENTS ? <p className="text-xs text-text-secondary mb-2">Up to {MAX_EXPORT_DOCUMENTS} documents can be combined at once.</p> : null}
        {loadState === "error" ? <p role="alert" className="text-sm">Could not load this file’s documents. <button type="button" className="btn-secondary" onClick={() => { setLoadState("loading"); void refresh(); }}>Retry</button></p>
        : loadState === "loading" ? <p role="status" className="text-sm">Loading documents…</p> : docs.length === 0 ? <p className="text-text-secondary text-sm">No documents yet.</p> : (
          <ul className="divide-y divide-border-subtle">
            {docs.map((d) => {
              const ext = splitFileName(d.original_filename).ext;
              return (
              <li key={d.id} className="py-3 flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between lg:gap-3">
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
                      aria-label="Reason for removing this document (optional)" placeholder="Reason (optional) — e.g. uploaded to the wrong patient"
                      value={removeReason}
                      disabled={removing}
                      onChange={(e) => setRemoveReason(e.target.value)}
                    />
                    <div className="flex items-center gap-2">
                      <button type="button" className="btn-danger" disabled={removing} onClick={() => onRemove(d.id)}>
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
                             title={canExportPdf(d) ? undefined : "Use View for this file type"}
                             onChange={() => toggleSelected(d.id)} />
                      <DocumentIcon image={d.mime_type?.startsWith("image/") ?? false} />
                      <div className="min-w-0">
                      <div className="font-medium break-words">{d.original_filename}</div>
                      <div className="text-xs text-text-secondary">
                        {categoryNames[d.category as DocumentCategory] ?? d.category.replace(/_/g, " ")} · {d.file_size >= 1048576 ? (d.file_size / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(d.file_size / 1024)) + " KB"} · {new Date(d.uploaded_at).toLocaleDateString("en-ZA", { dateStyle: "medium", timeZone: "Africa/Johannesburg" })}
                        {!canExportPdf(d) && " · PDF conversion unavailable. Use View."}
                      </div>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
                      <button type="button" className="btn-primary" disabled={exporting || !canExportPdf(d)}
                        onClick={() => downloadPdf([d.id], d.id)}>{pdfJob === d.id ? "Preparing PDF…" : "Download PDF"}</button>
                      <button type="button" className="btn-secondary" onClick={() => openDoc(d.id)}>View</button>
                      <details className="relative"><summary className="btn-secondary cursor-pointer" aria-label={`More actions for ${d.original_filename}`}>More</summary>
                        <div className="absolute right-0 z-10 min-w-28 rounded border border-border-subtle bg-surface-elevated p-1 shadow-lg">
                          <button type="button" className="block w-full px-3 py-2 text-left" onClick={() => startRename(d)}>Rename</button>
                          <button type="button" className="block w-full px-3 py-2 text-left text-state-danger" onClick={() => startRemove(d)}>Remove</button>
                        </div>
                      </details>
                    </div>
                  </>
                )}
              </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
