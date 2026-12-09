// On-demand PDF export of stored patient documents (scanned reports, referral
// letters, pathology results) for medical-aid submissions.
//
// Rules this module enforces:
//   · Nothing is written anywhere. Source bytes come in, PDF bytes go out; the
//     caller streams them to the browser. No Storage object, no row, no cache.
//   · A single stored PDF is returned BYTE-FOR-BYTE unchanged (no re-encode,
//     no re-save, no stamping) — it is already a PDF.
//   · Images are decoded locally with sharp (no external service), auto-rotated
//     from EXIF, flattened onto white, and placed on an A4 page (portrait or
//     landscape to match the image) at full stored resolution. A JPEG that is
//     already upright and RGB/greyscale is embedded with its ORIGINAL bytes, so
//     there is no generation loss on the most common scan format.
//   · Several documents can be combined into one PDF: existing PDF pages are
//     copied as-is, images become pages. The caller guarantees every document
//     belongs to the same patient; this module never looks anything up.
//   · Failure is explicit: corrupt, encrypted, oversized and unsupported inputs
//     raise a PdfExportError naming the offending document, never a partial PDF.
import "server-only";
import sharp, { type Metadata } from "sharp";
import { PDFDocument, StandardFonts, rgb, type PDFPage } from "pdf-lib";
import { sniffDocumentMime } from "@/lib/documents/validate";

export const PDF_EXPORT_MAX_DOCUMENTS = 20;
// Sum of stored source sizes. Each source is ≤ 10 MB (bucket limit), so this
// bounds memory and the function's run time for a combined export.
export const PDF_EXPORT_MAX_SOURCE_BYTES = 50 * 1024 * 1024;
// Decompression-bomb guard: a 10 MB file can claim a huge pixel area.
// 50 MP comfortably covers any phone camera or flatbed scan at 300 dpi A3.
export const PDF_EXPORT_MAX_IMAGE_PIXELS = 50_000_000;
export const PDF_EXPORT_MAX_PAGES = 500;

// A4 in PDF points (1 pt = 1/72 in).
const A4_SHORT = 595.28;
const A4_LONG = 841.89;
const MARGIN = 28; // ≈ 10 mm
const FOOTER_BAND = 16; // reserved strip under the image; the image never overlaps it
const FOOTER_SIZE = 7;

export type PdfExportErrorCode =
  | "unsupported_format"
  | "heic_not_supported"
  | "malformed_document"
  | "encrypted_pdf"
  | "image_too_large"
  | "too_many_pages"
  | "conversion_failed";

export class PdfExportError extends Error {
  constructor(
    public readonly code: PdfExportErrorCode,
    public readonly documentId: string | null = null,
  ) {
    super(code);
  }
}

export type ExportSource = {
  id: string;
  filename: string;
  bytes: Uint8Array;
};

export type ExportFooter = {
  fileNumber: string;
  exportedAt: Date;
};

export type ExportResult = {
  bytes: Uint8Array;
  mode: "original_pdf" | "converted" | "combined";
  pages: number | null; // null when an original PDF is passed through unparsed
};

type PreparedImage = { format: "jpg" | "png"; data: Uint8Array; width: number; height: number };

// pdf-lib's standard fonts only encode WinAnsi; anything else would throw at
// draw time. Footer text is informational, so non-ASCII collapses to "?".
export function footerSafe(text: string, max = 90): string {
  const ascii = text.replace(/[^\x20-\x7e]/g, "?").replace(/\s+/g, " ").trim();
  return ascii.length > max ? `${ascii.slice(0, max - 1)}~` : ascii;
}

// Choose page orientation from the image's (already EXIF-corrected) aspect and
// fit it inside the printable area, centred, preserving aspect ratio.
export function layoutImagePage(width: number, height: number) {
  const landscape = width > height;
  const pageWidth = landscape ? A4_LONG : A4_SHORT;
  const pageHeight = landscape ? A4_SHORT : A4_LONG;
  const boxWidth = pageWidth - MARGIN * 2;
  const boxHeight = pageHeight - MARGIN * 2 - FOOTER_BAND;
  const scale = Math.min(boxWidth / width, boxHeight / height);
  const drawWidth = width * scale;
  const drawHeight = height * scale;
  return {
    pageWidth,
    pageHeight,
    x: (pageWidth - drawWidth) / 2,
    // Centre within the box that sits above the footer band.
    y: MARGIN + FOOTER_BAND + (boxHeight - drawHeight) / 2,
    width: drawWidth,
    height: drawHeight,
  };
}

const SHARP_INPUT = { limitInputPixels: PDF_EXPORT_MAX_IMAGE_PIXELS, failOn: "error" as const };

