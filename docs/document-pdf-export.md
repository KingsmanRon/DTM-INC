# Patient document "Download PDF" — investigation, plan and release notes

Requested by: reception (medical-aid submissions need scanned clinical reports and
supporting documents as PDF). Branch base: frozen RC `e2415f6`.

## 1. Investigation findings

| Area | What exists today (at `e2415f6`) | Consequence |
|---|---|---|
| Document viewer | `documents-tab.tsx` → `GET /api/v1/patients/:id/documents/:docId` returns a 5-minute signed Storage URL; the browser opens it in a new tab. Actions: Rename, View, Remove. No download or PDF action. | Confirms the report. "View" of an image gives a bare JPG/WEBP, not a PDF. |
| Storage | Private bucket `patient-documents` (10 MB limit; PDF, JPEG, PNG, HEIC, WEBP). Key `patientId/uuid/name`. Rows in `patient_documents`; `storage_key` is the live object; `storage_object_deleted_at` marks objects removed by clean-up. | The export can read through the service client once the row has been authorised. Nothing new needs storing. |
| Image optimisation | Client side (`optimise.ts`): resized to a maximum of 2200 px, JPEG q0.85, **keeps the original if it saves less than 10 %**. Server back-fill (`scripts/compress_patient_documents.ts`) re-encodes images as WEBP. | Stored images are JPEG, PNG, WEBP or **HEIC** (iPhone HEIC often fails the 10 % rule and is stored as-is). |
| Content validation | `validate.ts` checks the type from the file's own bytes (`file-type`) when the upload is finalised. | Reused: the export checks every source's type from its bytes, not from the stored `mime_type`. |
| Permissions | `requireRole(["doctor","staff"])` in the API; RLS `patient_documents_clinical_read` and `patients_clinical_read` = doctor or staff (single practice, so there are no per-clinician patient lists). Unauthorised roles get a 404 plus an `access_denied` audit row. | "Patient-level authorisation" = the caller's role, the patient visible under the caller's RLS, and **every** document belonging to that patient and not archived. |
| Signed URLs | Used for View (5 min) and uploads. The response headers on a signed URL are set by Supabase (object `cacheControl`), not by us. | Not reused for download: it can't send `no-store`, and the token sits in the URL. The export streams through our route instead. |
| Audit | Hash-chained `write_audit_entry_atomic` with an outbox fallback. The enum **already contains `document_download`** (in `0001_init_schema`, in the app's `AuditAction` type and in the admin audit viewer, and confirmed in the production inspection `after-deploy.tsv` → `audit_action`). It has never been emitted. | Audit needs no migration. |
| Existing PDF generation | `@react-pdf/renderer`: handwritten clinical notes (`clinical-notes/pdf`, doctor-only, feature-flagged) and onboarding PDF. | Reused: the route shape (role check, then build, sha256, `writeAudit`, then `no-store` attachment response). Not reused: the renderer — react-pdf can't import pages from existing PDFs, so it can't combine documents. |
| Image decoding | `sharp` 0.35.6 already installed (it was listed as a devDependency and is also Next's optional dependency). It decodes JPEG, PNG and WEBP. **It can't decode HEIC/HEVC** (tested: "HEVC … decoder plugin libde265 not built in"). | HEIC → PDF isn't possible without a new codec dependency (see open items). |
| Hosting limit | Vercel limits a buffered function response to 4.5 MB; **streamed** responses are exempt. Source files can be up to 10 MB. | The export is streamed. |
| CSRF | There is no global Origin check. API routes rely on cookies plus JSON bodies. | The export also checks Fetch-Metadata, Origin and Content-Type. |

## 2. Implementation (smallest safe change)

* `POST /api/v1/patients/:id/documents/export` with body `{ documentIds: uuid[] }`, 1–20 documents.
  1. `requireRole(["doctor","staff"])`. If the kill switch `DTM_DOCUMENT_PDF_EXPORT_DISABLED=true` is set, the route returns 404.
  2. Rejects cross-site requests (`Sec-Fetch-Site`, `Origin` ≠ host) and non-JSON requests with 403.
  3. Per-user rate limit, using the existing `consume_rate_limit` RPC (30 per 5 min, fails open because the route only reads).
  4. Reads the patient and documents **under the caller's RLS client** with `id IN (...) AND patient_id = :id AND archived_at IS NULL`. Any id that doesn't resolve fails the whole request with the same 404, and an `access_denied` audit row is written. The route never returns a partial export.
  5. Checks sizes from the rows (50 MB in total) before downloading, then again from the real bytes. Rejects objects that clean-up has removed (410).
  6. `buildDocumentPdf` (`src/lib/documents/pdf-export.ts`):
     * **A single stored PDF is returned byte-for-byte**: it isn't parsed or re-saved.
     * An image is decoded with sharp (EXIF auto-rotation, transparency flattened onto white, metadata/GPS stripped) and placed on an A4 page whose orientation follows the image, at its full stored resolution. An upright RGB or greyscale JPEG is embedded with its **original bytes** (no generation loss). PNG stays lossless. Everything else is re-encoded as JPEG q92 at 4:4:4. A small grey footer (file number, document name, export date, page x of y) sits in a reserved margin and never covers the image.
     * Combining: PDF pages are copied unchanged (`pdf-lib`) and images become pages, in the order selected.
     * Failures stop the export with a code: HEIC, unsupported bytes, truncated or corrupt images, corrupt PDFs, encrypted PDFs when combining, images over 50 MP, or more than 500 pages. The message names the file. The route never returns a partial PDF.
  7. Audits `document_download` with `{kind:"pdf_export", mode, document_ids, count, pages, bytes, sha256}`, only after the PDF has been built.
  8. Streams the response with `Cache-Control: private, no-store, no-cache, max-age=0, must-revalidate`, `Pragma: no-cache`, `Expires: 0`, `nosniff`, `Referrer-Policy: no-referrer`, an RFC 6266/5987 `Content-Disposition: attachment`, and `X-Content-SHA256`.
* UI (Documents tab): a **Download PDF** button on each row, a checkbox on each row, and **Download N as one PDF**. HEIC rows are disabled with a tooltip that points to View.
* Dependencies: `pdf-lib@1.17.1` (MIT, pure JS, offline, pinned exactly) has been added. `sharp` moved from devDependencies to dependencies at the same version, because the server now uses it at runtime. No paid service and no external conversion API.
* No permanent storage: nothing is uploaded, no row is written and nothing is cached. The source objects are only downloaded.

**Database schema changes: none.** This needs no migration and no new RPC, and RLS doesn't change. Everything used already exists in production: the `document_download` enum value, `consume_rate_limit`, and the `storage_object_deleted_at` column.

## 3. Tests (all synthetic data)

* `src/lib/documents/pdf-export.test.ts` (22 tests): the original-PDF hash is unchanged, including for encrypted PDFs; the original JPEG bytes are embedded; portrait and landscape layout; EXIF rotation; PNG stays lossless and is flattened; WEBP; resolution is preserved; combined order and page sizes; encrypted PDFs refused when combining; page ceiling; HEIC, foreign bytes, truncated JPEGs, corrupt PDFs and pixel bombs refused; header-injection-safe Content-Disposition; footer encoding; the stream reproduces the bytes exactly.
* `src/app/api/v1/patients/[id]/documents/export/route.test.ts` (30 tests):
  * Security: 401 for unauthenticated callers and 404 for the wrong role; reads use RLS and are scoped by patient. Another patient's document, a mixed selection, an unknown id and a leaky query result all give an identical 404 without Storage being touched, and an `access_denied` row is written. Also tested: the patient isn't visible, cross-site, Origin mismatch and non-JSON requests, invalid bodies, the kill switch, and the per-user rate limit.
  * Functional: headers and audit for the PDF pass-through; image conversion; de-duplicated, ordered combination. The test also proves no Storage writes and no table writes happen.
  * Failures: HEIC, a corrupt object, oversize selections, a deleted object and a Storage outage each return the right status code and **no** download audit row.
  * A mutation check confirmed the tests catch it: removing the patient scoping fails 5 tests.
* Regression: the full suite has 398 tests; the RC baseline has 346, and all of them still pass. `tsc`, scripts typecheck, lint and `next build` are clean, and the build traces sharp's native binaries into the route.

## 4. Release integration strategy (proposed — nothing merged)

1. Open a PR from this branch to the default branch, `claude/patient-onboarding-pwa-PFlAh`. Note that PR #136 (rc-2026-12-09) is **already merged** there as `0139708`. The production head is `e2415f6` plus 3 commits (a migration file edit, a history-repair doc and a test fix), and none of them touch the files in this change. The branch therefore merges cleanly, and it needs no migration step.
2. Make it its own release increment (rc-2026-12-10, say) rather than folding it into the frozen RC, so the G1 evidence for `e2415f6` stays valid.
3. Staging or preview checklist before go-live:
   * a 10 MB PDF and a combined export of about 30 MB both download (this confirms the streaming exemption on the deployed plan);
   * an iPhone JPEG, a WEBP from the back-fill, and a HEIC (expect a clear refusal);
   * the `document_download` and `access_denied` rows appear in /admin/audit and `db:verify-chain` passes;
   * cold-start time for sharp is within `maxDuration` (60 s).
4. Rollback: set `DTM_DOCUMENT_PDF_EXPORT_DISABLED=true` (the endpoint returns 404; the UI buttons then show an error). Alternatively, revert the PR. There is no data to clean up.

## 5. Open items / decisions for the practice

* **HEIC:** to convert HEIC, add `heic-decode`/libheif-wasm, which is free but **LGPL-3.0** and needs a licence review, or make client-side conversion to JPEG always run. Until then, HEIC files are opened with View.
* **Footer:** image pages carry the file number and document name. Copied PDF pages are left unstamped on purpose, because they are originals. Confirm this is acceptable for scheme submissions.
* **Archived patients:** an archived patient's documents can still be exported, which matches the current behaviour of View. Restrict this if policy requires it.
