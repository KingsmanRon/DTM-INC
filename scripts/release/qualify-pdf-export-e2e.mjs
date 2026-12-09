#!/usr/bin/env node
// End-to-end qualification of "Download PDF" (POST /api/v1/patients/:id/documents/export)
// on the local staging equivalent: the production build (`next start`), local
// Supabase (Postgres, Auth, PostgREST, Storage) and production-shaped synthetic
// data from scripts/release/prepare-acceptance.sh.
//
// Every patient, user and document is synthetic. The script briefly renames
// audit and rate-limit objects in the LOCAL database to simulate outages and
// restores them afterwards; never point it at a shared database.
//
//   bash scripts/release/prepare-acceptance.sh
//   npm run build && npx next start            # .env.local → local stack
//   node scripts/release/qualify-pdf-export-e2e.mjs
//
// Evidence: docs/release/acceptance/evidence/pdf-export-e2e.json
import { createRequire } from "node:module";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const sharp = require("sharp");
const { PDFDocument, StandardFonts } = require("pdf-lib");

const APP = process.env.APP_URL ?? "http://localhost:3000";
const SUPA = "http://127.0.0.1:54321";
const env = Object.fromEntries(
  readFileSync(".env.local", "utf8").split("\n").filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])
);
const SERVICE = env.SUPABASE_SERVICE_ROLE_KEY;
const ANON = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const EV = process.env.ACCEPTANCE_EVIDENCE ?? "docs/release/acceptance/evidence";
mkdirSync(EV, { recursive: true });
if (!/^http:\/\/(127\.0\.0\.1|localhost)/.test(env.NEXT_PUBLIC_SUPABASE_URL ?? "")) throw new Error("refusing to run: .env.local is not the local stack");

const results = [];
function record(area, check, pass, detail = "") {
  results.push({ area, check, result: pass ? "PASS" : "FAIL", detail: String(detail).slice(0, 300) });
  console.log(`${pass ? "PASS" : "FAIL"}  ${area}: ${check}${detail ? `  (${String(detail).slice(0, 160)})` : ""}`);
}
async function step(area, check, fn) {
  try {
    const out = await fn();
    record(area, check, out !== false, typeof out === "string" ? out : "");
  } catch (e) {
    record(area, check, false, e.message);
  }
}
const sql = (q) =>
  execFileSync("docker", ["exec", "-i", "supabase_db_dtm-inc", "psql", "-U", "postgres", "-X", "-At", "-v", "ON_ERROR_STOP=1", "-F", "\t", "-c", q], { encoding: "utf8" }).trim();
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const TMP = mkdtempSync(join(tmpdir(), "pdf-export-e2e-"));

// ── Synthetic users (seeded by prepare-acceptance.sh) ───────────────────────
function base32(s) {
  const a = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of s.replace(/=+$/, "").toUpperCase()) bits += a.indexOf(c).toString(2).padStart(5, "0");
  const out = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}
