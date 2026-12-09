import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";
import {
  PDF_EXPORT_MAX_PAGES,
  PdfExportError,
  buildDocumentPdf,
  contentDisposition,
  exportFilename,
  footerSafe,
  layoutImagePage,
  pdfStream,
  prepareImage,
} from "./pdf-export";

const footer = { fileNumber: "DTM-2026-0042", exportedAt: new Date("2026-12-09T10:00:00Z") };
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

// Synthetic fixtures only — never real patient data.
async function jpeg(width: number, height: number, orientation?: number): Promise<Uint8Array> {
  let img = sharp({ create: { width, height, channels: 3, background: { r: 240, g: 240, b: 240 } } })
    .composite([{ input: Buffer.from(`<svg width="${width}" height="${height}"><rect x="0" y="0" width="${Math.round(width / 3)}" height="${Math.round(height / 3)}" fill="black"/></svg>`) }])
    .jpeg({ quality: 90 });
  if (orientation) img = img.withMetadata({ orientation });
  return new Uint8Array(await img.toBuffer());
}
async function png(width: number, height: number, alpha = false): Promise<Uint8Array> {
  return new Uint8Array(await sharp({ create: { width, height, channels: alpha ? 4 : 3, background: { r: 10, g: 20, b: 30, alpha: alpha ? 0.5 : 1 } } }).png().toBuffer());
}
async function webp(width: number, height: number): Promise<Uint8Array> {
  return new Uint8Array(await sharp({ create: { width, height, channels: 3, background: "#cccccc" } }).webp().toBuffer());
}
async function pdf(pages: number, size: [number, number] = [595.28, 841.89]): Promise<Uint8Array> {
  const d = await PDFDocument.create();
  for (let i = 0; i < pages; i++) d.addPage(size).drawText(`page ${i + 1}`, { x: 40, y: 40 });
  return d.save();
}
// pdf-lib cannot encrypt, so mark a real PDF as encrypted via its trailer.
async function encryptedPdf(): Promise<Uint8Array> {
  const d = await PDFDocument.create();
  d.addPage();
  const text = Buffer.from(await d.save({ useObjectStreams: false })).toString("latin1");
  return new Uint8Array(Buffer.from(text.replace("trailer\n<<", "trailer\n<<\n/Encrypt 1 0 R"), "latin1"));
}
// A minimal ISO-BMFF header with the `heic` brand — enough for content sniffing.
function heicHeader(): Uint8Array {
  const box = Buffer.alloc(24);
  box.writeUInt32BE(24, 0); box.write("ftyp", 4); box.write("heic", 8); box.writeUInt32BE(0, 12); box.write("mif1", 16); box.write("heic", 20);
  return new Uint8Array(Buffer.concat([box, Buffer.alloc(64)]));
}
const src = (id: string, bytes: Uint8Array, filename = `${id}.bin`) => ({ id, filename, bytes });
async function pageSizes(bytes: Uint8Array) {
  const d = await PDFDocument.load(bytes);
  return d.getPages().map((p) => { const { width, height } = p.getSize(); return [Math.round(width), Math.round(height)]; });
}
async function codeOf(p: Promise<unknown>) {
  try { await p; return "no_error"; } catch (e) { return e instanceof PdfExportError ? `${e.code}:${e.documentId}` : `other:${String(e)}`; }
}

describe("single stored PDF", () => {
  it("is returned byte-for-byte without conversion", async () => {
    const original = await pdf(3);
    const r = await buildDocumentPdf([src("a", original)], footer);
    expect(r.mode).toBe("original_pdf");
    expect(sha(r.bytes)).toBe(sha(original));
  });
  it("is returned unchanged even when encrypted (the original must always be obtainable)", async () => {
    const original = await encryptedPdf();
    const r = await buildDocumentPdf([src("a", original)], footer);
    expect(sha(r.bytes)).toBe(sha(original));
  });
});

describe("image conversion", () => {
  it("embeds an upright JPEG's original bytes on an A4 portrait page (no re-encode)", async () => {
    const original = await jpeg(1200, 1700);
    const r = await buildDocumentPdf([src("a", original, "scan.jpg")], footer);
    expect(r.mode).toBe("converted");
    expect(r.pages).toBe(1);
    expect(await pageSizes(r.bytes)).toEqual([[595, 842]]);
    expect(Buffer.from(r.bytes).indexOf(Buffer.from(original))).toBeGreaterThan(0);
  });
  it("uses a landscape page for a landscape image", async () => {
    const r = await buildDocumentPdf([src("a", await jpeg(1700, 1200))], footer);
    expect(await pageSizes(r.bytes)).toEqual([[842, 595]]);
  });
  it("applies EXIF orientation so a rotated phone photo comes out upright", async () => {
    // Stored 1600x900 (landscape) but EXIF 6 = rotate 90°: displays portrait.
    const original = await jpeg(1600, 900, 6);
    const prepared = await prepareImage(original, "image/jpeg");
    expect([prepared.width, prepared.height]).toEqual([900, 1600]);
    const r = await buildDocumentPdf([src("a", original)], footer);
    expect(await pageSizes(r.bytes)).toEqual([[595, 842]]);
  });
  it("keeps PNG lossless and flattens transparency onto white", async () => {
    const prepared = await prepareImage(await png(400, 300, true), "image/png");
    expect(prepared.format).toBe("png");
    const { channels } = await sharp(Buffer.from(prepared.data)).metadata();
    expect(channels).toBe(3);
  });
  it("converts WEBP (the compression pipeline's output format)", async () => {
    const r = await buildDocumentPdf([src("a", await webp(800, 1000))], footer);
    expect(r.pages).toBe(1);
  });
  it("never upscales resolution: the embedded image keeps its stored pixel size", async () => {
    const prepared = await prepareImage(await png(2200, 1600), "image/png");
    expect([prepared.width, prepared.height]).toEqual([2200, 1600]);
  });
});

