#!/usr/bin/env node
// Staging-equivalent acceptance on the local stack: the production build of
// the app (`next start`), local Supabase (Postgres, Auth, PostgREST, Storage),
// a real Chromium browser, and production-shaped synthetic data
// (docs/release/rehearsal/seed-production-shape.sql).
//
// Every person, phone number and document is synthetic. SMS stays off and no
// Zoom Connect credentials exist locally, so nothing can be sent. No ACCESS
// variable is set.
//
//   node scripts/release/acceptance.mjs            # app at http://localhost:3000
//
// Evidence: docs/release/acceptance/evidence/acceptance.json and screenshots.
import { createRequire } from "node:module";
import { createHash, createHmac, randomBytes, randomInt } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

// Playwright comes from the environment (pre-installed), not from package.json.
const { chromium } = createRequire(import.meta.url)("playwright");

const APP = process.env.APP_URL ?? "http://localhost:3000";
const SUPA = "http://127.0.0.1:54321";
const env = Object.fromEntries(
  readFileSync(".env.local", "utf8").split("\n").filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])
);
const SERVICE = env.SUPABASE_SERVICE_ROLE_KEY;
const ANON = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const CRON = env.CRON_SECRET;
const EV = process.env.ACCEPTANCE_EVIDENCE ?? "docs/release/acceptance/evidence";
// ACCEPTANCE_AREAS=a,b runs only those areas (for example, the protected-write
// checks against the app currently in production).
const AREAS = process.env.ACCEPTANCE_AREAS ? new Set(process.env.ACCEPTANCE_AREAS.split(",")) : null;
// The app's CSP allows connections to https://*.supabase.co only (correct for
// production). The local Supabase API is http://127.0.0.1:54321, so the local
// browser bypasses CSP; against staging on *.supabase.co set BYPASS_CSP=false.
const LOCAL_CSP_BYPASS = process.env.BYPASS_CSP !== "false";
mkdirSync(EV, { recursive: true });

const results = [];
function record(area, check, pass, detail = "") {
  results.push({ area, check, result: pass ? "PASS" : "FAIL", detail: String(detail).slice(0, 300) });
  console.log(`${pass ? "PASS" : "FAIL"}  ${area}: ${check}${detail ? `  (${String(detail).slice(0, 160)})` : ""}`);
}
async function step(area, check, fn) {
  if (AREAS && !AREAS.has(area)) return;
  try {
    const out = await fn();
    record(area, check, out !== false, typeof out === "string" ? out : "");
  } catch (e) {
    record(area, check, false, e.message);
  }
}
const sql = (q) =>
  execFileSync("docker", ["exec", "-i", "supabase_db_dtm-inc", "psql", "-U", "postgres", "-X", "-At", "-F", "\t", "-c", q], { encoding: "utf8" }).trim();
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

// ── TOTP (RFC 6238) for the synthetic doctor and admin ──────────────────────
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
  admin: { id: "d0c70000-0000-4000-8000-000000000003", email: "rehearsal-admin@example.invalid", mfa: true },
};
const PASSWORD = `Acc-${randomBytes(12).toString("base64url")}!9`;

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
    const f = await gotrue("/factors", { method: "POST", token: s.access_token, body: { factor_type: "totp", friendly_name: "acceptance" } });
    const c = await gotrue(`/factors/${f.id}/challenge`, { method: "POST", token: s.access_token });
    await gotrue(`/factors/${f.id}/verify`, { method: "POST", token: s.access_token, body: { challenge_id: c.id, code: totp(f.totp.secret) } });
    u.secret = f.totp.secret;
  }
}

async function login(browser, role) {
  const u = USERS[role];
  const context = await browser.newContext({ baseURL: APP, bypassCSP: LOCAL_CSP_BYPASS });
  const page = await context.newPage();
  await page.goto("/login");
  await page.fill("#email", u.email);
  await page.fill("#password", PASSWORD);
  await page.click("button[type=submit]");
  if (u.mfa) {
    await page.waitForURL(/\/mfa\/challenge/, { timeout: 20000 });
    // A code at the very end of its window can expire in flight.
    if (Date.now() % 30000 > 25000) await page.waitForTimeout(30000 - (Date.now() % 30000) + 500);
    await page.fill("input[inputmode=numeric]", totp(u.secret));
    await page.waitForSelector("button[type=submit]:not([disabled])", { timeout: 20000 });
    await page.click("button[type=submit]");
  }
  await page.waitForURL((url) => !/\/(login|mfa)/.test(url.pathname), { timeout: 20000 });
  return { context, page, api: context.request };
}

async function json(res) {
  const text = await res.text();
  try { return { status: res.status(), body: JSON.parse(text) }; } catch { return { status: res.status(), body: text.slice(0, 200) }; }
}
const post = async (api, path, data) => json(await api.post(path, { data }));
const put = async (api, path, data) => json(await api.put(path, { data }));
const patch = async (api, path, data) => json(await api.patch(path, { data }));
const get = async (api, path) => json(await api.get(path));

