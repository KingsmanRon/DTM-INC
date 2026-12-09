import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { JpegStructureError, stripJpegMetadata } from "./jpeg-metadata";
import { buildDocumentPdf, prepareImage } from "./pdf-export";

// Synthetic fixtures: a "scanned page" carrying the metadata a phone adds.
const GPS = { GPSLatitudeRef: "S", GPSLatitude: "26/1 40/1 1234/100", GPSLongitudeRef: "E", GPSLongitude: "27/1 52/1 0/1" };
const XMP = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" dc:creator="SYNTHETIC-CREATOR"/></rdf:RDF></x:xmpmeta>';

async function phoneJpeg(opts: { orientation?: number; progressive?: boolean; icc?: boolean } = {}): Promise<Buffer> {
  let img = sharp({ create: { width: 640, height: 900, channels: 3, background: { r: 245, g: 244, b: 240 } } })
    .composite([{ input: Buffer.from('<svg width="640" height="900"><text x="40" y="80" font-size="40">SYNTHETIC</text><rect x="40" y="120" width="400" height="20"/></svg>') }])
    .jpeg({ quality: 88, progressive: opts.progressive ?? false });
  // sharp ignores an Orientation passed through withExif; withMetadata sets it.
  if (opts.orientation) img = img.withMetadata({ orientation: opts.orientation });
  img = img.withExif({ IFD0: { Make: "SYNTH-MAKE", Model: "SYNTH-MODEL" }, IFD3: GPS }).withXmp(XMP);
  if (opts.icc) img = img.withIccProfile("p3");
  return img.toBuffer();
}
const segment = (marker: number, payload: Buffer) => Buffer.concat([Buffer.from([0xff, marker, (payload.length + 2) >> 8, (payload.length + 2) & 0xff]), payload]);
// Insert a segment straight after SOI.
const afterSoi = (jpeg: Buffer, ...segs: Buffer[]) => Buffer.concat([jpeg.subarray(0, 2), ...segs, jpeg.subarray(2)]);
const has = (b: Uint8Array, text: string) => Buffer.from(b).includes(Buffer.from(text, "latin1"));
const pixels = async (b: Uint8Array) => (await sharp(Buffer.from(b)).raw().toBuffer());

const LEAKS = ["Exif\0", "SYNTH-MAKE", "SYNTH-MODEL", "SYNTHETIC-CREATOR", "xmpmeta", "SYNTHETIC-COMMENT", "MPF\0", "TRAILING-IMAGE"];

describe("stripJpegMetadata", () => {
  it("removes EXIF (incl. GPS), XMP, comments and trailing data, with identical pixels", async () => {
    const base = await phoneJpeg();
    const dirty = Buffer.concat([
      afterSoi(base, segment(0xfe, Buffer.from("SYNTHETIC-COMMENT")), segment(0xe2, Buffer.from("MPF\0fake-index"))),
      Buffer.from("TRAILING-IMAGE-DATA"),
    ]);
    const meta = await sharp(dirty).metadata();
    expect(meta.exif).toBeDefined();
    expect(meta.xmp).toBeDefined();

    const { bytes, report } = stripJpegMetadata(new Uint8Array(dirty));
    for (const leak of LEAKS) expect(has(bytes, leak), leak).toBe(false);
    const after = await sharp(Buffer.from(bytes)).metadata();
    expect(after.exif).toBeUndefined();
    expect(after.xmp).toBeUndefined();
    expect(Buffer.compare(await pixels(bytes), await pixels(dirty))).toBe(0);
    expect(report.removedSegments).toEqual(expect.arrayContaining(["APP1(EXIF)", "APP1(XMP/other)", "COM", "APP2", "trailing(19 bytes)"]));
  });

  it("copies the compressed scan data byte for byte (lossless)", async () => {
    const dirty = await phoneJpeg();
    const sos = dirty.indexOf(Buffer.from([0xff, 0xda]));
    const scan = dirty.subarray(sos); // SOS header + entropy data + EOI
    const { bytes } = stripJpegMetadata(new Uint8Array(dirty));
    expect(Buffer.from(bytes).subarray(bytes.length - scan.length).equals(scan)).toBe(true);
  });

  it("handles progressive JPEGs (several scans with tables in between)", async () => {
    const dirty = await phoneJpeg({ progressive: true });
    const { bytes } = stripJpegMetadata(new Uint8Array(dirty));
    expect(has(bytes, "Exif\0")).toBe(false);
    expect(Buffer.compare(await pixels(bytes), await pixels(dirty))).toBe(0);
  });

  it("keeps the ICC colour profile and drops a JFIF thumbnail", async () => {
    const base = await phoneJpeg({ icc: true });
    // Replace the JFIF APP0 with one carrying a 1x1 thumbnail.
    const app0Len = base.readUInt16BE(4);
    const thumbApp0 = segment(0xe0, Buffer.concat([Buffer.from("JFIF\0", "latin1"), Buffer.from([1, 1, 1, 0, 72, 0, 72, 1, 1, 0xaa, 0xbb, 0xcc])]));
    const withThumb = Buffer.concat([base.subarray(0, 2), thumbApp0, base.subarray(2 + 2 + app0Len)]);
    const { bytes } = stripJpegMetadata(new Uint8Array(withThumb));
    expect(has(bytes, "ICC_PROFILE\0")).toBe(true);
    expect(Buffer.from(bytes).readUInt16BE(4)).toBe(16); // JFIF without thumbnail
    expect(Buffer.from(bytes).subarray(6, 18).equals(Buffer.from([0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 1, 0, 72, 0, 72]))).toBe(true);
    expect((await sharp(Buffer.from(bytes)).metadata()).icc).toBeDefined();
  });

  it("keeps the Adobe colour-transform segment", async () => {
    const cmyk = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#336699" } }).toColourspace("cmyk").jpeg().toBuffer();
    const { bytes } = stripJpegMetadata(new Uint8Array(cmyk));
    expect(has(bytes, "Adobe")).toBe(true);
    expect(Buffer.compare(await pixels(bytes), await pixels(cmyk))).toBe(0);
  });

  it.each([
    ["no SOI", Buffer.from("not a jpeg")],
    ["truncated", Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x40, 0x00, 0x01])],
    ["no EOI", Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0x01, 0x02])],
  ])("rejects malformed structure (%s)", (_, b) => {
    expect(() => stripJpegMetadata(new Uint8Array(b))).toThrow(JpegStructureError);
  });
});

