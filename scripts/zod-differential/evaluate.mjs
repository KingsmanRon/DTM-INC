// Evaluates a fixed, deterministic set of inputs against the validation
// schemas of one source tree and prints the outcomes as JSON. run.mjs calls it
// twice, once on the zod 3 tree and once on the zod 4 tree, then compares.
//
//   ZD_ROOT=<tree root> npx tsx scripts/zod-differential/evaluate.mjs > out.json
//
// Synthetic data only.
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { existsSync } from "node:fs";

const root = process.env.ZD_ROOT;
if (!root) throw new Error("ZD_ROOT is required");
const zodOf = createRequire(join(root, "package.json"));
const { z } = zodOf("zod");
const major = Number(String(zodOf("zod/package.json").version).split(".")[0]);

export const MODULES = {
  patient: "src/lib/validation/patient.ts",
  booking: "src/lib/validation/booking.ts",
  billing: "src/lib/validation/billing.ts",
  accessReferrals: "src/lib/validation/access-referrals.ts",
  delivery: "src/lib/integrations/access/delivery.ts",
  referrals: "src/lib/referrals/schema.ts",
  ink: "src/lib/clinical-notes/ink.ts",
};

const mods = {};
for (const [k, p] of Object.entries(MODULES)) mods[k] = await import(pathToFileURL(join(root, p)).href);

const isSchema = (v) => v && typeof v === "object" && typeof v.safeParse === "function";
const schemas = [];
for (const [m, exp] of Object.entries(mods)) {
  for (const [name, v] of Object.entries(exp)) if (isSchema(v)) schemas.push([`${m}.${name}`, v]);
}
schemas.sort((a, b) => (a[0] < b[0] ? -1 : 1));

function stable(v) {
  if (v === undefined) return "undefined";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
}
function outcome(schema, input) {
  const r = schema.safeParse(input);
  if (r.success) return { ok: true, data: stable(r.data) };
  return {
    ok: false,
    issues: r.error.issues
      .map((i) => ({ path: i.path.map(String).join("."), message: i.message }))
      .sort((a, b) => (a.path + a.message < b.path + b.message ? -1 : 1)),
  };
}

// ── Fixtures ────────────────────────────────────────────────────────────────
const adult = {
  section_a: {
    hospital: "Nkanyezi Private Hospital", is_minor: false, title: "Mr", first_names: "Test", surname: "Patient",
    id_type: "sa_id", id_number: "8001015009087", email: "", phone: "+27821234567", address: "1 Test Street, Sebokeng",
  },
  section_b: {
    same_as_patient: true, title: "Mr", first_names: "Test", surname: "Patient", id_number: "8001015009087",
    date_of_birth: "1980-01-01", marital_status: "single", email: "", phone: "+27821234567",
    home_address: "1 Test Street, Sebokeng", spouse_partner_phone: "", spouse_partner_work_phone: "", employer_name: "",
    occupation: "", work_address: "", work_phone: "",
  },
  section_c: {
    same_as_responsible: false, main_member_name: "", medical_aid_name: "", membership_number: "", plan: "",
    other_plan_detail: "", is_private_payer: true,
  },
  section_d: { name: "Spouse Person", relationship: "Spouse", address: "", email: "", phone: "+27821234568" },
  section_e: { referrer_type: "self", referrer_name: "", referrer_phone: "", referral_notes: "" },
  dependants: [{ name: "Child One", sex: "f", date_of_birth: "2015-06-15", dependant_code: "01", allergies: "" }],
  consent: {
    consent_text_version: "1.0.0", consent_text_hash: "a".repeat(64), consent_summary_version: "cards-v1",
    signature_type: "typed_name", signature_value: "Test Patient", patient_present_attestation: true,
  },
};
const medicalAid = {
  ...adult,
  section_c: {
    same_as_responsible: true, main_member_name: "Test Patient", medical_aid_name: "Discovery",
    membership_number: "123456789", plan: "Classic", other_plan_detail: "", is_private_payer: false,
  },
};
const RFC = "6f1c2b0e-9a4d-4c3e-8b7a-1d2e3f4a5b6c";
const delivery = {
  schema_version: "access-referral-delivery.v1",
  execution_id: RFC, correlation_id: RFC, access_tenant_id: RFC, data_mode: "SYNTHETIC",
  referral: {
    case_reference: "REF-0A1B2C3D", referral_id: RFC, received_at: "2026-12-08T09:00:00+02:00",
    patient: { given_name: "Synthetic", family_name: "Person", date_of_birth: "1990-02-03", identifier: "P1000001" },
    referrer: { name: "Dr Test" }, reason: "Synthetic reason", requested_service: "ORTHO_CONSULT",
    referral_date: "2026-12-07", funding: { type: "SELF_PAY" }, documents_held: [],
  },
};

