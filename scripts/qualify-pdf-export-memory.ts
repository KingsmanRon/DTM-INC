#!/usr/bin/env -S node --import tsx
//
// Memory / time qualification for patient-document PDF export.
//
// Builds SYNTHETIC worst-case selections inside the route's limits
// (≤20 documents, ≤25 MiB per object, ≤50 MB per export, ≤50 MP per image,
// ≤64 MiB output) and measures each scenario in its own child process, so peak
// RSS is not polluted by earlier scenarios. No database, no Storage, no
// patient data: fixtures are generated locally and deleted afterwards.
//
// USAGE
//   node --import tsx scripts/qualify-pdf-export-memory.ts
//   (add --keep to keep the generated fixtures)
//
// `server-only` is supplied by Next.js at build time; children get an empty
// stub through NODE_PATH so the server modules can be imported directly.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";

const MiB = 1024 * 1024;
const SOURCE_CAP = 50 * MiB; // PDF_EXPORT_MAX_SOURCE_BYTES
const SELF = fileURLToPath(import.meta.url);

// ── Fixture generation ───────────────────────────────────────────────────────

// A "scanned page": paper background, dense text-like noise bands (worst case
// for JPEG/PNG compression of real scans), optional EXIF orientation.
async function scanJpeg(width: number, height: number, quality: number, orientation?: number): Promise<Buffer> {
  const noise = await sharp(Buffer.alloc(width * Math.round(height / 3) * 3).map(() => Math.floor(Math.random() * 256)), {
    raw: { width, height: Math.round(height / 3), channels: 3 },
  }).png().toBuffer();
  let img = sharp({ create: { width, height, channels: 3, background: { r: 246, g: 244, b: 238 } } })
    .composite([{ input: noise, top: Math.round(height / 3), left: 0 }])
    .jpeg({ quality });
  if (orientation) img = img.withMetadata({ orientation });
  return img.toBuffer();
}

async function scanPng(width: number, height: number, noiseRows: number): Promise<Buffer> {
  const noise = await sharp(Buffer.alloc(width * noiseRows * 3).map(() => Math.floor(Math.random() * 256)), {
    raw: { width, height: noiseRows, channels: 3 },
  }).png().toBuffer();
  return sharp({ create: { width, height, channels: 3, background: "#ffffff" } })
    .composite([{ input: noise, top: 0, left: 0 }])
    .png({ compressionLevel: 9 })
    .toBuffer();
}

// An image-heavy PDF close to `targetBytes` (scanned multi-page report).
async function scannedPdf(targetBytes: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = await scanJpeg(1700, 2200, 85);
  const img = await doc.embedJpg(page);
  const pages = Math.max(1, Math.floor(targetBytes / page.length));
  for (let i = 0; i < pages; i++) doc.addPage([595.28, 841.89]).drawImage(img, { x: 0, y: 0, width: 595.28, height: 841.89 });
  // Each page references the same image: add distinct images until the size is reached.
  let bytes = await doc.save();
  while (bytes.length < targetBytes * 0.95) {
    const extra = await doc.embedJpg(await scanJpeg(1700, 2200, 85));
    doc.addPage([595.28, 841.89]).drawImage(extra, { x: 0, y: 0, width: 595.28, height: 841.89 });
    bytes = await doc.save();
  }
  return bytes;
}

// `pair` runs two other scenarios' fixtures concurrently in one process.
type Scenario = { name: string; description: string; build: () => Promise<Array<{ name: string; bytes: Uint8Array }>>; pair?: [string, string] };