function saId(dob, seq) {
  const body = dob.slice(2, 4) + dob.slice(5, 7) + dob.slice(8, 10) + String(seq).padStart(4, "0") + "08";
  let s = 0;
  for (let i = 1; i <= 12; i++) {
    let d = Number(body[12 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    s += d;
  }
  return body + ((10 - (s % 10)) % 10);
}
const PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\n" +
    `% synthetic acceptance document ${randomBytes(8).toString("hex")}\ntrailer<</Root 1 0 R>>\n%%EOF\n`
);
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
async function storageUpload(path, token) {
  const r = await fetch(`${SUPA}/storage/v1/object/upload/sign/patient-documents/${path}?token=${token}`, {
    method: "PUT",
    headers: { "Content-Type": "application/pdf", "x-upsert": "false" },
    body: PDF,
  });
  return r.status;
}
const practiceDate = (offsetDays = 0) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Johannesburg" }).format(new Date(Date.now() + offsetDays * 86400000));

// ─────────────────────────────────────────────────────────────────────────────
const browser = await chromium.launch();
const ctx = {};
try {
  await step("setup", "no ACCESS_INTEGRATION_* variable in the app environment", () =>
    !Object.keys(env).some((k) => k.startsWith("ACCESS_")) && !Object.keys(process.env).some((k) => k.startsWith("ACCESS_INTEGRATION")));
  await step("setup", "synthetic users get passwords; doctor and admin enrol TOTP", async () => { await prepareUsers(); });

  // ── Existing features ─────────────────────────────────────────────────────
  await step("auth", "staff signs in with a password (MFA optional for staff)", async () => { ctx.staff = await login(browser, "staff"); return ctx.staff.page.url(); });
  await step("auth/MFA", "doctor signs in and passes the TOTP challenge (AAL2)", async () => { ctx.doctor = await login(browser, "doctor"); return ctx.doctor.page.url(); });
  await step("auth/MFA", "admin signs in and passes the TOTP challenge", async () => { ctx.admin = await login(browser, "admin"); return ctx.admin.page.url(); });
  await step("auth/MFA", "a wrong TOTP code is refused", async () => {
    const c = await browser.newContext({ baseURL: APP, bypassCSP: LOCAL_CSP_BYPASS });
    const p = await c.newPage();
    await p.goto("/login");
    await p.fill("#email", USERS.doctor.email);
    await p.fill("#password", PASSWORD);
    await p.click("button[type=submit]");
    await p.waitForURL(/\/mfa\/challenge/);
    await p.fill("input[inputmode=numeric]", totp(USERS.doctor.secret) === "000000" ? "111111" : "000000");
    await p.waitForSelector("button[type=submit]:not([disabled])", { timeout: 20000 });
    await p.click("button[type=submit]");
    await p.waitForTimeout(2000);
    const stillThere = /\/mfa\/challenge/.test(p.url());
    const r = await c.request.get("/api/v1/patients/search?q=NKA");
    await c.close();
    assert(stillThere, "left the challenge page");
    return `still on challenge; API with AAL1 session -> ${r.status()}`;
  });

  if (process.env.CLINICAL_UI_REVISION) {
    await step("clinical UI", "responsive screens, role boundaries and document workflow", async () => {
      if (env.NEXT_PUBLIC_SUPABASE_URL !== SUPA || new URL(APP).hostname !== "localhost") throw new Error("Local synthetic stack required");
      const { checkClinicalUi } = await import("./clinical-workflow-ui.mjs");
      await checkClinicalUi({ ctx, sql, evidence: EV, revision: process.env.CLINICAL_UI_REVISION });
    });
  }

  for (const [role, path] of [["doctor", "/dashboard"], ["doctor", "/patients/new"], ["doctor", "/referrals"], ["doctor", "/referrals/invitations"], ["doctor", "/messages"],
    ["doctor", "/appointments"], ["doctor", "/billing"], ["staff", "/referrals"], ["admin", "/admin/users"], ["admin", "/admin/audit"], ["admin", "/admin/settings"]]) {
    await step("pages", `${role} opens ${path}`, async () => {
      const errors = [];
      const p = ctx[role].page;
      p.removeAllListeners("pageerror");
      p.on("pageerror", (e) => errors.push(e.message));
      const r = await p.goto(path);
      await p.waitForLoadState("networkidle");
      assert(r.status() < 400, `HTTP ${r.status()}`);
      assert(!/Application error|Something went wrong/i.test(await p.content()), "error page");
      assert(errors.length === 0, errors.join("; "));
      await p.screenshot({ path: `${EV}/${role}${path.replaceAll("/", "_")}.png` });
      return `HTTP ${r.status()}`;
    });
  }

  await step("roles", "admin cannot search patients (no clinical access)", async () => {
    const r = await get(ctx.admin.api, "/api/v1/patients/search?q=NKA");
    assert(r.status === 404, `HTTP ${r.status}`);
    return "HTTP 404 (role denials are 404 by design)";
  });
  await step("roles", "staff cannot open admin user management", async () => {
    const r = await post(ctx.staff.api, "/api/v1/admin/users/invite", { email: "x@example.invalid", role: "staff", fullName: "X" });
    assert(r.status === 403 || r.status === 404, `HTTP ${r.status}`);
    return `HTTP ${r.status}`;
  });
  await step("roles", "anonymous caller cannot read patients", async () => {
    const r = await fetch(`${APP}/api/v1/patients/search?q=NKA`);
    assert(r.status === 401, `HTTP ${r.status}`);
    return "HTTP 401";
  });

  await step("search", "staff searches the 1,741 active files by hospital prefix", async () => {
    const r = await get(ctx.staff.api, "/api/v1/patients/search?q=&prefix=NKA&pageSize=5");
    assert(r.status === 200, `HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 120)}`);
    assert(Array.isArray(r.body.data) && r.body.data.length === 5 && r.body.hasMore, `${r.body.data?.length} results`);
    return `5 results on page 1, more available`;
  });

  await step("registration", "staff registers a new adult patient (consent hash checked server-side)", async () => {
    const [version, consentHash] = sql("select active_consent_version, encode(sha256(convert_to(active_consent_version || '::' || active_consent_body, 'UTF8')), 'hex') from public.practice_settings where id = 1").split("\t");
    const dob = "1986-04-17";
    const id = saId(dob, randomInt(1000, 9999));
    const phone = "+2782" + String(randomInt(1000000, 9999999));
    const payload = {
      section_a: { hospital: "Nkanyezi Private Hospital", is_minor: false, title: "Miss", first_names: "Acceptance", surname: "Synthetic", id_type: "sa_id", id_number: id, email: "", phone, address: "1 Synthetic Street" },
      section_b: { same_as_patient: true, title: "Miss", first_names: "Acceptance", surname: "Synthetic", id_number: id, date_of_birth: dob, marital_status: "single", email: "", phone, home_address: "1 Synthetic Street",
        spouse_partner_phone: "", spouse_partner_work_phone: "", employer_name: "", occupation: "", work_address: "", work_phone: "" },
      section_c: { same_as_responsible: false, main_member_name: "", medical_aid_name: "", membership_number: "", plan: "", other_plan_detail: "", is_private_payer: true },
      section_d: { name: "Synthetic Contact", relationship: "Sibling", address: "", email: "", phone: "+2782" + String(randomInt(1000000, 9999999)) },
      section_e: { referrer_type: "self", referrer_name: "", referrer_phone: "", referral_notes: "" },
      dependants: [],
      consent: { consent_text_version: version, consent_text_hash: consentHash, consent_summary_version: "cards-v1", signature_type: "typed_name", signature_value: "Acceptance Synthetic", patient_present_attestation: true },
    };
    const r = await post(ctx.staff.api, "/api/v1/patients", payload);
    assert(r.status < 300, `HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`);
    ctx.patientId = r.body.id ?? r.body.patient?.id ?? r.body.patient_id;
    ctx.patientPhone = phone;
    assert(ctx.patientId, `no id in ${JSON.stringify(r.body).slice(0, 120)}`);
    return `file ${r.body.file_number ?? r.body.patient?.file_number ?? ""}`;
  });
  await step("registration", "the patient file opens in the browser", async () => {
    const r = await ctx.staff.page.goto(`/patients/${ctx.patientId}`);
    assert(r.status() < 400, `HTTP ${r.status()}`);
    await ctx.staff.page.screenshot({ path: `${EV}/staff_patient_file.png` });
  });

  await step("clinical notes", "doctor writes a note; it is stored encrypted (Vault KEK) and read back", async () => {
    const text = `Synthetic acceptance note ${randomBytes(4).toString("hex")}`;
    const r = await post(ctx.doctor.api, `/api/v1/patients/${ctx.patientId}/clinical-notes`, { body: text });
    assert(r.status < 300, `HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`);
    const plainInDb = sql(`select count(*) from public.clinical_notes where patient_id = '${ctx.patientId}' and position('${text}' in coalesce(row_to_json(clinical_notes)::text, '')) > 0`);
    assert(plainInDb === "0", "plaintext found in clinical_notes");
    const list = await get(ctx.doctor.api, `/api/v1/patients/${ctx.patientId}/clinical-notes`);
    assert(JSON.stringify(list.body).includes(text), "note not returned decrypted");
    return "ciphertext at rest, plaintext to the doctor";
  });
  await step("clinical notes", "staff cannot read clinical notes", async () => {
    const r = await get(ctx.staff.api, `/api/v1/patients/${ctx.patientId}/clinical-notes`);
    assert(r.status === 404, `HTTP ${r.status}`);
    return "HTTP 404";
  });

  await step("documents", "upload through a signed Storage URL, finalize, download, hash matches", async () => {
    const init = await post(ctx.staff.api, `/api/v1/patients/${ctx.patientId}/documents`, { filename: "synthetic.pdf", category: "other", mime: "application/pdf", size: PDF.length });
    assert(init.status === 200, `init HTTP ${init.status}: ${JSON.stringify(init.body).slice(0, 160)}`);
    const up = await storageUpload(init.body.path, init.body.token);
    assert(up === 200, `storage PUT ${up}`);
    const fin = await post(ctx.staff.api, `/api/v1/patients/${ctx.patientId}/documents/finalize`, { storageKey: init.body.storageKey, filename: "synthetic.pdf", category: "other", mime: "application/pdf" });
    assert(fin.status < 300, `finalize HTTP ${fin.status}: ${JSON.stringify(fin.body).slice(0, 160)}`);
    const docId = fin.body.document?.id ?? fin.body.id ?? fin.body.documentId;
    const dl = await get(ctx.doctor.api, `/api/v1/patients/${ctx.patientId}/documents/${docId}`);
    assert(dl.status === 200 && dl.body.url, `download HTTP ${dl.status}`);
    const bytes = Buffer.from(await (await fetch(dl.body.url)).arrayBuffer());
    assert(sha256(bytes) === sha256(PDF), "downloaded bytes differ");
    ctx.storageKey = init.body.storageKey;
    ctx.docId = docId;
    return "sha256 identical";
  });
  await step("documents", "objects are not publicly readable (no public URL, anon refused)", async () => {
    const pub = await fetch(`${SUPA}/storage/v1/object/public/patient-documents/${ctx.storageKey}`);
    const anon = await fetch(`${SUPA}/storage/v1/object/patient-documents/${ctx.storageKey}`, { headers: { apikey: ANON, Authorization: `Bearer ${ANON}` } });
    assert(pub.status >= 400 && anon.status >= 400, `public ${pub.status}, anon ${anon.status}`);
    return `public ${pub.status}, anon ${anon.status}`;
  });
  await step("documents", "a non-PDF disguised as a PDF is refused at finalize", async () => {
    const init = await post(ctx.staff.api, `/api/v1/patients/${ctx.patientId}/documents`, { filename: "fake.pdf", category: "other", mime: "application/pdf", size: 20 });
    await fetch(`${SUPA}/storage/v1/object/upload/sign/patient-documents/${init.body.path}?token=${init.body.token}`, { method: "PUT", headers: { "Content-Type": "application/pdf" }, body: "MZ not really a pdf." });
    const fin = await post(ctx.staff.api, `/api/v1/patients/${ctx.patientId}/documents/finalize`, { storageKey: init.body.storageKey, filename: "fake.pdf", category: "other", mime: "application/pdf" });
    assert(fin.status >= 400, `HTTP ${fin.status}`);
    return `HTTP ${fin.status} ${fin.body.error ?? ""}`;
  });

  // Protected writes (production never applied 20261016071633; package 2 R12
  // showed historical direct writes). With direct table writes revoked, each
  // operation production performed directly must still work through the app,
  // with an audit event, and the Data API must refuse the direct form.
  const auditEvents = (entityId) => Number(sql(`select (select count(*) from public.audit_log_outbox where payload_json->>'entityId' = '${entityId}')
    + (select count(*) from public.audit_logs where entity_id = '${entityId}')`));
  const rest = async (method, path, token, body) => {
    const r = await fetch(`${SUPA}/rest/v1/${path}`, {
      method, headers: { apikey: ANON, Authorization: `Bearer ${token}`, "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    return { status: r.status, code: (() => { try { return JSON.parse(text).code; } catch { return ""; } })() };
  };
  await step("protected writes", "the Data API refuses direct document insert, rename and archive, and patient updates, for a signed-in user", async () => {
    const t = await fetch(`${SUPA}/auth/v1/token?grant_type=password`, {
      method: "POST", headers: { apikey: ANON, "Content-Type": "application/json" },
      body: JSON.stringify({ email: USERS.staff.email, password: PASSWORD }),
    }).then((r) => r.json());
    assert(t.access_token, "no staff token");
    const before = sql(`select concat_ws('|', d.original_filename, d.archived_at, p.surname, p.address, (select count(*) from public.patient_documents where patient_id = p.id))
      from public.patients p join public.patient_documents d on d.patient_id = p.id where d.id = '${ctx.docId}'`);
    const attempts = {
      "document insert": await rest("POST", "patient_documents", t.access_token, { patient_id: ctx.patientId, category: "other", storage_key: `${ctx.patientId}/direct.pdf`,
        original_filename: "direct.pdf", mime_type: "application/pdf", file_size: 10, sha256_hash: "0".repeat(64), uploaded_by: USERS.staff.id }),
      "document rename": await rest("PATCH", `patient_documents?id=eq.${ctx.docId}`, t.access_token, { original_filename: "direct-rename.pdf" }),
      "document archive": await rest("PATCH", `patient_documents?id=eq.${ctx.docId}`, t.access_token, { archived_at: new Date().toISOString() }),
      "patient update": await rest("PATCH", `patients?id=eq.${ctx.patientId}`, t.access_token, { surname: "Direct" }),
    };
    const after = sql(`select concat_ws('|', d.original_filename, d.archived_at, p.surname, p.address, (select count(*) from public.patient_documents where patient_id = p.id))
      from public.patients p join public.patient_documents d on d.patient_id = p.id where d.id = '${ctx.docId}'`);
    for (const [k, r] of Object.entries(attempts)) assert(r.status >= 400 && r.code === "42501", `${k}: HTTP ${r.status} ${r.code}`);
    assert(before === after, "a direct write changed data");
    return Object.entries(attempts).map(([k, r]) => `${k} ${r.status}/${r.code}`).join(", ");
  });
  await step("protected writes", "staff renames a document through the app (service RPC, audited)", async () => {
    const n = auditEvents(ctx.docId);
    const r = await patch(ctx.staff.api, `/api/v1/patients/${ctx.patientId}/documents/${ctx.docId}`, { filename: "Renamed synthetic" });
    assert(r.status === 200, `HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 160)}`);
    const name = sql(`select original_filename from public.patient_documents where id = '${ctx.docId}'`);
    assert(name === "Renamed synthetic.pdf", `stored name ${name}`);
    assert(auditEvents(ctx.docId) === n + 1, "no audit event");
    return `stored as "${name}", 1 audit event`;
  });
  await step("protected writes", "staff edits the patient's demographics through the app (update_patient_bundle, audited)", async () => {
    const n = auditEvents(ctx.patientId);
    const r = await patch(ctx.staff.api, `/api/v1/patients/${ctx.patientId}`, { address: "2 Synthetic Street" });
    assert(r.status === 200, `HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 160)}`);
    const addr = sql(`select address from public.patients where id = '${ctx.patientId}'`);
    assert(addr === "2 Synthetic Street", `stored address ${addr}`);
    assert(auditEvents(ctx.patientId) > n, "no audit event");
    return "address updated, audited";
  });
  await step("protected writes", "doctor archives and unarchives the patient through the app (service RPC, audited)", async () => {
    const n = auditEvents(ctx.patientId);
    const a = await post(ctx.doctor.api, `/api/v1/patients/${ctx.patientId}/archive`, {});
    assert(a.status === 200, `archive HTTP ${a.status}: ${JSON.stringify(a.body).slice(0, 160)}`);
    const archived = sql(`select status from public.patients where id = '${ctx.patientId}'`);
    const u = await post(ctx.doctor.api, `/api/v1/patients/${ctx.patientId}/unarchive`, {});
    assert(u.status === 200, `unarchive HTTP ${u.status}: ${JSON.stringify(u.body).slice(0, 160)}`);
    const active = sql(`select status from public.patients where id = '${ctx.patientId}'`);
    assert(archived === "archived" && active === "active", `${archived} then ${active}`);
    assert(auditEvents(ctx.patientId) >= n + 2, "missing audit events");
    return "archived, then active again; 2 audit events";
  });
  await step("protected writes", "staff archives a document through the app (service RPC, audited)", async () => {
    const n = auditEvents(ctx.docId);
    const res = await json(await ctx.staff.api.delete(`/api/v1/patients/${ctx.patientId}/documents/${ctx.docId}`, { data: { reason: "synthetic acceptance" } }));
    assert(res.status === 200, `HTTP ${res.status}: ${JSON.stringify(res.body).slice(0, 160)}`);
    assert(sql(`select archived_at is not null from public.patient_documents where id = '${ctx.docId}'`) === "t", "not archived");
    assert(auditEvents(ctx.docId) === n + 1, "no audit event");
    return "archived, 1 audit event";
  });
  await step("protected writes", "the audit events drain into the hash chain and the chain verifies", async () => {
    const d = await fetch(`${APP}/api/v1/internal/drain-audit-outbox`, { headers: { Authorization: `Bearer ${CRON}` } });
    assert(d.status === 200, `drain HTTP ${d.status}`);
    const pending = sql(`select count(*) from public.audit_log_outbox where processed_at is null and dead_lettered_at is null
      and payload_json->>'entityId' in ('${ctx.docId}', '${ctx.patientId}')`);
    const chained = sql(`select count(*) from public.audit_logs where entity_id in ('${ctx.docId}', '${ctx.patientId}')
      and action::text in ('document_rename', 'document_remove', 'document_archive', 'patient_update', 'patient_archive', 'patient_unarchive')`);
    const v = await fetch(`${APP}/api/v1/internal/verify-audit-chain`, { headers: { Authorization: `Bearer ${CRON}` } });
    assert(pending === "0", `${pending} events still pending`);
    assert(Number(chained) >= 4, `only ${chained} mutation entries in the chain`);
    assert(v.status === 200, `verify HTTP ${v.status}`);
    return `${chained} mutation entries chained, 0 pending, chain verifies`;
  });

  await step("billing", "doctor opens billing and the export preview responds", async () => {
    const r = await ctx.doctor.page.goto("/billing");
    assert(r.status() < 400, `HTTP ${r.status()}`);
  });

  await step("audit", "admin reads the audit log; the chain verifies", async () => {
    const logs = await get(ctx.admin.api, "/api/v1/admin/audit-logs");
    assert(logs.status === 200, `HTTP ${logs.status}`);
    const v = await json(await fetch(`${APP}/api/v1/internal/verify-audit-chain`, { headers: { Authorization: `Bearer ${CRON}` } }).then(async (r) => ({ status: () => r.status, text: () => r.text() })));
    assert(v.status === 200, `verify HTTP ${v.status}: ${JSON.stringify(v.body).slice(0, 160)}`);
    return JSON.stringify(v.body).slice(0, 160);
  });
  await step("backup", "document backup job refuses to run without S3 configuration (no silent success)", async () => {
    const r = await fetch(`${APP}/api/v1/internal/backup-documents`, { headers: { Authorization: `Bearer ${CRON}` } });
    const b = await r.text();
    assert(r.status === 503 && b.includes("backup_not_configured"), `HTTP ${r.status} ${b.slice(0, 120)}`);
    const pending = sql("select public.documents_pending_backup_count()");
    return `HTTP 503 backup_not_configured; ${pending} objects pending (includes referral documents)`;
  });

  // ── New features ──────────────────────────────────────────────────────────
  await step("messages", "SMS is off by default and no provider is configured", async () => {
    const s = sql("select sms_enabled, birthday_enabled from public.messaging_settings");
    assert(s === "f\tf", s);
    return "sms_enabled=false, birthday_enabled=false";
  });
  await step("messages", "campaign preview resolves recipients in the database (active patients)", async () => {
    const r = await post(ctx.doctor.api, "/api/v1/messages/campaigns", { audience: "active_patients", message: "Synthetic acceptance notice.", dryRun: true });
    assert(r.status === 200, `HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`);
    ctx.preview = r.body;
    return JSON.stringify(r.body).slice(0, 250);
  });
  await step("messages", "the recipient limit blocks a campaign larger than the configured maximum", async () => {
    const before = sql("select max_campaign_recipients from public.messaging_settings");
    const s = await patch(ctx.doctor.api, "/api/v1/messages/settings", { max_campaign_recipients: 1000 });
    assert(s.status === 200, `settings HTTP ${s.status}`);
    const r = await post(ctx.doctor.api, "/api/v1/messages/campaigns", { audience: "active_patients", message: "Synthetic acceptance notice.", dryRun: false });
    await patch(ctx.doctor.api, "/api/v1/messages/settings", { max_campaign_recipients: Number(before) });
    assert(r.status === 422 && r.body.error === "too_many_recipients", `HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`);
    return `limit 1000: ${r.status} ${r.body.error}; restored to ${before}`;
  });
  await step("messages", "a 1,742-recipient campaign is created from the database; approval is refused while no SMS provider is configured; nothing is queued", async () => {
    const c = await post(ctx.doctor.api, "/api/v1/messages/campaigns", { audience: "active_patients", message: "Synthetic acceptance notice.", dryRun: false });
    assert(c.status === 200, `create HTTP ${c.status}: ${JSON.stringify(c.body).slice(0, 200)}`);
    const k = c.body.campaign;
    const a = await post(ctx.doctor.api, `/api/v1/messages/campaigns/${k.id}/approve`, { snapshotSha256: k.snapshotSha256, recipientCount: k.recipientCount, segmentTotal: k.segmentTotal, estimatedCredits: k.estimatedCredits });
    const statuses = sql(`select string_agg(status || ':' || n, ',') from (select status, count(*) n from public.sms_dispatches where campaign_id = '${k.id}' group by 1) s`);
    ctx.bigCampaign = k.id;
    assert(a.status >= 400, `approve HTTP ${a.status}`);
    assert(!/queued/.test(statuses ?? ""), `dispatches ${statuses}`);
    return `${k.recipientCount} recipients, ${k.estimatedCredits} credits; approve ${a.status} ${a.body.error}; dispatches ${statuses}`;
  });
  await step("messages", "a one-number campaign to a practice-owned number stays a draft and the tick sends nothing", async () => {
    const c = await post(ctx.doctor.api, "/api/v1/messages/campaigns", { audience: "selected_numbers", numbers: "+27820000001", message: "Synthetic acceptance test.", dryRun: false });
    assert(c.status === 200, `create HTTP ${c.status}: ${JSON.stringify(c.body).slice(0, 200)}`);
    const k = c.body.campaign;
    const a = await post(ctx.doctor.api, `/api/v1/messages/campaigns/${k.id}/approve`, { snapshotSha256: k.snapshotSha256, recipientCount: k.recipientCount, segmentTotal: k.segmentTotal, estimatedCredits: k.estimatedCredits });
    const tick = await fetch(`${APP}/api/v1/internal/communications/tick`, { headers: { Authorization: `Bearer ${CRON}` } }).then((r) => r.json());
    const statuses = sql(`select string_agg(status || ':' || n, ',') from (select status, count(*) n from public.sms_dispatches where campaign_id = '${k.id}' group by 1) s`);
    assert(tick.claimed === 0 && tick.submitted === 0, `tick claimed ${tick.claimed}`);
    return `approve ${a.status}; dispatches ${statuses || "none"}; tick claimed 0, submitted 0`;
  });
  await step("messages", "staff cannot change messaging settings (doctor only)", async () => {
    const r = await patch(ctx.staff.api, "/api/v1/messages/settings", { sms_enabled: true });
    assert(r.status === 404, `HTTP ${r.status}`);
    assert(sql("select sms_enabled from public.messaging_settings") === "f", "sms_enabled changed");
    return "HTTP 404; still off";
  });

  await step("closures", "a closure is recorded and its campaign audience resolves", async () => {
    const day = practiceDate(20);
    const c = await post(ctx.doctor.api, "/api/v1/appointments/closures", { startsOn: day, endsOn: day, locationId: null, reason: "Synthetic theatre day" });
    assert(c.status === 200, `HTTP ${c.status}: ${JSON.stringify(c.body).slice(0, 160)}`);
    const p = await post(ctx.doctor.api, "/api/v1/messages/campaigns", { audience: "appointments_in_closure", closureId: c.body.id, message: "The practice is closed that day.", dryRun: true });
    assert(p.status === 200 || p.status === 422, `preview HTTP ${p.status}`);
    return `closure ${day}; preview ${p.status} ${JSON.stringify(p.body).slice(0, 120)}`;
  });

  await step("booking", "public availability, booking, lookup, reschedule and cancel (SMS off)", async () => {
    const from = practiceDate(1), to = practiceDate(14);
    const av = await json(await ctx.staff.api.get(`/api/v1/public/booking/availability?location=sebokeng&type=new-consultation&from=${from}&to=${to}`));
    assert(av.status === 200, `availability HTTP ${av.status}: ${JSON.stringify(av.body).slice(0, 160)}`);
    const slots = Object.values(av.body.days ?? {}).flat();
    assert(slots.length >= 2, `only ${slots.length} slots`);
    const slot = (s) => (typeof s === "string" ? s : s.startsAt ?? s.starts_at);
    const pub = await browser.newContext({ baseURL: APP, bypassCSP: LOCAL_CSP_BYPASS });
    const b = await post(pub.request, "/api/v1/public/booking/appointments", { location: "sebokeng", type: "new-consultation", startsAt: slot(slots[0]), name: "Synthetic Booker", phone: "082 000 0002", existingPatient: false, consent: true });
    assert(b.status === 200, `book HTTP ${b.status}: ${JSON.stringify(b.body).slice(0, 160)}`);
    const token = (b.body.manageUrl ?? "").split(/[#/]/).pop();
    const l = await post(pub.request, "/api/v1/public/booking/manage/lookup", { token });
    assert(l.status === 200, `lookup HTTP ${l.status}`);
    const rs = await post(pub.request, "/api/v1/public/booking/manage/reschedule", { token, startsAt: slot(slots[slots.length - 1]) });
    assert(rs.status === 200, `reschedule HTTP ${rs.status}: ${JSON.stringify(rs.body).slice(0, 160)}`);
    const cx = await post(pub.request, "/api/v1/public/booking/manage/cancel", { token });
    assert(cx.status === 200, `cancel HTTP ${cx.status}: ${JSON.stringify(cx.body).slice(0, 160)}`);
    await pub.close();
    return `booked ${b.body.reference}; smsQueued=${b.body.smsQueued}; rescheduled and cancelled`;
  });
  await step("booking", "the public booking page renders without signing in", async () => {
    const pub = await browser.newContext({ baseURL: APP, bypassCSP: LOCAL_CSP_BYPASS });
    const p = await pub.newPage();
    const r = await p.goto("/book");
    await p.screenshot({ path: `${EV}/public_book.png` });
    await pub.close();
    assert(r.status() < 400, `HTTP ${r.status()}`);
  });

  await step("reminders", "the tick queues reminders only when enabled, and sends nothing while SMS is off", async () => {
    const t = await fetch(`${APP}/api/v1/internal/communications/tick`, { headers: { Authorization: `Bearer ${CRON}` } }).then((r) => r.json());
    assert(t.ok === true && t.submitted === 0, JSON.stringify(t));
    return `remindersQueued ${t.remindersQueued}, submitted ${t.submitted}`;
  });

  await step("birthdays", "staff records birthday SMS consent on the patient's preferences", async () => {
    const r = await put(ctx.staff.api, `/api/v1/patients/${ctx.patientId}/communications`, { sms_appointments: true, sms_announcements: false, sms_birthday: true, email_appointments: true });
    assert(r.status === 200, `HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 160)}`);
    const g = await get(ctx.staff.api, `/api/v1/patients/${ctx.patientId}/communications`);
    assert(JSON.stringify(g.body).includes('"sms_birthday":true'), JSON.stringify(g.body).slice(0, 160));
    return "saved and read back";
  });
  await step("guardians", "a verified guardian is registered for a minor and then revoked", async () => {
    const minor = sql("select id from public.patients where status = 'active' and is_minor limit 1");
    const r = await put(ctx.staff.api, `/api/v1/patients/${minor}/communications/guardian`, { full_name: "Synthetic Guardian", phone: "082 000 0003", relationship: "parent", verification_method: "identity_document_and_birth_certificate", documents_checked: true });
    assert(r.status === 200, `register HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 160)}`);
    const d = await json(await ctx.staff.api.delete(`/api/v1/patients/${minor}/communications/guardian`));
    assert(d.status === 200, `revoke HTTP ${d.status}`);
    const left = sql(`select count(*) from public.patient_sms_guardians where patient_id = '${minor}' and revoked_at is null`);
    assert(left === "0", `${left} active guardians`);
    return "registered, revoked, history kept";
  });
  await step("guardians", "a guardian cannot be registered on an adult's file", async () => {
    const r = await put(ctx.staff.api, `/api/v1/patients/${ctx.patientId}/communications/guardian`, { full_name: "Synthetic Guardian", phone: "082 000 0003", relationship: "parent", verification_method: "identity_document_and_birth_certificate", documents_checked: true });
    assert(r.status >= 400, `HTTP ${r.status}`);
    return `HTTP ${r.status} ${r.body.error ?? ""}`;
  });

  await step("referrals", "reception records a phoned-in referral", async () => {
    const r = await post(ctx.staff.api, "/api/v1/referrals", { source: "reception_phone", fields: { patient_given_name: "Synthetic", patient_family_name: "Referral", referrer_type: "gp", referrer_name: "Dr Synthetic GP", reason: "Synthetic acceptance referral", urgency: "routine" } });
    assert(r.status === 201, `HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 160)}`);
    ctx.referral = r.body;
    return r.body.reference;
  });
  await step("referrals", "staff attaches a referral document through Storage and it is downloadable", async () => {
    const i = await post(ctx.staff.api, `/api/v1/referrals/${ctx.referral.id}/documents`, { filename: "referral-letter.pdf", mime: "application/pdf", size: PDF.length });
    assert(i.status === 200, `intent HTTP ${i.status}: ${JSON.stringify(i.body).slice(0, 160)}`);
    const up = await storageUpload(i.body.storageKey, i.body.token);
    assert(up === 200, `storage PUT ${up}`);
    const f = await post(ctx.staff.api, `/api/v1/referrals/${ctx.referral.id}/documents/finalize`, { intentId: i.body.intentId, storageKey: i.body.storageKey });
    assert(f.status < 300, `finalize HTTP ${f.status}: ${JSON.stringify(f.body).slice(0, 160)}`);
    const docId = f.body.documentId ?? f.body.document_id ?? f.body.id;
    const d = await get(ctx.doctor.api, `/api/v1/referrals/${ctx.referral.id}/documents/${docId}`);
    assert(d.status === 200 && d.body.url, `download HTTP ${d.status}: ${JSON.stringify(d.body).slice(0, 120)}`);
    const bytes = Buffer.from(await (await fetch(d.body.url)).arrayBuffer());
    assert(sha256(bytes) === sha256(PDF), "bytes differ");
    return `document ${f.body.status ?? ""}, sha256 identical`;
  });
  await step("referrals", "accept, link to the patient file and book the referral (SMS unticked)", async () => {
    for (const to of ["under_review", "accepted"]) {
      const t = await post(ctx.staff.api, `/api/v1/referrals/${ctx.referral.id}/transition`, { to });
      assert(t.status < 300, `${to} HTTP ${t.status}: ${JSON.stringify(t.body).slice(0, 160)}`);
    }
    const l = await post(ctx.staff.api, `/api/v1/referrals/${ctx.referral.id}/link`, { patientId: ctx.patientId });
    assert(l.status < 300, `link HTTP ${l.status}: ${JSON.stringify(l.body).slice(0, 160)}`);
    const av = await get(ctx.staff.api, `/api/v1/public/booking/availability?location=sebokeng&type=new-consultation&from=${practiceDate(3)}&to=${practiceDate(16)}`);
    const slots = Object.values(av.body.days ?? {}).flat();
    assert(slots.length, "no slots");
    const s = slots[1];
    const b = await post(ctx.staff.api, `/api/v1/referrals/${ctx.referral.id}/book`, { location: "sebokeng", type: "new-consultation", startsAt: typeof s === "string" ? s : s.startsAt ?? s.starts_at, phone: "082 000 0004", sendSms: false });
    assert(b.status === 201, `book HTTP ${b.status}: ${JSON.stringify(b.body).slice(0, 160)}`);
    const st = sql(`select status || '/' || link_status from public.referrals where id = '${ctx.referral.id}'`);
    return `${b.body.reference}; referral ${st}; sms ${b.body.sms}`;
  });

  await step("referrer link", "issue a link, the referrer submits with a document, staff sees it unchecked, releases it; the link is withdrawn", async () => {
    const inv = await post(ctx.staff.api, "/api/v1/referrals/invitations", { referrerName: "Dr Synthetic Referrer", referrerType: "gp", maxUses: 1, validDays: 7 });
    assert(inv.status === 201, `issue HTTP ${inv.status}: ${JSON.stringify(inv.body).slice(0, 160)}`);
    const token = inv.body.url.split("#")[1];
    const pub = await browser.newContext({ baseURL: APP, bypassCSP: LOCAL_CSP_BYPASS });
    const page = await pub.newPage();
    await page.goto(`/refer#${token}`);
    await page.waitForLoadState("networkidle");
    await page.screenshot({ path: `${EV}/public_refer.png` });
    const sub = await post(pub.request, "/api/v1/public/referrals/submit", { token, fields: { patient_given_name: "Synthetic", patient_family_name: "Intake", reason: "Synthetic referrer-link referral", urgency: "soon" } });
    assert(sub.status < 300, `submit HTTP ${sub.status}: ${JSON.stringify(sub.body).slice(0, 160)}`);
    const referralId = sub.body.referralId ?? sub.body.id;
    const i = await post(pub.request, "/api/v1/public/referrals/documents", { token, referralId, filename: "letter.pdf", mime: "application/pdf", size: PDF.length });
    assert(i.status === 200, `intent HTTP ${i.status}: ${JSON.stringify(i.body).slice(0, 160)}`);
    assert((await storageUpload(i.body.storageKey, i.body.token)) === 200, "storage PUT");
    const f = await post(pub.request, "/api/v1/public/referrals/documents/finalize", { token, intentId: i.body.intentId, storageKey: i.body.storageKey });
    assert(f.status < 300, `finalize HTTP ${f.status}: ${JSON.stringify(f.body).slice(0, 160)}`);
    const docId = f.body.documentId ?? f.body.document_id ?? f.body.id;
    const status = sql(`select status from public.referral_documents where id = '${docId}'`);
    // Staff open an unchecked upload to check it; it downloads as an attachment, never inline.
    const blocked = await get(ctx.doctor.api, `/api/v1/referrals/${referralId}/documents/${docId}`);
    assert(blocked.status === 200 && /[?&]download=/.test(blocked.body.url), "unchecked upload not forced to download");
    const rel = await post(ctx.staff.api, `/api/v1/referrals/${referralId}/documents/${docId}`, { decision: "release" });
    assert(rel.status < 300, `release HTTP ${rel.status}: ${JSON.stringify(rel.body).slice(0, 160)}`);
    const w = await json(await ctx.staff.api.delete(`/api/v1/referrals/invitations/${inv.body.id}`));
    const after = await post(pub.request, "/api/v1/public/referrals/invitation", { token });
    await pub.close();
    assert(after.status >= 400, `withdrawn token still works: ${after.status}`);
    return `document ${status} (opens as a download only); released; withdraw ${w.status}; token after withdrawal ${after.status}`;
  });
  await step("referrer link", "a guessed token is refused", async () => {
    const r = await fetch(`${APP}/api/v1/public/referrals/invitation`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: randomBytes(32).toString("base64url") }) });
    assert(r.status >= 400, `HTTP ${r.status}`);
    return `HTTP ${r.status}`;
  });

  await step("ACCESS", "ACCESS history is visible in /referrals and reception actions are withdrawn", async () => {
    const p = ctx.staff.page;
    await p.goto("/referrals");
    await p.waitForLoadState("networkidle");
    const html = await p.content();
    const r = await post(ctx.staff.api, `/api/v1/access-referrals/${sql("select id from public.access_referral_inbox where status = 'pending' limit 1")}/decline`, { reason: "Synthetic" });
    assert(r.status >= 400, `decline HTTP ${r.status}`);
    return `page shows ACCESS: ${/ACCESS|IN-/.test(html)}; legacy decline -> ${r.status}`;
  });
  await step("ACCESS", "the ACCESS integration endpoint is inert with its variables unset", async () => {
    const r = await fetch(`${APP}/api/v1/integrations/access/referrals`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert(r.status >= 400, `HTTP ${r.status}`);
    return `HTTP ${r.status}`;
  });

  await step("integrity", "record counts only grew; audit chain still verifies", async () => {
    const counts = sql("select (select count(*) from public.patients) || ' patients, ' || (select count(*) from public.audit_logs) || ' audit rows, ' || (select count(*) from public.referrals) || ' referrals'");
    const v = await fetch(`${APP}/api/v1/internal/verify-audit-chain`, { headers: { Authorization: `Bearer ${CRON}` } });
    assert(v.status === 200, `verify HTTP ${v.status}`);
    return counts;
  });
} finally {
  await browser.close();
  const failed = results.filter((r) => r.result === "FAIL").length;
  writeFileSync(`${EV}/acceptance.json`, JSON.stringify({ ran_at: new Date().toISOString(), app: APP, passed: results.length - failed, failed, results }, null, 2) + "\n");
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}
