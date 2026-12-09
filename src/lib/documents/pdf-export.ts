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
//     landscape to match the image) at full stored resolution. An RGB or
//     greyscale JPEG keeps its compressed image data byte-for-byte (metadata
//     such as EXIF/GPS is stripped losslessly, and a rotated phone photo is
//     turned on the page rather than re-encoded), so the most common scan
//     format suffers no generation loss.
//   · Several documents can be combined into one PDF: existing PDF pages are
//     copied as-is, images become pages. The caller guarantees every document
//     belongs to the same patient; this module never looks anything up.
//   · Failure is explicit: corrupt, encrypted, oversized and unsupported inputs
//     raise a PdfExportError naming the offending document, never a partial PDF.
import "server-only";
import sharp, { type Metadata } from "sharp";
import { PDFDocument, PDFImage, PDFName, StandardFonts, degrees, drawImage, rgb, type PDFPage, type PDFRef } from "pdf-lib";
import { sniffDocumentMime } from "@/lib/documents/validate";
import { stripJpegMetadata } from "@/lib/documents/jpeg-metadata";

export const PDF_EXPORT_MAX_DOCUMENTS = 20;
// One stored object: the production bucket limit (25 MiB). The app's upload
// limit is lower (10 MB), but older objects may be larger and must still be
// downloadable.
export const PDF_EXPORT_MAX_SOURCE_OBJECT_BYTES = 25 * 1024 * 1024;
// Sum of stored source sizes for one export. Bounds memory and run time.
export const PDF_EXPORT_MAX_SOURCE_BYTES = 50 * 1024 * 1024;
// Generated PDF ceiling. Image re-encoding can grow a file (WEBP → JPEG q92),
// so this is checked against a running estimate while building (to stop early)
// and against the real size after saving. Not applied to an original PDF
// returned as-is, which is bounded by the per-object limit instead.
export const PDF_EXPORT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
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
  | "output_too_large"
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

// width/height are the image's UPRIGHT (displayed) dimensions. `rotate` is how
// far the stored pixels must be turned clockwise to be upright; it is non-zero
// only for JPEGs kept byte-identical, which are turned on the page instead of
// being re-encoded.
export type QuarterTurn = 0 | 90 | 180 | 270;
export type PreparedImage = { format: "jpg" | "png"; data: Uint8Array; width: number; height: number; rotate: QuarterTurn };

// EXIF orientations that are pure rotations (no mirroring) → clockwise turn.
const EXIF_ROTATION: Partial<Record<number, QuarterTurn>> = { 1: 0, 3: 180, 6: 90, 8: 270 };

// Where to draw stored (unrotated) pixels so that, after a clockwise turn of
// `rotate`, they exactly fill the upright box. pdf-lib rotates the image
// anticlockwise about its (x, y) anchor, so a clockwise turn is a negative angle.
export function placeRotated(box: { x: number; y: number; width: number; height: number }, rotate: QuarterTurn) {
  switch (rotate) {
    case 0: return { x: box.x, y: box.y, width: box.width, height: box.height, rotate: degrees(0) };
    case 90: return { x: box.x, y: box.y + box.height, width: box.height, height: box.width, rotate: degrees(-90) };
    case 180: return { x: box.x + box.width, y: box.y + box.height, width: box.width, height: box.height, rotate: degrees(-180) };
    case 270: return { x: box.x + box.width, y: box.y, width: box.height, height: box.width, rotate: degrees(-270) };
  }
}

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