const scenarios: Scenario[] = [
  {
    name: "S1-original-25MiB-pdf",
    description: "single 24 MiB PDF returned as-is",
    build: async () => [{ name: "a.pdf", bytes: await scannedPdf(24 * MiB) }],
  },
  {
    name: "S2-two-24MiB-pdfs-combined",
    description: "2 x 24 MiB image-heavy PDFs combined (50 MB source cap)",
    build: async () => [{ name: "a.pdf", bytes: await scannedPdf(24 * MiB) }, { name: "b.pdf", bytes: await scannedPdf(24 * MiB) }],
  },
  {
    name: "S3-20-rotated-12MP-jpegs",
    description: "12 MP phone JPEGs with EXIF 6 (stripped, turned on the page), up to the 50 MB cap",
    build: async () => Promise.all(Array.from({ length: 20 }, async (_, i) => ({ name: `p${i}.jpg`, bytes: new Uint8Array(await scanJpeg(4000, 3000, 80, 6)) }))),
  },
  {
    name: "S4-two-50MP-pngs",
    description: "2 x 50 MP PNG scans (pixel-limit edge), lossless re-encode",
    build: async () => Promise.all([0, 1].map(async (i) => ({ name: `s${i}.png`, bytes: new Uint8Array(await scanPng(8160, 6120, 220)) }))),
  },
  {
    name: "S4b-two-50MP-mirrored-jpegs",
    description: "2 x 50 MP JPEGs with EXIF 2 (mirrored: decode + flip + re-encode)",
    build: async () => Promise.all([0, 1].map(async (i) => ({ name: `m${i}.jpg`, bytes: new Uint8Array(await scanJpeg(8160, 6120, 85, 2)) }))),
  },
  {
    name: "S5-production-typical-20",
    description: "16 x 2200 px upright JPEGs (stripped, no re-encode) + 4 x 2 MB PDFs",
    build: async () => [
      ...(await Promise.all(Array.from({ length: 16 }, async (_, i) => ({ name: `j${i}.jpg`, bytes: new Uint8Array(await scanJpeg(1650, 2200, 85)) })))),
      ...(await Promise.all(Array.from({ length: 4 }, async (_, i) => ({ name: `d${i}.pdf`, bytes: await scannedPdf(2 * MiB) })))),
    ],
  },
  {
    name: "S5b-20-webp-q100",
    description: "20 x 2200 px WEBP from the compression back-fill at quality 100 (always re-encoded to JPEG)",
    build: async () => Promise.all(Array.from({ length: 20 }, async (_, i) => ({
      name: `w${i}.webp`,
      bytes: new Uint8Array(await sharp(await scanJpeg(1650, 2200, 95)).webp({ quality: 100 }).toBuffer()),
    }))),
  },
  {
    name: "S6-concurrent-large-pdfs-and-photos",
    description: "S2 and S3 at the same time in one instance (the per-instance cap is 2)",
    build: async () => [],
    pair: ["S2-two-24MiB-pdfs-combined", "S3-20-rotated-12MP-jpegs"],
  },
  {
    name: "S6b-concurrent-pixel-limit",
    description: "S4 and S4b at the same time (both exports at the 50 MP pixel limit)",
    build: async () => [],
    pair: ["S4-two-50MP-pngs", "S4b-two-50MP-mirrored-jpegs"],
  },
];

// ── Child: run one scenario and report ───────────────────────────────────────