function totp(secret, at = Date.now()) {
  const ctr = Buffer.alloc(8);
  ctr.writeBigUInt64BE(BigInt(Math.floor(at / 30000)));
  const h = createHmac("sha1", base32(secret)).update(ctr).digest();
  const o = h[h.length - 1] & 15;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1e6)).padStart(6, "0");
}
async function gotrue(path, { method = "GET", body, token = SERVICE } = {}) {
  const r = await fetch(`${SUPA}/auth/v1${path}`, {
    method,
    headers: { apikey: SERVICE, Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`gotrue ${method} ${path}: ${r.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}
const USERS = {
  doctor: { id: "d0c70000-0000-4000-8000-000000000001", email: "rehearsal-doctor@example.invalid", mfa: true },
  staff: { id: "d0c70000-0000-4000-8000-000000000002", email: "rehearsal-staff@example.invalid", mfa: false },
};
const PASSWORD = `Pdf-${randomBytes(12).toString("base64url")}!9`;
async function prepareUsers() {
  for (const u of Object.values(USERS)) {
    const existing = await gotrue(`/admin/users/${u.id}`);
    for (const f of existing.factors ?? []) await gotrue(`/admin/users/${u.id}/factors/${f.id}`, { method: "DELETE" });
    await gotrue(`/admin/users/${u.id}`, { method: "PUT", body: { password: PASSWORD, email_confirm: true } });
    if (!u.mfa) continue;
    const s = await fetch(`${SUPA}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { apikey: ANON, "Content-Type": "application/json" },
      body: JSON.stringify({ email: u.email, password: PASSWORD }),
    }).then((r) => r.json());
    const f = await gotrue("/factors", { method: "POST", token: s.access_token, body: { factor_type: "totp", friendly_name: "pdf-export-e2e" } });
    const c = await gotrue(`/factors/${f.id}/challenge`, { method: "POST", token: s.access_token });
    await gotrue(`/factors/${f.id}/verify`, { method: "POST", token: s.access_token, body: { challenge_id: c.id, code: totp(f.totp.secret) } });
    u.secret = f.totp.secret;
  }
}
async function login(browser, role) {
  const u = USERS[role];
  const context = await browser.newContext({ baseURL: APP, bypassCSP: true });
  const page = await context.newPage();
  await page.goto("/login");
  await page.fill("#email", u.email);
  await page.fill("#password", PASSWORD);
  await page.click("button[type=submit]");
  if (u.mfa) {
    await page.waitForURL(/\/mfa\/challenge/, { timeout: 20000 });
    if (Date.now() % 30000 > 25000) await page.waitForTimeout(30000 - (Date.now() % 30000) + 500);
    await page.fill("input[inputmode=numeric]", totp(u.secret));
    await page.waitForSelector("button[type=submit]:not([disabled])", { timeout: 20000 });
    await page.click("button[type=submit]");
  }
  await page.waitForURL((url) => !/\/(login|mfa)/.test(url.pathname), { timeout: 20000 });
  return { context, page, api: context.request };
}

// ── Synthetic documents ─────────────────────────────────────────────────────
const [PA, PB] = sql("select id from public.patients where status='active' order by file_number limit 2").split("\n");
const LEAKS = ["GPS", "SyntheticPhone", "SYN-MODEL-9", "Exif", "http://ns.adobe.com/xap", "-33.92"];

async function makePdf(pages, label) {
  const d = await PDFDocument.create();
  const font = await d.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) d.addPage([595, 842]).drawText(`SYNTHETIC ${label} page ${i + 1}`, { x: 50, y: 780, size: 14, font });
  return Buffer.from(await d.save());
}
function exifWithGps(orientation) {
  return {
    IFD0: { Make: "SyntheticPhone", Model: "SYN-MODEL-9", Orientation: String(orientation) },
    IFD3: { GPSLatitudeRef: "S", GPSLatitude: "33/1 55/1 12/1", GPSLongitudeRef: "E", GPSLongitude: "18/1 25/1 26/1" },
  };
}
async function phoneJpeg(w, h, orientation) {
  const base = await sharp({ create: { width: w, height: h, channels: 3, background: { r: 230, g: 236, b: 245 } } })
    .composite([{ input: Buffer.from(`<svg width="${w}" height="${h}"><rect x="20" y="20" width="${w / 3}" height="${h / 4}" fill="#123"/><text x="40" y="${h - 40}" font-size="48">SYNTHETIC -33.92</text></svg>`) }])
    .jpeg({ quality: 88 })
    .toBuffer();
  return sharp(base).withExif(exifWithGps(orientation)).withMetadata({ orientation }).jpeg({ quality: 88 }).toBuffer();
}

const created = []; // { id, patient, key }
async function addDoc(patient, name, mime, bytes, { archived = false } = {}) {
  const id = randomUUID();
  const key = `${patient}/${randomUUID()}/${name}`;
  const r = await fetch(`${SUPA}/storage/v1/object/patient-documents/${key}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${SERVICE}`, apikey: SERVICE, "Content-Type": mime, "x-upsert": "false" },
    body: bytes,
  });
  assert(r.ok, `upload ${name}: ${r.status} ${await r.text()}`);
  sql(`insert into public.patient_documents (id, patient_id, category, storage_key, original_filename, mime_type, file_size, sha256_hash, uploaded_by${archived ? ", archived_at, archived_by" : ""})
       values ('${id}', '${patient}', 'other', '${key}', '${name}', '${mime}', ${bytes.length}, '${sha256(bytes)}', '${USERS.staff.id}'${archived ? `, now(), '${USERS.staff.id}'` : ""})`);
  created.push({ id, patient, key, sha: sha256(bytes) });
  return id;
}

