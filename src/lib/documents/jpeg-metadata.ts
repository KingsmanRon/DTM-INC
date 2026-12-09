// Lossless JPEG metadata removal for exported documents.
//
// Phone photos of clinical paperwork carry EXIF (GPS position, device, capture
// time), XMP, IPTC, comments, embedded thumbnails and, for multi-picture JPEGs
// (MPF), whole extra images appended after the end-of-image marker. None of
// that belongs in a PDF sent to a medical-aid scheme.
//
// Rather than re-encoding (which loses quality on every pass), this walks the
// JPEG's marker segments and rebuilds the file from the parts needed to
// display it. The compressed image data (the entropy-coded scans), the
// quantisation and Huffman tables and the frame headers are copied byte for
// byte, so decoded pixels are identical.
//
// Kept:    SOI, APP0 JFIF (rewritten without its thumbnail), APP2 ICC_PROFILE
//          (colour accuracy), APP14 Adobe (colour-transform flag), DQT, DHT,
//          DAC, DRI, SOFn, SOS + scan data, DNL, RSTn, EOI.
// Dropped: APP1 (EXIF, XMP), APP2 other than ICC (MPF, FlashPix), APP3–APP13
//          (incl. IPTC/Photoshop), APP15, COM, JFXX thumbnails, and anything
//          after EOI.
//
// The EXIF orientation tag is removed with the rest of EXIF, so callers must
// apply it themselves first (pdf-export turns the image on the PDF page).

export class JpegStructureError extends Error {
  constructor(message: string) {
    super(`jpeg_structure: ${message}`);
  }
}

const SOI = 0xd8;
const EOI = 0xd9;
const SOS = 0xda;
const COM = 0xfe;
const APP0 = 0xe0;
const APP2 = 0xe2;
const APP14 = 0xee;

function startsWith(bytes: Uint8Array, offset: number, ascii: string): boolean {
  if (offset + ascii.length > bytes.length) return false;
  for (let i = 0; i < ascii.length; i++) if (bytes[offset + i] !== ascii.charCodeAt(i)) return false;
  return true;
}

// A JFIF APP0 with the same version, density units and density, but no thumbnail.
function jfifWithoutThumbnail(payload: Uint8Array): Uint8Array {
  // payload = "JFIF\0" ver(2) units(1) xdens(2) ydens(2) xthumb(1) ythumb(1) [thumb]
  if (payload.length < 14) throw new JpegStructureError("short JFIF header");
  const seg = new Uint8Array(2 + 2 + 14);
  seg[0] = 0xff; seg[1] = APP0; seg[2] = 0; seg[3] = 16;
  seg.set(payload.subarray(0, 12), 4); // "JFIF\0", version, units, densities
  seg[16] = 0; seg[17] = 0; // no thumbnail
  return seg;
}

export type StripReport = { removedBytes: number; removedSegments: string[] };

export function stripJpegMetadata(bytes: Uint8Array): { bytes: Uint8Array; report: StripReport } {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== SOI) throw new JpegStructureError("missing SOI");
  const parts: Uint8Array[] = [bytes.subarray(0, 2)];
  const removed: string[] = [];
  let i = 2;
  let sawEoi = false;
  let sawSos = false;

  while (i < bytes.length) {
    if (bytes[i] !== 0xff) throw new JpegStructureError(`expected marker at ${i}`);
    // Fill bytes (0xFF 0xFF …) may precede a marker.
    while (i < bytes.length && bytes[i + 1] === 0xff) i++;
    const marker = bytes[i + 1];
    if (marker === undefined) throw new JpegStructureError("truncated marker");
    if (marker === EOI) { parts.push(bytes.subarray(i, i + 2)); sawEoi = true; i += 2; break; }
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { parts.push(bytes.subarray(i, i + 2)); i += 2; continue; }
    if (marker === SOI || marker === 0x00) throw new JpegStructureError(`unexpected marker 0x${marker.toString(16)} at ${i}`);

    if (i + 4 > bytes.length) throw new JpegStructureError("truncated segment length");
    const length = (bytes[i + 2]! << 8) | bytes[i + 3]!;
    if (length < 2 || i + 2 + length > bytes.length) throw new JpegStructureError(`bad segment length at ${i}`);
    const segment = bytes.subarray(i, i + 2 + length);
    const payload = bytes.subarray(i + 4, i + 2 + length);

    if (marker === APP0) {
      if (startsWith(payload, 0, "JFIF\0")) parts.push(jfifWithoutThumbnail(payload));
      else removed.push(`APP0(${startsWith(payload, 0, "JFXX\0") ? "JFXX" : "other"})`);
    } else if (marker === APP2 && startsWith(payload, 0, "ICC_PROFILE\0")) {
      parts.push(segment);
    } else if (marker === APP14 && startsWith(payload, 0, "Adobe")) {
      parts.push(segment);
    } else if ((marker >= 0xe0 && marker <= 0xef) || marker === COM) {
      removed.push(marker === COM ? "COM" : marker === 0xe1 ? (startsWith(payload, 0, "Exif\0") ? "APP1(EXIF)" : "APP1(XMP/other)") : `APP${marker - 0xe0}`);
    } else {
      parts.push(segment); // tables, frame header, SOS header, DRI, DNL, …
    }
    i += 2 + length;

    if (marker === SOS) {
      sawSos = true;
      // Copy the entropy-coded scan verbatim up to the next real marker.
      const start = i;
      while (i < bytes.length) {
        if (bytes[i] !== 0xff) { i++; continue; }
        const next = bytes[i + 1];
        if (next === undefined) throw new JpegStructureError("truncated scan");
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) { i += 2; continue; } // stuffed byte / restart
        break; // a marker (EOI, DHT, next SOS in a progressive JPEG, …)
      }
      if (i >= bytes.length) throw new JpegStructureError("scan without end");
      parts.push(bytes.subarray(start, i));
    }
  }

  if (!sawSos || !sawEoi) throw new JpegStructureError("incomplete image");
  if (i < bytes.length) removed.push(`trailing(${bytes.length - i} bytes)`);

  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return { bytes: out, report: { removedBytes: bytes.length - total, removedSegments: removed } };
}