// Identifiers: RFC 9562 v4, other versions, nil/max, and shapes that the old
// permissive check accepted (version or variant nibble outside RFC 9562).
const IDS = [
  RFC, RFC.toUpperCase(), "00000000-0000-0000-0000-000000000000", "ffffffff-ffff-ffff-ffff-ffffffffffff",
  "11111111-1111-1111-1111-111111111111", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "c9322dab-476b-4065-9bf7-011ec980185d",
  "1b4e28ba-2fa1-11d2-883f-0016d3cca427", "01890a5d-ac96-774b-bcce-b302099a8057", "6f1c2b0e-9a4d-0c3e-8b7a-1d2e3f4a5b6c",
  "6f1c2b0e-9a4d-4c3e-cb7a-1d2e3f4a5b6c", "{6f1c2b0e-9a4d-4c3e-8b7a-1d2e3f4a5b6c}", "6f1c2b0e9a4d4c3e8b7a1d2e3f4a5b6c",
  "6f1c2b0e-9a4d-4c3e-8b7a-1d2e3f4a5b6", "zz1c2b0e-9a4d-4c3e-8b7a-1d2e3f4a5b6c", "", " " + RFC,
];
const EMAILS = [
  "a@b.co", "first.last@example.co.za", "user+tag@example.com", "UPPER@EXAMPLE.COM", "a@b", "a@@b.co", "a b@c.co",
  "@example.com", "user@", "user@-example.com", "user@example..com", "ünïcode@example.com", "user@xn--d1acufc.xn--p1ai",
  "x".repeat(65) + "@example.com",
];
const DATETIMES = [
  "2026-12-08T09:00:00+02:00", "2026-12-08T09:00:00Z", "2026-12-08T09:00:00", "2026-12-08T09:00:00.123+02:00",
  "2026-12-08 09:00:00+02:00", "2026-12-08T09:00+02:00", "2026-13-08T09:00:00Z", "2026-12-08T09:00:00+0200",
];
const POOL = [
  undefined, null, "", " ", "x", "  padded  ", "x".repeat(300), 0, 1, -1, 1.5, 1e9, Number.NaN, true, false, [], {},
  "2026-12-08", "2026-02-30", "1980-01-01", "08:30", "25:00", "+27821234567", "0821234567", "0111234567", "+263771234567",
  "8001015009087", "8001015009088", "P1000002", "REF-0A1B2C3D", "a".repeat(64), "A".repeat(43), "routine", "gp", "self",
  "medical_aid", "Mr", "typed_name", "release", "requeue", "application/pdf", "SYNTHETIC", "2026-12",
  ...IDS.slice(0, 6), ...EMAILS.slice(0, 4), ...DATETIMES,
];

// ── Cases ───────────────────────────────────────────────────────────────────
const cases = [];
const add = (id, run) => cases.push({ id, run });
const clone = (v) => JSON.parse(JSON.stringify(v));
function leaves(obj, prefix = []) {
  const out = [];
  for (const [k, v] of Object.entries(obj)) {
    const p = [...prefix, k];
    if (v && typeof v === "object" && !Array.isArray(v)) out.push(...leaves(v, p));
    else if (Array.isArray(v) && v.length && typeof v[0] === "object") v.forEach((x, i) => out.push(...leaves(x, [...p, i])));
    else out.push(p);
  }
  return out;
}
function setAt(obj, path, value, del = false) {
  const o = clone(obj);
  let cur = o;
  for (const k of path.slice(0, -1)) cur = cur[k];
  if (del) delete cur[path[path.length - 1]];
  else cur[path[path.length - 1]] = value;
  return o;
}
const MUTATIONS = [
  ["delete", undefined, true], ["null", null], ["empty", ""], ["zero", 0], ["true", true], ["array", []],
  ["padded", "  Padded Value  "], ["long", "y".repeat(500)],
];
const S = Object.fromEntries(schemas);