// sequentialRead lets libvips stream rows instead of holding the whole image.
const SHARP_INPUT = { limitInputPixels: PDF_EXPORT_MAX_IMAGE_PIXELS, failOn: "error" as const, sequentialRead: true };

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
  const turn = EXIF_ROTATION[orientation];
  const passThroughJpeg =
    meta.format === "jpeg" &&
    turn !== undefined &&
    (meta.space === "srgb" || meta.space === "b-w") &&
    (meta.channels === 3 || meta.channels === 1);

  try {
    if (passThroughJpeg) {
      // Remove EXIF/GPS/XMP/IPTC/comments/thumbnails/MPF without touching the
      // compressed image data (lossless). An unusual marker layout the
      // stripper won't vouch for falls through to the re-encode below, which
      // also drops all metadata.
      let stripped: Uint8Array | null = null;
      try { stripped = stripJpegMetadata(bytes).bytes; } catch { stripped = null; }
      if (stripped) {
        // Fully decode once so truncated/corrupt scan data is rejected rather
        // than embedded as a half-grey page.
        await sharp(stripped, SHARP_INPUT).resize(32).png().toBuffer();
        const sideways = turn === 90 || turn === 270;
        return {
          format: "jpg",
          data: stripped,
          width: sideways ? meta.height : meta.width,
          height: sideways ? meta.width : meta.height,
          rotate: turn ?? 0,
        };
      }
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
      ? await pipeline.png({ compressionLevel: 6, palette: false, progressive: false }).toBuffer({ resolveWithObject: true })
      // optimizeCoding (optimised Huffman tables) makes libjpeg buffer the whole
      // image's coefficients: ~650 MB peak for 50 MP instead of ~90 MB. Turning
      // it off changes only the entropy coding (≈30 % larger), not the pixels.
      : await pipeline.jpeg({ quality: 92, chromaSubsampling: "4:4:4", optimizeCoding: false }).toBuffer({ resolveWithObject: true });
    return { format: meta.format === "png" ? "png" : "jpg", data: new Uint8Array(data), width: info.width, height: info.height, rotate: 0 };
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

// ── PNG embedding without a JavaScript decode ───────────────────────────────
// pdf-lib's embedPng inflates and re-deflates the whole image in JavaScript
// (≈870 MB and 8 s for a 50 MP scan). PDF's FlateDecode with PNG predictors
// (Predictor 15) reads PNG's own compressed scanlines, so an 8-bit RGB,
// non-interlaced PNG's IDAT data can be embedded as-is: lossless, near-zero
// memory. Anything else falls back to pdf-lib.

export type PngIdat = { width: number; height: number; idat: Uint8Array };

export function pngIdatForPdf(png: Uint8Array): PngIdat | null {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (png.length < 33 || sig.some((b, i) => png[i] !== b)) return null;
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let offset = 8;
  let header: { width: number; height: number } | null = null;
  const chunks: Uint8Array[] = [];
  while (offset + 12 <= png.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(png[offset + 4]!, png[offset + 5]!, png[offset + 6]!, png[offset + 7]!);
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (offset + 12 + length > png.length) return null;
    if (type === "IHDR") {
      const bitDepth = data[8], colourType = data[9], interlace = data[12];
      if (bitDepth !== 8 || colourType !== 2 || interlace !== 0) return null; // 8-bit RGB, not interlaced
      header = { width: view.getUint32(offset + 8), height: view.getUint32(offset + 12) };
    } else if (type === "IDAT") {
      chunks.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  if (!header || chunks.length === 0) return null;
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const idat = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { idat.set(c, o); o += c.length; }
  return { ...header, idat };
}

// An image ready to draw: pdf-lib's own (JPEG, fallback PNG) or a raw
// FlateDecode/Predictor-15 XObject registered directly in the document.
type EmbeddedImage = PDFImage | { ref: PDFRef };

function embedPng(doc: PDFDocument, png: Uint8Array): Promise<EmbeddedImage> | EmbeddedImage {
  const parsed = pngIdatForPdf(png);
  if (!parsed) return doc.embedPng(png);
  const stream = doc.context.stream(parsed.idat, {
    Type: "XObject",
    Subtype: "Image",
    Width: parsed.width,
    Height: parsed.height,
    BitsPerComponent: 8,
    ColorSpace: "DeviceRGB",
    Filter: "FlateDecode",
    DecodeParms: { Predictor: 15, Colors: 3, BitsPerComponent: 8, Columns: parsed.width },
  });
  return { ref: doc.context.register(stream) };
}

// Same operators page.drawImage emits, usable for either kind of image.
function drawEmbedded(page: PDFPage, image: EmbeddedImage, placement: ReturnType<typeof placeRotated>) {
  if (image instanceof PDFImage) { page.drawImage(image, placement); return; }
  const name = "DtmScan";
  page.node.setXObject(PDFName.of(name), image.ref);
  page.pushOperators(...drawImage(name, { ...placement, xSkew: degrees(0), ySkew: degrees(0) }));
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
export async function buildDocumentPdf(
  sources: ExportSource[],
  footer: ExportFooter,
  limits: { maxOutputBytes?: number } = {},
): Promise<ExportResult> {
  const maxOutputBytes = limits.maxOutputBytes ?? PDF_EXPORT_MAX_OUTPUT_BYTES;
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
  // Running estimate of the output size: embedded streams dominate it.
  let estimate = 0;
  const grow = (n: number, documentId: string) => {
    estimate += n;
    if (estimate > maxOutputBytes) throw new PdfExportError("output_too_large", documentId);
  };

  for (const s of typed) {
    if (s.mime === "application/pdf") {
      grow(s.bytes.length, s.id);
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
    grow(img.data.length, s.id);
    if (out.getPageCount() + 1 > PDF_EXPORT_MAX_PAGES) throw new PdfExportError("too_many_pages", s.id);
    try {
      const embedded = img.format === "png" ? await embedPng(out, img.data) : await out.embedJpg(img.data);
      const box = layoutImagePage(img.width, img.height);
      const page = out.addPage([box.pageWidth, box.pageHeight]);
      drawEmbedded(page, embedded, placeRotated(box, img.rotate));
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
  if (bytes.length > maxOutputBytes) throw new PdfExportError("output_too_large");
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
// `onDone` runs once when the stream finishes or the client goes away.
export function pdfStream(bytes: Uint8Array, chunkSize = 256 * 1024, onDone?: () => void): ReadableStream<Uint8Array> {
  let offset = 0;
  let done = false;
  const finish = () => { if (!done) { done = true; onDone?.(); } };
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) { controller.close(); finish(); return; }
      const end = Math.min(offset + chunkSize, bytes.length);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
    cancel() { finish(); },
  });
}

export const PDF_EXPORT_ERROR_MESSAGES: Record<PdfExportErrorCode, string> = {
  unsupported_format: "This file type can't be exported as a PDF.",
  heic_not_supported: "HEIC photos can't be converted to PDF yet. Use View to open the original, or re-upload it as JPG or PDF.",
  malformed_document: "This file appears to be damaged and couldn't be converted.",
  encrypted_pdf: "This PDF is password-protected, so it can't be combined with other documents. Download it on its own instead.",
  image_too_large: "This image is too large to convert safely.",
  too_many_pages: `The combined PDF would exceed ${PDF_EXPORT_MAX_PAGES} pages. Select fewer documents.`,
  output_too_large: "The PDF would be too large to download. Select fewer documents.",
  conversion_failed: "This file couldn't be converted to PDF.",
};