// Decode, validate and orient one image for embedding. Exported for tests.
export async function prepareImage(bytes: Uint8Array, mime: string, documentId: string | null = null): Promise<PreparedImage> {
  if (mime === "image/heic") throw new PdfExportError("heic_not_supported", documentId);
  if (!["image/jpeg", "image/png", "image/webp"].includes(mime)) throw new PdfExportError("unsupported_format", documentId);

  let meta: Metadata;
  try {
    meta = await sharp(bytes, SHARP_INPUT).metadata();
  } catch (err) {
    throw classifySharpError(err, documentId);
  }
  if (!meta.width || !meta.height) throw new PdfExportError("malformed_document", documentId);
  if (meta.width * meta.height > PDF_EXPORT_MAX_IMAGE_PIXELS) throw new PdfExportError("image_too_large", documentId);

  const orientation = meta.orientation ?? 1;
  const passThroughJpeg =
    meta.format === "jpeg" &&
    orientation === 1 &&
    (meta.space === "srgb" || meta.space === "b-w") &&
    (meta.channels === 3 || meta.channels === 1);

  try {
    if (passThroughJpeg) {
      // Fully decode once so truncated/corrupt scan data is rejected rather
      // than embedded as a half-grey page; then embed the untouched original.
      await sharp(bytes, SHARP_INPUT).resize(32).png().toBuffer();
      return { format: "jpg", data: bytes, width: meta.width, height: meta.height };
    }

    // Re-encode: apply EXIF orientation, drop transparency onto white paper,
    // normalise to 8-bit sRGB, strip metadata (sharp's default — removes GPS).
    let pipeline = sharp(bytes, SHARP_INPUT).rotate();
    if (meta.hasAlpha) pipeline = pipeline.flatten({ background: "#ffffff" });
    pipeline = pipeline.toColourspace("srgb");
    // PNG sources are usually screenshots or text-heavy scans: keep them lossless.
    // JPEG/WEBP are already lossy photos: high-quality JPEG with no chroma
    // subsampling keeps fine handwriting and stamps legible.
    const { data, info } = meta.format === "png"
      ? await pipeline.png({ compressionLevel: 6 }).toBuffer({ resolveWithObject: true })
      : await pipeline.jpeg({ quality: 92, chromaSubsampling: "4:4:4" }).toBuffer({ resolveWithObject: true });
    return { format: meta.format === "png" ? "png" : "jpg", data: new Uint8Array(data), width: info.width, height: info.height };
  } catch (err) {
    throw classifySharpError(err, documentId);
  }
}

function classifySharpError(err: unknown, documentId: string | null): PdfExportError {
  const message = err instanceof Error ? err.message : String(err);
  if (/pixel limit/i.test(message)) return new PdfExportError("image_too_large", documentId);
  if (/unsupported image format|compression format has not been built in/i.test(message)) {
    return new PdfExportError("unsupported_format", documentId);
  }
  return new PdfExportError("malformed_document", documentId);
}

async function loadSourcePdf(bytes: Uint8Array, documentId: string): Promise<PDFDocument> {
  try {
    // No ignoreEncryption: copying pages out of an encrypted PDF produces
    // unreadable output, so refuse it explicitly instead.
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    // A "PDF" with no pages is not a usable clinical document.
    if (doc.getPageCount() === 0) throw new PdfExportError("malformed_document", documentId);
    return doc;
  } catch (err) {
    if (err instanceof PdfExportError) throw err;
    const name = err instanceof Error ? err.constructor.name + " " + err.message : "";
    if (/encrypt/i.test(name)) throw new PdfExportError("encrypted_pdf", documentId);
    throw new PdfExportError("malformed_document", documentId);
  }
}