for (const [label, base] of [["adult", adult], ["medical_aid", medicalAid]]) {
  add(`onboarding.${label}.base`, () => outcome(S["patient.OnboardingPayload"], base));
  for (const path of leaves(base)) {
    for (const [m, v, del] of MUTATIONS) {
      add(`onboarding.${label}.${path.join(".")}.${m}`, () => outcome(S["patient.OnboardingPayload"], setAt(base, path, v, del)));
    }
  }
}
for (const path of leaves(delivery)) {
  for (const [m, v, del] of MUTATIONS) {
    add(`delivery.${path.join(".")}.${m}`, () => outcome(S["delivery.DeliveryRequest"], setAt(delivery, path, v, del)));
  }
}
for (const [name, schema] of schemas) {
  POOL.forEach((v, i) => add(`pool.${name}.${i}`, () => outcome(schema, v)));
}

// Identifier fields, one by one, with every identifier shape.
const ID_FIELDS = [
  ["accessReferrals.AcceptAccessReferralPayload", (id) => ({ patient_id: id, referrer_type: "gp" })],
  ["billing.StageBatchPayload", (id) => ({ hospital: "Nkanyezi Private Hospital", month: "2026-12", patient_ids: [id] })],
  ["booking.ClosurePayload", (id) => ({ startsOn: "2026-12-24", endsOn: "2026-12-26", locationId: id, reason: "Holiday" })],
  ["referrals.LinkPayload", (id) => ({ patientId: id })],
  ["delivery.DeliveryRequest", (id) => ({ ...delivery, execution_id: id })],
  ["delivery.DeliveryRequest", (id) => ({ ...delivery, correlation_id: id })],
  ["delivery.DeliveryRequest", (id) => ({ ...delivery, access_tenant_id: id })],
  ["delivery.DeliveryRequest", (id) => ({ ...delivery, referral: { ...delivery.referral, referral_id: id } })],
  ["booking.CampaignPayload", (id) => ({ audience: "appointments_in_closure", closureId: id, message: "Closed", dryRun: true })],
  ["referrals.FinalizeUploadPayload", (id) => ({ intentId: id, storageKey: "referrals/x/y" })],
  ["referrals.IntakeUploadPayload", (id) => ({ token: "A".repeat(43), referralId: id, filename: "a.pdf", mime: "application/pdf", size: 10 })],
];
ID_FIELDS.forEach(([name, make], f) => IDS.forEach((id, i) => add(`id.${name}.${f}.${i}`, () => outcome(S[name], make(id)))));

// The two route-local schemas changed to z.guid() (break-glass, patient PATCH)
// and the primitives themselves.
const legacyId = major >= 4 ? z.guid() : z.string().uuid();
IDS.forEach((id, i) => add(`primitive.legacy_id.${i}`, () => outcome(legacyId, id)));
IDS.forEach((id, i) => add(`primitive.strict_id.${i}`, () => outcome(z.string().uuid(), id)));
EMAILS.forEach((e, i) => add(`primitive.email.${i}`, () => outcome(z.string().email(), e)));
// The offset date-time the application uses: its own helper where the tree has
// one (zod 4 tightened datetime({ offset: true })), zod's otherwise.
const dtPath = join(root, "src/lib/validation/datetime.ts");
const appDateTime = existsSync(dtPath)
  ? (await import(pathToFileURL(dtPath).href)).offsetDateTime()
  : z.string().datetime({ offset: true });
DATETIMES.forEach((d, i) => add(`primitive.datetime_offset.${i}`, () => outcome(appDateTime, d)));

const INK = [
  "", "{}", "not json", JSON.stringify({ version: 1, pages: [{ strokes: [[[0, 0, 0.5]]] }] }),
  JSON.stringify({ version: 1, pages: [{ strokes: [] }] }), JSON.stringify({ version: 2, pages: [] }),
  JSON.stringify({ version: 1, pages: [{ strokes: [[[0, 0, 2]]] }] }), JSON.stringify({ version: 1, pages: [{ strokes: [[[0, 0, 0.5]]], extra: 1 }] }),
];
INK.forEach((v, i) =>
  add(`ink.${i}`, () => {
    try {
      return { ok: true, data: stable(mods.ink.parseInkPayload(v)) };
    } catch (e) {
      return { ok: false, issues: [{ path: "", message: e.message }] };
    }
  })
);

const results = {};
for (const c of cases) results[c.id] = c.run();
process.stdout.write(JSON.stringify({ zod: major, schemas: schemas.map((s) => s[0]), results }));