async function runChild(dir: string, scenario: string) {
  const { buildDocumentPdf } = await import("@/lib/documents/pdf-export");
  const load = (d: string) => readdirSync(d).sort().map((f, i) => ({ id: `${i}`, filename: f, file: join(d, f) }));
  // Mirror the route: Storage returns a Blob, the route copies it into a Uint8Array.
  const fetchAll = async (d: string) => {
    const out = [];
    for (const s of load(d)) {
      const blob = new Blob([readFileSync(s.file)]);
      out.push({ id: s.id, filename: s.filename, bytes: new Uint8Array(await blob.arrayBuffer()) });
    }
    return out;
  };
  global.gc?.();
  const baseline = process.memoryUsage().rss;
  let peak = baseline;
  const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 5);
  const started = Date.now();
  const pair = scenarios.find((s) => s.name === scenario)?.pair;
  const runs = pair ? pair.map((p) => join(dir, p)) : [join(dir, scenario)];
  const results = await Promise.all(runs.map(async (d) => {
    const sources = await fetchAll(d);
    const r = await buildDocumentPdf(sources, { fileNumber: "SYNTH-0001", exportedAt: new Date() });
    return { sourceBytes: sources.reduce((n, s) => n + s.bytes.length, 0), outputBytes: r.bytes.length, pages: r.pages, mode: r.mode };
  }));
  clearInterval(sampler);
  peak = Math.max(peak, process.memoryUsage().rss);
  // VmHWM = this process's peak resident set. (getrusage maxRSS is not used:
  // on Linux it carries over the forking parent's peak across exec.)
  const hwm = /VmHWM:\s+(\d+) kB/.exec(readFileSync("/proc/self/status", "utf8"))?.[1];
  const maxRss = hwm ? Number(hwm) * 1024 : 0;
  process.stdout.write(JSON.stringify({ scenario, durationMs: Date.now() - started, baselineRss: baseline, peakRss: Math.max(peak, maxRss), results }) + "\n");
}

// ── Parent: generate fixtures, run every scenario in isolation ──────────────

async function main() {
  const childIdx = process.argv.indexOf("--child");
  if (childIdx > 0) return runChild(process.argv[childIdx + 1]!, process.argv[childIdx + 2]!);

  const dir = mkdtempSync(join(tmpdir(), "pdf-export-qual-"));
  const stub = join(dir, "_node_path", "server-only");
  mkdirSync(stub, { recursive: true });
  writeFileSync(join(stub, "index.js"), "");
  writeFileSync(join(stub, "package.json"), '{"name":"server-only","main":"index.js"}');
  try {
    for (const s of scenarios) {
      if (s.pair) continue;
      const files = await s.build();
      // Stay inside the route's per-export source cap, as the route would.
      while (files.reduce((n, f) => n + f.bytes.length, 0) > SOURCE_CAP) files.pop();
      mkdirSync(join(dir, s.name));
      for (const f of files) writeFileSync(join(dir, s.name, f.name), f.bytes);
      const total = files.reduce((n, f) => n + f.bytes.length, 0);
      const largest = Math.max(...files.map((f) => f.bytes.length));
      console.error(`fixtures ${s.name}: ${files.length} files, ${(total / MiB).toFixed(1)} MiB (largest ${(largest / MiB).toFixed(1)} MiB)`);
    }
    const rows = [];
    for (const s of scenarios) {
      const child = spawnSync(process.execPath, [...process.execArgv, SELF, "--child", dir, s.name], {
        encoding: "utf8", maxBuffer: 16 * MiB, env: { ...process.env, NODE_PATH: join(dir, "_node_path") },
      });
      if (child.status !== 0) { console.error(child.stderr); throw new Error(`${s.name} failed`); }
      const r = JSON.parse(child.stdout.trim().split("\n").pop()!);
      rows.push({
        scenario: s.name,
        description: s.description,
        source_MiB: +(r.results.reduce((n: number, x: { sourceBytes: number }) => n + x.sourceBytes, 0) / MiB).toFixed(1),
        output_MiB: +(r.results.reduce((n: number, x: { outputBytes: number }) => n + x.outputBytes, 0) / MiB).toFixed(1),
        pages: r.results.map((x: { pages: number | null }) => x.pages).join("+"),
        baseline_rss_MiB: Math.round(r.baselineRss / MiB),
        peak_rss_MiB: Math.round(r.peakRss / MiB),
        seconds: +(r.durationMs / 1000).toFixed(1),
      });
    }
    console.error(rows.map((r) => Object.values(r).join(" | ")).join("\n"));
    process.stdout.write(JSON.stringify({ node: process.version, platform: process.platform, rows }, null, 2) + "\n");
  } finally {
    if (!process.argv.includes("--keep")) rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