describe("combining documents", () => {
  it("combines PDFs and images into one PDF in the selected order, copying PDF pages as-is", async () => {
    const r = await buildDocumentPdf([
      src("img1", await jpeg(1700, 1200)),
      src("pdf1", await pdf(2, [612, 792])),
      src("img2", await png(600, 900)),
    ], footer);
    expect(r.mode).toBe("combined");
    expect(r.pages).toBe(4);
    expect(await pageSizes(r.bytes)).toEqual([[842, 595], [612, 792], [612, 792], [595, 842]]);
  });
  it("refuses to combine an encrypted PDF and names it", async () => {
    expect(await codeOf(buildDocumentPdf([src("ok", await pdf(1)), src("enc", await encryptedPdf())], footer))).toBe("encrypted_pdf:enc");
  });
  it("enforces the page ceiling", async () => {
    const big = await pdf(PDF_EXPORT_MAX_PAGES);
    expect(await codeOf(buildDocumentPdf([src("big", big), src("img", await png(10, 10))], footer))).toBe("too_many_pages:img");
  });
});

describe("unsafe and unsupported inputs fail closed", () => {
  it("rejects HEIC with a specific code instead of producing a blank page", async () => {
    expect(await codeOf(buildDocumentPdf([src("h", heicHeader())], footer))).toBe("heic_not_supported:h");
  });
  it("rejects bytes that are not a supported document", async () => {
    expect(await codeOf(buildDocumentPdf([src("x", new TextEncoder().encode("<html><script>alert(1)</script></html>"))], footer))).toBe("unsupported_format:x");
  });
  it("rejects a truncated JPEG rather than embedding a half-decoded page", async () => {
    const whole = await jpeg(1200, 1600);
    const truncated = whole.slice(0, Math.floor(whole.length * 0.6));
    expect(await codeOf(buildDocumentPdf([src("t", truncated)], footer))).toBe("malformed_document:t");
  });
  it("rejects a corrupt PDF when combining", async () => {
    const corrupt = new TextEncoder().encode("%PDF-1.7\nnot really a pdf\n%%EOF");
    expect(await codeOf(buildDocumentPdf([src("c", corrupt), src("i", await png(10, 10))], footer))).toBe("malformed_document:c");
  });
  it("rejects decompression bombs above the pixel limit", async () => {
    const huge = new Uint8Array(await sharp({ create: { width: 8000, height: 7000, channels: 3, background: "#fff" } }).png({ compressionLevel: 9 }).toBuffer());
    expect(await codeOf(prepareImage(huge, "image/png", "big"))).toBe("image_too_large:big");
  }, 30_000);
  it("rejects an image MIME it does not handle", async () => {
    expect(await codeOf(prepareImage(new Uint8Array([1, 2, 3]), "image/gif"))).toBe("unsupported_format:null");
  });
});

describe("helpers", () => {
  it("lays an image out inside the margins with its aspect ratio preserved", () => {
    const box = layoutImagePage(1000, 2000);
    expect(box.x).toBeGreaterThanOrEqual(28);
    expect(box.x + box.width).toBeLessThanOrEqual(box.pageWidth - 28 + 0.001);
    expect(box.y).toBeGreaterThanOrEqual(28 + 16);
    expect(box.width / box.height).toBeCloseTo(0.5, 5);
  });
  it("builds safe Content-Disposition headers (no header splitting, UTF-8 preserved)", () => {
    const h = contentDisposition('Bad"\r\nSet-Cookie: x=1\\..\\/Résumé.pdf');
    expect(h).not.toMatch(/[\r\n]/);
    expect(h.startsWith('attachment; filename="')).toBe(true);
    expect(h.match(/"/g)).toHaveLength(2);
    expect(h).toContain("filename*=UTF-8''");
    expect(decodeURIComponent(h.split("UTF-8''")[1]!)).toContain("Résumé.pdf");
  });
  it("names single and combined downloads", () => {
    expect(exportFilename([{ filename: "Pathology result.jpg" }], "F1", footer.exportedAt)).toBe("Pathology result.pdf");
    expect(exportFilename([{ filename: "a.pdf" }, { filename: "b.png" }], "F1", footer.exportedAt)).toBe("patient-documents-F1-2026-12-09.pdf");
  });
  it("keeps footer text encodable", () => {
    expect(footerSafe("Ñame—scan.jpg")).toBe("?ame?scan.jpg");
    expect(footerSafe("x".repeat(200), 10)).toHaveLength(10);
  });
  it("streams the exact bytes in chunks", async () => {
    const bytes = new Uint8Array(1_000_003).map((_, i) => i % 251);
    const chunks: Uint8Array[] = [];
    const reader = pdfStream(bytes, 65_536).getReader();
    for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); }
    expect(chunks.length).toBeGreaterThan(1);
    expect(sha(Buffer.concat(chunks))).toBe(sha(bytes));
  });
});