// Build the export. `sources` must already be authorised, same-patient, and in
// the order the user selected them.
export async function buildDocumentPdf(sources: ExportSource[], footer: ExportFooter): Promise<ExportResult> {
  if (sources.length === 0) throw new PdfExportError("unsupported_format");

  // Identify every source from its bytes, never from stored metadata.
  const typed: Array<ExportSource & { mime: string }> = [];
  for (const s of sources) {
    const mime = await sniffDocumentMime(s.bytes);
    if (!mime) throw new PdfExportError("unsupported_format", s.id);
    typed.push({ ...s, mime });
  }

  const only = typed.length === 1 ? typed[0] : undefined;
  if (only && only.mime === "application/pdf") {
    // Return the stored record exactly as uploaded — the same bytes View
    // serves. Deliberately NOT parsed: pdf-lib rejects some valid-but-unusual
    // PDFs (and all encrypted ones), and the original must always be
    // obtainable. Its PDF signature was verified by the sniff above and at
    // upload (finalize).
    return { bytes: only.bytes, mode: "original_pdf", pages: null };
  }

  const out = await PDFDocument.create();
  const exportedIso = footer.exportedAt.toISOString().slice(0, 10);
  out.setTitle(only ? footerSafe(only.filename, 200) : `Patient documents ${footerSafe(footer.fileNumber, 40)}`);
  out.setCreator("DTM Inc. patient records");
  out.setProducer("DTM Inc. patient records");
  out.setCreationDate(footer.exportedAt);
  out.setModificationDate(footer.exportedAt);
  const font = await out.embedFont(StandardFonts.Helvetica);

  const imagePages: Array<{ page: PDFPage; label: string }> = [];

  for (const s of typed) {
    if (s.mime === "application/pdf") {
      const src = await loadSourcePdf(s.bytes, s.id);
      if (out.getPageCount() + src.getPageCount() > PDF_EXPORT_MAX_PAGES) throw new PdfExportError("too_many_pages", s.id);
      try {
        const copied = await out.copyPages(src, src.getPageIndices());
        for (const p of copied) out.addPage(p);
      } catch {
        throw new PdfExportError("malformed_document", s.id);
      }
      continue;
    }

    const img = await prepareImage(s.bytes, s.mime, s.id);
    if (out.getPageCount() + 1 > PDF_EXPORT_MAX_PAGES) throw new PdfExportError("too_many_pages", s.id);
    try {
      const embedded = img.format === "png" ? await out.embedPng(img.data) : await out.embedJpg(img.data);
      const box = layoutImagePage(img.width, img.height);
      const page = out.addPage([box.pageWidth, box.pageHeight]);
      page.drawImage(embedded, { x: box.x, y: box.y, width: box.width, height: box.height });
      imagePages.push({ page, label: s.filename });
    } catch (err) {
      if (err instanceof PdfExportError) throw err;
      throw new PdfExportError("conversion_failed", s.id);
    }
  }

  // Footer only on pages WE produced (images); copied PDF pages stay pristine.
  const total = out.getPageCount();
  const pages = out.getPages();
  for (const { page, label } of imagePages) {
    const n = pages.indexOf(page) + 1;
    const text = footerSafe(`File ${footer.fileNumber}  |  ${label}  |  Exported ${exportedIso}  |  Page ${n} of ${total}`, 160);
    page.drawText(text, { x: MARGIN, y: MARGIN / 2, size: FOOTER_SIZE, font, color: rgb(0.35, 0.35, 0.35) });
  }

  const bytes = await out.save({ useObjectStreams: true });
  return { bytes, mode: typed.length === 1 ? "converted" : "combined", pages: total };
}

// Download filename: the stored display name with its extension replaced by
// .pdf for a single document; a dated bundle name for a combined export.
export function exportFilename(sources: Array<{ filename: string }>, fileNumber: string, exportedAt: Date): string {
  const first = sources[0];
  if (sources.length === 1 && first) {
    const base = first.filename.replace(/\.[A-Za-z0-9]{1,8}$/, "").trim() || "document";
    return `${base}.pdf`;
  }
  const day = exportedAt.toISOString().slice(0, 10);
  return `patient-documents-${fileNumber || "export"}-${day}.pdf`;
}

// RFC 6266 / 5987 Content-Disposition: an ASCII fallback plus the exact UTF-8
// name. Quotes, backslashes, control characters and path separators are
// removed so the header can't be split or the name pointed at a directory.
export function contentDisposition(filename: string): string {
  const cleaned = filename.replace(/[\x00-\x1f\x7f"\\/]+/g, "_").slice(0, 200) || "document.pdf";
  const ascii = cleaned.replace(/[^\x20-\x7e]/g, "_");
  const encoded = encodeURIComponent(cleaned).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

// Stream the bytes back so Vercel's 4.5 MB buffered-response limit doesn't apply.
export function pdfStream(bytes: Uint8Array, chunkSize = 256 * 1024): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) { controller.close(); return; }
      const end = Math.min(offset + chunkSize, bytes.length);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
}

export const PDF_EXPORT_ERROR_MESSAGES: Record<PdfExportErrorCode, string> = {
  unsupported_format: "This file type can't be exported as a PDF.",
  heic_not_supported: "HEIC photos can't be converted to PDF yet. Use View to open the original, or re-upload it as JPG or PDF.",
  malformed_document: "This file appears to be damaged and couldn't be converted.",
  encrypted_pdf: "This PDF is password-protected, so it can't be combined with other documents. Download it on its own instead.",
  image_too_large: "This image is too large to convert safely.",
  too_many_pages: `The combined PDF would exceed ${PDF_EXPORT_MAX_PAGES} pages. Select fewer documents.`,
  conversion_failed: "This file couldn't be converted to PDF.",
};
