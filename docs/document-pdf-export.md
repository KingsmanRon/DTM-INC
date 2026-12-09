# Patient document "Download PDF" — investigation, plan and release notes

Requested by: reception (medical-aid submissions need scanned clinical reports and
supporting documents as PDF). Branch base: frozen RC `e2415f6`.

## 1. Investigation findings

| Area | What exists today (at `e2415f6`) | Consequence |
|---|---|---|
| Document viewer | `documents-tab.tsx` → `GET /api/v1/patients/:id/documents/:docId` returns a 5-minute signed Storage URL; the browser opens it in a new tab. Actions: Rename, View, Remove. No download or PDF action. | Confirms the report. "View" of an image gives a bare JPG/WEBP, not a PDF. |
| Storage | Private bucket `patient-documents` (**25 MiB** limit in production; PDF, JPEG, PNG, HEIC, WEBP). Key `patientId/uuid/name`. Rows in `patient_documents`; `storage_key` is the live object; `storage_object_deleted_at` marks objects removed by clean-up. | The export can read through the service client once the row has been authorised. Nothing new needs storing. |
| Image optimisation | Client side (`optimise.ts`): resized to a maximum of 2200 px, JPEG q0.85, **keeps the original if it saves less than 10 %**. Server back-fill (`scripts/compress_patient_documents.ts`) re-encodes images as WEBP. | Stored images are JPEG, PNG, WEBP or **HEIC** (iPhone HEIC often fails the 10 % rule and is stored as-is). |
| Content validation | `validate.ts` checks the type from the file's own bytes (`file-type`) when the upload is finalised. | Reused: the export checks every source's type from its bytes, not from the stored `mime_type`. |
| Permissions | `requireRole(["doctor","staff"])` in the API; RLS `patient_documents_clinical_read` and `patients_clinical_read` = doctor or staff (single practice, so there are no per-clinician patient lists). Unauthorised roles get a 404 plus an `access_denied` audit row. | "Patient-level authorisation" = the caller's role, the patient visible under the caller's RLS, and **every** document belonging to that patient and not archived. |
| Signed URLs | Used for View (5 min) and uploads. The response headers on a signed URL are set by Supabase (object `cacheControl`), not by us. | Not reused for download: it can't send `no-store`, and the token sits in the URL. The export streams through our route instead. |
| Audit | Hash-chained `write_audit_entry_atomic` with an outbox fallback. The enum **already contains `document_download`** (in `0001_init_schema`, in the app's `AuditAction` type and in the admin audit viewer, and confirmed in the production inspection `after-deploy.tsv` → `audit_action`). It has never been emitted. | Audit needs no migration. |
| Existing PDF generation | `@react-pdf/renderer`: handwritten clinical notes (`clinical-notes/pdf`, doctor-only, feature-flagged) and onboarding PDF. | Reused: the route shape (role check, then build, sha256, `writeAudit`, then `no-store` attachment response). Not reused: the renderer — react-pdf can't import pages from existing PDFs, so it can't combine documents. |
| Image decoding | `sharp` 0.35.6 already installed (it was listed as a devDependency and is also Next's optional dependency). It decodes JPEG, PNG and WEBP. **It can't decode HEIC/HEVC** (tested: "HEVC … decoder plugin libde265 not built in"). | HEIC → PDF isn't possible without a new codec dependency (see open items). |
| Hosting limit | Vercel limits a buffered function response to 4.5 MB; **streamed** responses are exempt. Source files can be up to 25 MiB. | The export is streamed. |
| CSRF | There is no global Origin check. API routes rely on cookies plus JSON bodies. | The export also checks Fetch-Metadata, Origin and Content-Type. |

## 2. Implementation

`POST /api/v1/patients/:id/documents/export` with body `{ documentIds: uuid[] }`, 1–20 documents. The checks run in this order; each one fails the whole request and nothing partial is ever returned.

1. `requireRole(["doctor","staff"])`. Kill switch `DTM_DOCUMENT_PDF_EXPORT_DISABLED=true` → 404.
2. Cross-site (`Sec-Fetch-Site`, `Origin` ≠ host) or non-JSON → 403. Body validated with zod, ids de-duplicated.
3. **Request limit, fail closed:** 10 exports per 5 minutes per user (`consume_rate_limit`, bucket keyed by the user id through the existing HMAC `bucketKey`, not the practice's shared IP). If the RPC errors, the export is refused (429).
4. Patient and documents read **under the caller's RLS client** with `id IN (...) AND patient_id = :id AND archived_at IS NULL`, and re-checked in code. Any id that doesn't resolve → identical 404 plus an `access_denied` audit row; Storage is not touched.
5. Objects removed by clean-up → 410. Any object over **25 MiB** (the bucket limit) or a selection over **50 MiB** → 413, from the rows before downloading and again from the real bytes.
6. **Concurrency gate:** at most 2 exports build at once per server instance (503 `export_busy`, `Retry-After: 5`). A slot is released when the stream ends, is cancelled, or on any failure, and is reclaimed after 120 s whatever happens.
7. **Document budget, fail closed:** 100 documents per user per hour, charged one document at a time through the same atomic `consume_rate_limit` counter (separate bucket). Charging stops at the first refusal → 429. Unauthorised, oversize and deleted selections are rejected before this step and cost nothing.
8. `buildDocumentPdf` (`src/lib/documents/pdf-export.ts`):
   * **A single stored PDF is returned byte-for-byte** (not parsed, not re-saved).
   * Images go on an A4 page whose orientation follows the image, at full stored resolution, with a small grey footer (file number, document name, export date, page x of y) in a reserved margin. Copied PDF pages carry no footer.
   * **Metadata:** every converted image loses EXIF, GPS, XMP, maker notes, comments, embedded thumbnails and trailing data.
     * Upright JPEGs and JPEGs with EXIF orientation 3/6/8 (pure rotations) keep their **original compressed scan data**: `jpeg-metadata.ts` removes the metadata segments losslessly and the rotation is applied on the page, so there is no re-encode and no generation loss.
     * Mirrored orientations (2/4/5/7), CMYK, WEBP and anything the stripper refuses are decoded and re-encoded (JPEG q92 4:4:4), which drops all metadata.
     * PNG stays lossless: 8-bit RGB scans are embedded as their compressed IDAT data (Flate, PNG predictor 15); other PNG types fall back to pdf-lib's embedder.
   * Combining copies PDF pages unchanged and adds image pages, in the order selected.
   * **Output bound: 64 MiB.** A running estimate stops the build as soon as it would exceed the limit (413, naming the document), and the saved size is checked again.
   * Refusals with a code and the file name: HEIC (deferred), unsupported bytes, truncated or corrupt images, corrupt or empty PDFs, encrypted PDFs when combining, images over 50 MP, more than 500 pages.
9. **Durable audit before release:** `writeAuditDurable` records `document_download` with `{kind:"pdf_export", mode, document_ids, count, pages, bytes, sha256}` and returns true only if the event reached the hash chain or, failing that, the `audit_log_outbox` row was inserted. Otherwise → 503 `audit_unavailable` and no PDF. `writeAudit` and every other audit caller are unchanged.
10. Streamed response: `Cache-Control: private, no-store, no-cache, max-age=0, must-revalidate`, `Pragma: no-cache`, `Expires: 0`, `nosniff`, `Referrer-Policy: no-referrer`, RFC 6266/5987 `Content-Disposition: attachment`, `X-Content-SHA256`.

UI (Documents tab): **Download PDF** per row, row checkboxes and **Download N as one PDF**. HEIC rows are disabled and point to View.

Dependencies: `pdf-lib@1.17.1` (MIT, pure JS, pinned); `sharp` moved from devDependencies to dependencies at the same version. No paid service, no external API, nothing stored: no upload, no new row except the audit event, no cache.

**Database schema changes: none.** `document_download`, `consume_rate_limit` and `storage_object_deleted_at` already exist in production (confirmed by the independent inspection).

### Limits at a glance

| Control | Value | On failure |
|---|---|---|
| Requests | 10 per 5 min per user | 429, fail closed |
| Documents | 100 per hour per user, shared across concurrent requests | 429, fail closed |
| Documents per export | 20 | 400 |
| Object size | 25 MiB | 413 |
| Selection size | 50 MiB | 413 |
| Output size | 64 MiB | 413 |
| Image size | 50 MP | 413 |
| Pages | 500 | 413 |
| Concurrent builds | 2 per instance | 503, `Retry-After: 5` |
| Audit | chain or outbox must persist | 503, no PDF |

**Budget semantics.** `consume_rate_limit` uses fixed windows aligned to the clock, so the guarantee is "at most 100 documents per user per clock hour". Concurrent requests can't exceed it because every document released corresponds to a distinct atomic increment ≤ 100. Two consequences: a user can extract up to 200 documents in a sliding 60-minute span that straddles an hour boundary, and units charged by a request that is then refused are forfeited until the window resets (at most 19). A true sliding window would need a schema change, which the review asked to avoid.

## 3. Memory and size qualification

`node --import tsx scripts/qualify-pdf-export-memory.ts` generates synthetic files at the limits and runs each scenario in its own process (peak resident memory from `/proc/self/status` VmHWM; process baseline ≈ 95 MB; Node 22).

| Scenario | Source | Output | Peak RSS | Time |
|---|---|---|---|---|
| S1 single 24 MiB PDF (pass-through) | 23.7 MiB | 23.7 MiB | 178 MB | 0.1 s |
| S2 two 24 MiB PDFs combined, 102 pages | 47.3 MiB | 47.3 MiB | 316 MB | 0.5 s |
| S3 19 × 12 MP phone JPEGs, EXIF 6 | 48.8 MiB | 48.9 MiB | 287 MB | 1.3 s |
| S4 two 50 MP PNG scans | 12.3 MiB | 10.6 MiB | 201 MB | 1.1 s |
| S4b two 50 MP mirrored JPEGs (re-encoded) | 23.9 MiB | 41 MiB | 312 MB | 1.5 s |
| S5 production-typical: 16 JPEGs + 4 PDFs | 25.1 MiB | 25.1 MiB | 208 MB | 0.5 s |
| S5b 20 × WEBP at q100 | — | — | 405 MB | 3.6 s |
| S6 S2 + S3 concurrently | — | — | 442 MB | 1.6 s |
| S6b S4 + S4b concurrently | — | — | 355 MB | 1.7 s |

The worst case, two concurrent exports at the limits (which is all the per-instance gate allows), peaks at about 450 MB, well under Vercel's 2 GB function memory. Three changes made during qualification keep it there: lossless on-page rotation (19 rotated 12 MP JPEGs previously re-encoded at ≈ 1.7× and hit the output cap), direct PNG IDAT embedding (a 50 MP PNG went from 871 MB / 8.7 s to 201 MB / 1.1 s), and sharp `optimizeCoding:false` with `sequentialRead` (a 50 MP re-encode went from ≈ 650 MB to 86 MB).

## 4. Tests and audits (all synthetic data)

* `pdf-export.test.ts` (37): original-PDF hash unchanged; original JPEG scan bytes embedded; rotation geometry for every quarter turn; EXIF 1/3/6/8 rotated on the page without re-encode, mirrored EXIF re-encoded; PNG pixel-identical through the IDAT path, with palette, interlaced, 16-bit and grey+alpha PNGs falling back; WEBP; combined order; output bound (early estimate, after save, original PDF exempt); encrypted, empty, corrupt, HEIC, foreign and pixel-bomb inputs refused; header-safe filenames; stream integrity.
* `jpeg-metadata.test.ts`: EXIF, GPS, XMP, COM, MPF and trailing data removed with byte-identical scan data and identical pixels (baseline and progressive); ICC and Adobe segments kept; JFIF thumbnail dropped; malformed JPEGs refused; no GPS, maker or software strings anywhere in single or combined exports of JPEG, PNG or WEBP.
* `export-limits.test.ts` (7): fail closed on RPC error; 10 allowed, 11th refused; per-user isolation, and the raw user id never appears in the bucket; **12 concurrent requests of 20 documents grant at most 100**; charging stops at the first refusal; slot capacity, reuse and reclaim.
* `log.durable.test.ts` (7): chain → true; outbox → true; both fail, client throws or circuit open with a failing outbox → false; `writeAudit` contract unchanged.
* `route.test.ts` (39): authentication, role, RLS scoping, cross-patient and mixed selections (identical 404, no Storage access, `access_denied` audited), cross-site, kill switch, limiter arguments and fail-closed behaviour, budget charged per distinct document and not for refused selections, audit failure → 503 with no PDF and audit written before release, 25 MiB boundary, concurrency gate and slot release on every path, headers, no Storage or table writes.
* Full suite: 449 tests in 42 files (RC baseline 346 in 37, all still passing). `tsc`, scripts typecheck and lint clean.
* Dependencies: `npm audit` and `npm audit --omit=dev` report 0 vulnerabilities. `npm audit signatures` could not reach the sigstore/TUF CDN from the build environment, so the registry ECDSA signatures were verified directly against the registry keys: `pdf-lib` 1.17.1, `@pdf-lib/standard-fonts`, `@pdf-lib/upng`, `pako` 0.2.9 and 1.0.11, `tslib` 1.14.1 and 2.8.1 and `sharp` 0.35.6 all have valid signatures and lockfile integrity matching the registry. Re-run `npm audit signatures` in CI where the CDN is reachable.

## 5. Release integration

* Draft PR from `claude/document-pdf-export-1796846577` (based on frozen RC `e2415f6`) into the production branch `claude/patient-onboarding-pwa-PFlAh`. Its own release increment, so the G1 evidence for `e2415f6` stays valid. No migration step.
* **Integrated tree** (production head `0139708` + this branch, merged without conflicts): 449 tests pass, `tsc`, scripts typecheck and `next build` clean.
* **Deployed-style run on isolated synthetic data** (local staging equivalent: `prepare-acceptance.sh` production-shaped seed, production build via `next start`, local Supabase Auth/PostgREST/Storage; staging blocker B-12 is still open, so no shared environment was used):
  * `scripts/release/qualify-pdf-export-e2e.mjs`: **20/20 PASS** (`docs/release/acceptance/evidence/pdf-export-e2e.json`). It covers: byte-identical single PDF; EXIF-6 JPEG upright with no metadata; 6-page combined export; HEIC 415; cross-patient 404 with `access_denied`; archived 404; cross-site 403; unauthenticated 401; chain down → PDF released via the outbox; chain and outbox down → 503 with no PDF; limiter RPC down → refused; 11th request in a window → 429; three concurrent pairs of 20-document exports → 4 succeed and the rest are refused (never more than 100 documents); 12 concurrent consumers against the real `consume_rate_limit` → exactly 100; outbox drained by the cron route; one `document_download` row per released PDF with matching sha256; `verify-audit-chain` OK; no new Storage objects, sources unchanged.
  * Existing acceptance harness `scripts/release/acceptance.mjs` against the same build: **58/58 PASS** (with `BOOKING_ENABLED=true`, as the harness expects).
  * Found and fixed by this run: the site-wide `Referrer-Policy: strict-origin-when-cross-origin` in `next.config.mjs` replaced the route's `no-referrer` (unit tests call the handler directly and could not see it). A route-scoped headers entry now keeps `no-referrer` and the full `no-store` value.
* Before go-live on a real staging or preview deployment (blocker B-12 still open): a 24 MiB PDF and a ≈ 48 MiB combined export download (confirms the streaming exemption on the deployed plan); an iPhone JPEG, a back-filled WEBP and a HEIC (expect a clear refusal); `document_download` and `access_denied` rows appear in /admin/audit and `db:verify-chain` passes; sharp cold start within `maxDuration`.
* Rollback: `DTM_DOCUMENT_PDF_EXPORT_DISABLED=true` (endpoint 404) or revert the PR. No data to clean up.

## 6. Decisions recorded

* HEIC deferred (0 active HEIC documents in production). Converting it would need an LGPL-3.0 decoder and a licence review.
* Footer kept on converted image pages; copied PDF pages are left as originals.
* Original PDFs preserved byte-for-byte for single downloads.
* Documents of archived patients stay exportable, consistent with View.
* No schema changes, no paid infrastructure.