const exportPath = (p) => `/api/v1/patients/${p}/documents/export`;
async function exportDocs(api, patient, ids, { origin = APP } = {}) {
  const res = await api.post(exportPath(patient), {
    data: { documentIds: ids },
    headers: { Origin: origin, "Content-Type": "application/json" },
  });
  const body = Buffer.from(await res.body());
  return { status: res.status(), headers: res.headers(), body, json: () => JSON.parse(body.toString("utf8")) };
}
function pdfinfo(buf) {
  const f = join(TMP, `${randomUUID()}.pdf`);
  writeFileSync(f, buf);
  const out = execFileSync("pdfinfo", [f], { encoding: "utf8" });
  return { pages: Number(/Pages:\s+(\d+)/.exec(out)[1]), size: /Page size:\s+([\d.]+ x [\d.]+)/.exec(out)[1], file: f };
}
const responses = []; // successful downloads, for the audit cross-check
const expectPdf = (r) => {
  assert(r.status === 200, `status ${r.status}: ${r.body.toString("utf8").slice(0, 200)}`);
  assert(r.body.subarray(0, 5).toString() === "%PDF-", "body is not a PDF");
  assert(r.headers["x-content-sha256"] === sha256(r.body), "X-Content-SHA256 does not match the body");
  responses.push(r.headers["x-content-sha256"]);
};