describe("export never carries photo metadata", () => {
  it("strips the upright (pass-through) JPEG losslessly", async () => {
    const dirty = await phoneJpeg();
    const prepared = await prepareImage(new Uint8Array(dirty), "image/jpeg");
    for (const leak of LEAKS) expect(has(prepared.data, leak), leak).toBe(false);
    expect(Buffer.compare(await pixels(prepared.data), await pixels(dirty))).toBe(0);
  });
  it("strips metadata from a rotated JPEG and turns it on the page instead of re-encoding", async () => {
    const rotated = await phoneJpeg({ orientation: 6 });
    const meta = await sharp(rotated).metadata();
    expect([meta.orientation, Boolean(meta.exif), has(rotated, "SYNTH-MAKE")]).toEqual([6, true, true]);
    const prepared = await prepareImage(new Uint8Array(rotated), "image/jpeg");
    expect([prepared.width, prepared.height, prepared.rotate]).toEqual([900, 640, 90]); // upright dimensions
    expect(Buffer.compare(await pixels(prepared.data), await pixels(rotated))).toBe(0); // same stored pixels
    expect((await sharp(Buffer.from(prepared.data)).metadata()).exif).toBeUndefined();
    for (const leak of LEAKS) expect(has(prepared.data, leak), leak).toBe(false);
  });
  it("re-encodes a mirrored orientation (EXIF 2) upright, with no metadata", async () => {
    const mirrored = await phoneJpeg({ orientation: 2 });
    const prepared = await prepareImage(new Uint8Array(mirrored), "image/jpeg");
    expect(prepared.rotate).toBe(0);
    expect((await sharp(Buffer.from(prepared.data)).metadata()).exif).toBeUndefined();
    for (const leak of LEAKS) expect(has(prepared.data, leak), leak).toBe(false);
  });
  it.each(["webp", "png"] as const)("strips metadata from %s", async (fmt) => {
    const src = await sharp({ create: { width: 200, height: 300, channels: 3, background: "#ddd" } })[fmt]().withExif({ IFD0: { Make: "SYNTH-MAKE" }, IFD3: GPS }).toBuffer();
    expect((await sharp(src).metadata()).exif).toBeDefined();
    const prepared = await prepareImage(new Uint8Array(src), `image/${fmt}`);
    expect((await sharp(Buffer.from(prepared.data)).metadata()).exif).toBeUndefined();
    expect(has(prepared.data, "SYNTH-MAKE")).toBe(false);
  });
  it("produces a combined PDF with no EXIF, GPS or XMP from image sources", async () => {
    const r = await buildDocumentPdf([
      { id: "a", filename: "a.jpg", bytes: new Uint8Array(await phoneJpeg()) },
      { id: "b", filename: "b.jpg", bytes: new Uint8Array(await phoneJpeg({ orientation: 6 })) },
    ], { fileNumber: "F1", exportedAt: new Date("2026-12-09T00:00:00Z") });
    for (const leak of LEAKS) expect(has(r.bytes, leak), leak).toBe(false);
  });
});
