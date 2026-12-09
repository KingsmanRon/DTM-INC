import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { crc32 } from "node:zlib";
import { PDFDocument, PDFDict, PDFName, PDFRawStream } from "pdf-lib";
import {
  PDF_EXPORT_MAX_PAGES,
  PdfExportError,
  buildDocumentPdf,
  contentDisposition,
  exportFilename,
  footerSafe,
  layoutImagePage,
  pdfStream,
  placeRotated,
  pngIdatForPdf,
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
  it("embeds an upright JPEG without re-encoding on an A4 portrait page", async () => {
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

describe("lossless on-page rotation geometry", () => {
  // Apply pdf-lib's transform (anticlockwise rotation about the anchor) to the
  // stored image's corners and to the midpoint of its stored TOP edge.
  function project(p: ReturnType<typeof placeRotated>) {
    const t = (p.rotate.angle * Math.PI) / 180;
    const map = (u: number, v: number) => [p.x + u * Math.cos(t) - v * Math.sin(t), p.y + u * Math.sin(t) + v * Math.cos(t)] as const;
    const corners = [map(0, 0), map(p.width, 0), map(0, p.height), map(p.width, p.height)];
    const xs = corners.map((c) => c[0]); const ys = corners.map((c) => c[1]);
    return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys), top: map(p.width / 2, p.height) };
  }
  const box = { x: 30, y: 50, width: 400, height: 700 };
  // EXIF: 6 = stored top row is shown on the RIGHT, 3 = at the BOTTOM, 8 = on the LEFT.
  it.each([
    [0, "top"], [90, "right"], [180, "bottom"], [270, "left"],
  ] as const)("a %i° clockwise turn fills the box exactly with the stored top on the %s", (turn, side) => {
    const r = project(placeRotated(box, turn));
    expect(r.minX).toBeCloseTo(box.x, 6); expect(r.maxX).toBeCloseTo(box.x + box.width, 6);
    expect(r.minY).toBeCloseTo(box.y, 6); expect(r.maxY).toBeCloseTo(box.y + box.height, 6);
    const [tx, ty] = r.top;
    if (side === "top") expect(ty).toBeCloseTo(box.y + box.height, 6);
    if (side === "bottom") expect(ty).toBeCloseTo(box.y, 6);
    if (side === "right") expect(tx).toBeCloseTo(box.x + box.width, 6);
    if (side === "left") expect(tx).toBeCloseTo(box.x, 6);
  });
  it("embeds a rotated phone JPEG without re-encoding (output keeps its scan data)", async () => {
    const original = await jpeg(1600, 900, 6);
    const sos = Buffer.from(original).indexOf(Buffer.from([0xff, 0xda]));
    const r = await buildDocumentPdf([src("a", original)], footer);
    expect(Buffer.from(r.bytes).indexOf(Buffer.from(original).subarray(sos))).toBeGreaterThan(0);
  });
});

describe("lossless PNG embedding without a JavaScript decode", () => {
  function chunk(type: string, data: Buffer) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  }
  // Rebuild a PNG file from an image XObject's stream so sharp can decode it.
  function pngFromXObject(stream: PDFRawStream): Buffer {
    const w = (stream.dict.get(PDFName.of("Width")) as unknown as { asNumber(): number }).asNumber();
    const h = (stream.dict.get(PDFName.of("Height")) as unknown as { asNumber(): number }).asNumber();
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", Buffer.from(stream.contents)), chunk("IEND", Buffer.alloc(0))]);
  }
  async function firstImage(pdfBytes: Uint8Array): Promise<PDFRawStream> {
    const d = await PDFDocument.load(pdfBytes);
    const xobjects = d.getPage(0).node.Resources()!.lookup(PDFName.of("XObject"), PDFDict);
    const ref = xobjects.values()[0]!;
    return d.context.lookup(ref) as PDFRawStream;
  }
  it("embeds the PNG's compressed scanlines with PNG predictors, decoding to identical pixels", async () => {
    const source = await sharp({ create: { width: 333, height: 517, channels: 3, background: "#ffffff" } })
      .composite([{ input: await sharp(Buffer.alloc(333 * 100 * 3).map((_, i) => (i * 37) % 256), { raw: { width: 333, height: 100, channels: 3 } }).png().toBuffer(), top: 50, left: 0 }])
      .png().toBuffer();
    const r = await buildDocumentPdf([src("p", new Uint8Array(source))], footer);
    const stream = await firstImage(r.bytes);
    expect(stream.dict.get(PDFName.of("Filter"))?.toString()).toBe("/FlateDecode");
    expect(stream.dict.get(PDFName.of("DecodeParms"))?.toString()).toContain("/Predictor 15");
    const decoded = await sharp(pngFromXObject(stream)).raw().toBuffer();
    // The fixture is RGBA with every pixel opaque, so flattening == dropping alpha.
    expect((await sharp(source).metadata()).channels).toBe(4);
    expect(Buffer.compare(decoded, await sharp(source).removeAlpha().raw().toBuffer())).toBe(0);
  });
  it.each([
    ["palette", () => sharp({ create: { width: 40, height: 40, channels: 3, background: "#123456" } }).png({ palette: true }).toBuffer()],
    ["interlaced", () => sharp({ create: { width: 40, height: 40, channels: 3, background: "#123456" } }).png({ progressive: true }).toBuffer()],
    ["16-bit", () => sharp({ create: { width: 40, height: 40, channels: 3, background: "#123456" } }).toColourspace("rgb16").png().toBuffer()],
    ["greyscale+alpha", () => sharp({ create: { width: 40, height: 40, channels: 4, background: { r: 9, g: 9, b: 9, alpha: 0.5 } } }).toColourspace("b-w").png().toBuffer()],
  ])("declines %s PNG data for direct embedding, and the export still succeeds", async (_, make) => {
    const png = new Uint8Array(await make());
    expect(pngIdatForPdf(png)).toBeNull();
    const r = await buildDocumentPdf([src("x", png)], footer);
    expect(r.pages).toBe(1);
  });
  it("normalises such inputs to 8-bit RGB first, so the fast path is the one used", async () => {
    const sixteen = await sharp({ create: { width: 40, height: 40, channels: 3, background: "#123456" } }).toColourspace("rgb16").png().toBuffer();
    const prepared = await prepareImage(new Uint8Array(sixteen), "image/png");
    expect(pngIdatForPdf(prepared.data)).not.toBeNull();
  });
});

describe("output size bound", () => {
  it("stops building as soon as the running estimate passes the cap, naming the document", async () => {
    const a = await png(800, 800);
    const b = await png(800, 800);
    const cap = a.length + Math.floor(b.length / 2);
    expect(await codeOf(buildDocumentPdf([src("a", a), src("b", b)], footer, { maxOutputBytes: cap }))).toBe("output_too_large:b");
  });
  it("checks the saved size too", async () => {
    // One tiny image passes the estimate, but PDF structure pushes the file over.
    const tiny = await png(4, 4);
    expect(await codeOf(buildDocumentPdf([src("t", tiny), src("u", tiny)], footer, { maxOutputBytes: tiny.length * 2 + 10 }))).toBe("output_too_large:null");
  });
  it("does not apply to an original PDF returned as-is", async () => {
    const original = await pdf(5);
    const r = await buildDocumentPdf([src("p", original)], footer, { maxOutputBytes: 10 });
    expect(sha(r.bytes)).toBe(sha(original));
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