// ─────────────────────────────────────────────────────────────────────────────
const t0 = sql("select now()");
const storageBefore = Number(sql("select count(*) from storage.objects where bucket_id='patient-documents'"));
const browser = await chromium.launch();
const ctx = {};
const restore = [];
try {
  await step("setup", "synthetic users get passwords; doctor enrols TOTP", async () => { await prepareUsers(); });
  await step("setup", "synthetic documents uploaded to local Storage", async () => {
    ctx.pdf = await addDoc(PA, "SYN referral letter.pdf", "application/pdf", await makePdf(3, "REFERRAL"));
    ctx.jpg = await addDoc(PA, "SYN phone scan.jpg", "image/jpeg", await phoneJpeg(1600, 1200, 6));
    ctx.png = await addDoc(PA, "SYN lab result.png", "image/png", await sharp({ create: { width: 1000, height: 1400, channels: 3, background: "#f4f4f4" } }).withExif(exifWithGps(1)).png().toBuffer());
    ctx.webp = await addDoc(PA, "SYN card.webp", "image/webp", await sharp({ create: { width: 1200, height: 800, channels: 3, background: "#dde" } }).withExif(exifWithGps(1)).webp({ quality: 80 }).toBuffer());
    ctx.heic = await addDoc(PA, "SYN iphone.heic", "image/heic", Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypheic"), Buffer.alloc(12), randomBytes(2048)]));
    ctx.archived = await addDoc(PA, "SYN archived.pdf", "application/pdf", await makePdf(1, "ARCHIVED"), { archived: true });
    ctx.other = await addDoc(PB, "SYN other patient.pdf", "application/pdf", await makePdf(1, "OTHER PATIENT"));
    ctx.bulk = [];
    for (let i = 1; i <= 20; i++) ctx.bulk.push(await addDoc(PA, `SYN bulk ${String(i).padStart(2, "0")}.jpg`, "image/jpeg", await phoneJpeg(800, 1100, 1)));
    return `${created.length} documents on patients ${PA.slice(0, 8)} and ${PB.slice(0, 8)}`;
  });
  ctx.staff = await login(browser, "staff");
  ctx.doctor = await login(browser, "doctor");
  const staff = ctx.staff.api;

  // ── Functional ────────────────────────────────────────────────────────────
  await step("functional", "single stored PDF downloads byte-for-byte with private/no-store headers", async () => {
    const r = await exportDocs(staff, PA, [ctx.pdf]);
    expectPdf(r);
    const src = created.find((d) => d.id === ctx.pdf);
    assert(sha256(r.body) === src.sha, "PDF changed");
    const cc = r.headers["cache-control"] ?? "";
    assert(/no-store/.test(cc) && /private/.test(cc) && /max-age=0/.test(cc), `Cache-Control ${cc}`);
    assert(/^attachment;/.test(r.headers["content-disposition"] ?? ""), "not an attachment");
    assert(r.headers["x-content-type-options"] === "nosniff", "nosniff missing");
    assert(r.headers["referrer-policy"] === "no-referrer", `Referrer-Policy ${r.headers["referrer-policy"]}`);
    return `sha256 identical; Cache-Control: ${cc}`;
  });
  await step("functional", "EXIF-6 phone JPEG → upright portrait PDF page with no EXIF/GPS", async () => {
    const r = await exportDocs(staff, PA, [ctx.jpg]);
    expectPdf(r);
    const info = pdfinfo(r.body);
    const [w, h] = info.size.split(" x ").map(Number);
    assert(info.pages === 1 && h > w, `pages ${info.pages}, size ${info.size}`);
    const text = r.body.toString("latin1");
    const leak = LEAKS.find((s) => text.includes(s));
    assert(!leak, `metadata leaked: ${leak}`);
    execFileSync("pdftoppm", ["-r", "30", "-png", "-singlefile", info.file, join(EV, "pdf-export-e2e-jpeg-page")]);
    return `${info.size} pt, rendered to ${EV}/pdf-export-e2e-jpeg-page.png`;
  });
  await step("functional", "combined PDF + JPEG + PNG + WEBP in selected order, no metadata", async () => {
    const r = await exportDocs(staff, PA, [ctx.webp, ctx.pdf, ctx.png, ctx.jpg]);
    expectPdf(r);
    const info = pdfinfo(r.body);
    assert(info.pages === 6, `pages ${info.pages}`);
    const leak = LEAKS.find((s) => r.body.toString("latin1").includes(s));
    assert(!leak, `metadata leaked: ${leak}`);
    return `${info.pages} pages, ${r.body.length} bytes`;
  });
  await step("functional", "HEIC refused with 415 and a clear message", async () => {
    const r = await exportDocs(staff, PA, [ctx.heic]);
    assert(r.status === 415, `status ${r.status}`);
    return r.json().error;
  });

  // ── Security ──────────────────────────────────────────────────────────────
  await step("security", "another patient's document via this patient's route → 404, access_denied audited", async () => {
    const r = await exportDocs(staff, PA, [ctx.pdf, ctx.other]);
    assert(r.status === 404, `status ${r.status}`);
    const n = Number(sql(`select count(*) from public.audit_logs where action='access_denied' and actor_user_id='${USERS.staff.id}' and created_at >= '${t0}'`));
    const q = Number(sql(`select count(*) from public.audit_log_outbox where payload_json::text like '%access_denied%' and created_at >= '${t0}'`) || 0);
    assert(n + q >= 1, "no access_denied row");
    return `404; access_denied rows: chain ${n}, outbox ${q}`;
  });
  await step("security", "archived document → 404", async () => {
    const r = await exportDocs(staff, PA, [ctx.archived]);
    return r.status === 404 || `status ${r.status}`;
  });
  await step("security", "cross-site Origin → 403", async () => {
    const r = await exportDocs(staff, PA, [ctx.pdf], { origin: "https://evil.example" });
    return r.status === 403 || `status ${r.status}`;
  });
  await step("security", "unauthenticated → 401", async () => {
    const anon = await browser.newContext({ baseURL: APP });
    const r = await exportDocs(anon.request, PA, [ctx.pdf]);
    await anon.close();
    return r.status === 401 || `status ${r.status}`;
  });

  // ── Durable audit ─────────────────────────────────────────────────────────
  await step("audit", "chain unavailable, outbox available → PDF released, event in the outbox", async () => {
    sql("alter function public.write_audit_entry_atomic rename to write_audit_entry_atomic_e2e_off; notify pgrst, 'reload schema'");
    restore.push("alter function public.write_audit_entry_atomic_e2e_off rename to write_audit_entry_atomic; notify pgrst, 'reload schema'");
    await new Promise((r) => setTimeout(r, 1500));
    const before = Number(sql("select count(*) from public.audit_log_outbox"));
    const r = await exportDocs(staff, PA, [ctx.png]);
    expectPdf(r);
    const after = Number(sql("select count(*) from public.audit_log_outbox"));
    assert(after > before, "nothing written to the outbox");
    return `outbox ${before} → ${after}`;
  });
  await step("audit", "chain and outbox unavailable → 503 audit_unavailable, no PDF", async () => {
    sql("alter table public.audit_log_outbox rename to audit_log_outbox_e2e_off; notify pgrst, 'reload schema'");
    restore.push("alter table public.audit_log_outbox_e2e_off rename to audit_log_outbox; notify pgrst, 'reload schema'");
    await new Promise((r) => setTimeout(r, 1500));
    const r = await exportDocs(staff, PA, [ctx.pdf]);
    assert(r.status === 503, `status ${r.status}`);
    assert(!r.body.subarray(0, 5).toString().startsWith("%PDF"), "PDF released");
    return r.json().error;
  });
  while (restore.length) sql(restore.pop());
  await new Promise((r) => setTimeout(r, 11_000)); // let the app's 10 s audit circuit close

  // ── Limits ────────────────────────────────────────────────────────────────
  await step("limits", "rate-limit RPC unavailable → refused (fail closed)", async () => {
    sql("alter function public.consume_rate_limit rename to consume_rate_limit_e2e_off; notify pgrst, 'reload schema'");
    restore.push("alter function public.consume_rate_limit_e2e_off rename to consume_rate_limit; notify pgrst, 'reload schema'");
    await new Promise((r) => setTimeout(r, 1500));
    const r = await exportDocs(staff, PA, [ctx.pdf]);
    while (restore.length) sql(restore.pop());
    await new Promise((r) => setTimeout(r, 1500));
    return r.status === 429 || `status ${r.status}`;
  });
  // consume_rate_limit uses fixed 5-minute windows aligned to the clock, so
  // count this user's hits in the current window and keep clear of its end.
  await step("limits", "staff: the 10th request in a 5-minute window succeeds, the 11th is 429", async () => {
    const left = () => 300_000 - (Date.now() % 300_000);
    if (left() < 45_000) await new Promise((r) => setTimeout(r, left() + 1000));
    const bucket = `document-pdf-export:${createHmac("sha256", env.RATE_LIMIT_SECRET || env.CRON_SECRET || "dtm-rate-limit").update(`user:${USERS.staff.id}`).digest("hex").slice(0, 32)}`;
    const used = Number(sql(`select coalesce(max(hits), 0) from public.api_rate_limits where bucket = '${bucket}' and window_start = to_timestamp(floor(extract(epoch from now()) / 300) * 300)`));
    const statuses = [];
    for (let i = used; i < 11; i++) {
      const r = await exportDocs(staff, PA, [i % 2 ? ctx.webp : ctx.pdf]);
      statuses.push(r.status);
      if (r.status === 200) expectPdf(r);
    }
    const last = statuses.pop();
    assert(statuses.every((s) => s === 200), `before the limit: ${statuses.join(",")}`);
    assert(last === 429, `11th status ${last}`);
    return `${used} already used in this window; then ${statuses.length} × 200 and 429`;
  });
  // Concurrent requests share the budget one document at a time, so the last
  // pair may both be refused part-way (their units are forfeited): 4 or 5 of
  // the 6 succeed, never more than 100 documents in total.
  await step("limits", "doctor: 3 concurrent pairs of 20-document exports → at most 100 documents released", async () => {
    const statuses = [];
    for (let i = 0; i < 3; i++) {
      const pair = await Promise.all([exportDocs(ctx.doctor.api, PA, ctx.bulk), exportDocs(ctx.doctor.api, PA, ctx.bulk)]);
      for (const r of pair) {
        statuses.push(r.status);
        if (r.status === 200) expectPdf(r);
      }
    }
    const ok = statuses.filter((s) => s === 200).length;
    const late = await exportDocs(ctx.doctor.api, PA, [ctx.pdf]);
    assert(ok * 20 <= 100 && ok >= 4, `statuses ${statuses.join(",")}`);
    assert(late.status === 429, `after budget: ${late.status}`);
    return `statuses ${statuses.join(",")}; then 1 document → ${late.status}`;
  });
  await step("limits", "direct: 12 concurrent consumers of 20 against consume_rate_limit grant exactly 100", async () => {
    const bucket = `e2e-budget-${randomUUID()}`;
    const one = () =>
      fetch(`${SUPA}/rest/v1/rpc/consume_rate_limit`, {
        method: "POST",
        headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json" },
        body: JSON.stringify({ p_bucket: bucket, p_limit: 100, p_window_seconds: 3600 }),
      }).then((r) => r.json());
    const consumer = async () => { let n = 0; for (let i = 0; i < 20; i++) { if ((await one()) !== true) break; n++; } return n; };
    const granted = (await Promise.all(Array.from({ length: 12 }, consumer))).reduce((a, b) => a + b, 0);
    return granted === 100 || `granted ${granted}`;
  });

  // ── Audit evidence ────────────────────────────────────────────────────────
  await step("audit", "outbox drained into the chain by the cron route", async () => {
    const r = await fetch(`${APP}/api/v1/internal/drain-audit-outbox`, { headers: { Authorization: `Bearer ${env.CRON_SECRET}` } });
    const left = Number(sql("select count(*) from public.audit_log_outbox where processed_at is null and dead_lettered_at is null"));
    return (r.ok && left === 0) || `drain ${r.status}, ${left} left`;
  });
  await step("audit", "one document_download row per released PDF, sha256 matching the response", async () => {
    const rows = sql(`select metadata_json->>'sha256' from public.audit_logs where action='document_download' and created_at >= '${t0}'`).split("\n").filter(Boolean);
    const missing = responses.filter((h) => !rows.includes(h));
    assert(rows.length === responses.length && missing.length === 0, `rows ${rows.length}, downloads ${responses.length}, missing ${missing.length}`);
    return `${rows.length} rows = ${responses.length} downloads`;
  });
  await step("audit", "audit chain verifies (scripts/verify-audit-chain.mjs)", async () => {
    const out = execFileSync("node", ["scripts/verify-audit-chain.mjs"], {
      encoding: "utf8",
      env: { ...process.env, NEXT_PUBLIC_SUPABASE_URL: SUPA, SUPABASE_SERVICE_ROLE_KEY: SERVICE },
    });
    return out.trim().split("\n").slice(-1)[0];
  });

  // ── No duplicates, sources untouched ──────────────────────────────────────
  await step("storage", "no new Storage objects beyond the uploaded fixtures; sources byte-identical", async () => {
    const after = Number(sql("select count(*) from storage.objects where bucket_id='patient-documents'"));
    assert(after === storageBefore + created.length, `objects ${storageBefore} + ${created.length} ≠ ${after}`);
    for (const d of created) {
      const r = await fetch(`${SUPA}/storage/v1/object/patient-documents/${d.key}`, { headers: { Authorization: `Bearer ${SERVICE}`, apikey: SERVICE } });
      assert(sha256(Buffer.from(await r.arrayBuffer())) === d.sha, `${d.key} changed`);
    }
    return `${after} objects; ${created.length} sources unchanged`;
  });
} finally {
  while (restore.length) sql(restore.pop());
  await browser.close();
  const pass = results.filter((r) => r.result === "PASS").length;
  writeFileSync(join(EV, "pdf-export-e2e.json"), JSON.stringify({ app: APP, ran_at: new Date().toISOString(), pass, fail: results.length - pass, results }, null, 2));
  console.log(`\n${pass}/${results.length} PASS`);
  process.exitCode = pass === results.length ? 0 : 1;
}
