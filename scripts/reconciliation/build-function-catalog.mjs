#!/usr/bin/env node
// Fingerprint catalogue of every version of the drifted functions that ever
// existed in this repository (every branch, every pull request head, every
// revision of every migration file). Production's functions are matched
// against it in SQL (docs/release/reconciliation/inspection-2.sql, R01), so a
// difference is classified without copying any definition out of production.
//
// Fingerprints (identical in JS and in SQL):
//   body_md5 = md5(prosrc)                                   exact body
//   norm_md5 = md5(body lower-cased, "--" comments and all whitespace removed)
//
// Usage: node scripts/reconciliation/build-function-catalog.mjs > catalog.sql
//        node scripts/reconciliation/build-function-catalog.mjs --write \
//          docs/release/reconciliation/inspection-2.template.sql docs/release/reconciliation/inspection-2.sql
// Run after `git fetch origin '+refs/heads/*:refs/remotes/origin/*'` and
// `git fetch origin '+refs/pull/*/head:refs/pr/*'` so every revision is seen.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

export const DRIFTED = [
  "allocate_file_number", "audit_canonical_json", "audit_iso8601_utc", "create_app_secret",
  "current_app_role", "documents_pending_backup", "documents_pending_backup_count",
  "enforce_clinical_note_author_is_doctor", "get_my_app_profile",
  "lease_patient_document_for_compression", "onboard_patient",
  "patient_document_compression_status_counts", "prevent_consent_record_mutation",
  "prevent_finalised_clinical_note_mutation", "read_app_secret", "release_maintenance_lock",
  "rollback_patient_document_compression", "set_updated_at", "stage_billing_export_items",
  "swap_patient_document_to_compressed", "try_acquire_maintenance_lock", "update_app_secret",
  "void_clinical_note", "write_audit_entry", "write_audit_entry_atomic",
];

const git = (...a) => execFileSync("git", a, { encoding: "utf8", maxBuffer: 1 << 28 });
const md5 = (s) => createHash("md5").update(s, "utf8").digest("hex");
export const norm = (s) => s.toLowerCase().replace(/--[^\n]*/g, "").replace(/\s+/g, "");

// Every (commit, path) under supabase/migrations that mentions a drifted function.
const fnRe = new RegExp(`function\\s+(?:public\\.)?"?(${DRIFTED.join("|")})"?\\s*\\(`, "gi");
const blobs = new Map(); // blob sha -> {path, commit, date}
const log = git("log", "--all", "--format=@%H %cs", "--name-only", "--diff-filter=AM", "--", "supabase/migrations/*.sql");
let commit = "", date = "";
for (const line of log.split("\n")) {
  if (line.startsWith("@")) { [commit, date] = line.slice(1).split(" "); continue; }
  if (!line.trim()) continue;
  let sha;
  try { sha = git("rev-parse", `${commit}:${line}`).trim(); } catch { continue; }
  const prev = blobs.get(sha);
  if (!prev || prev.date > date) blobs.set(sha, { path: line, commit: commit.slice(0, 9), date });
}

const rows = new Map(); // fn|body_md5 -> row
for (const [sha, meta] of blobs) {
  const text = git("cat-file", "-p", sha);
  fnRe.lastIndex = 0;
  let m;
  while ((m = fnRe.exec(text))) {
    const name = m[1].toLowerCase();
    // Body: the first dollar-quoted string after the header.
    const rest = text.slice(m.index);
    const q = /\bas\s+(\$[A-Za-z_]*\$)/i.exec(rest);
    if (!q) continue;
    const start = q.index + q[0].length;
    const end = rest.indexOf(q[1], start);
    if (end < 0) continue;
    const header = rest.slice(0, q.index);
    if (/;/.test(header.replace(/'[^']*'/g, ""))) continue; // not this function's body
    const body = rest.slice(start, end);
    const key = `${name}|${md5(body)}`;
    const file = meta.path.split("/").pop();
    const row = rows.get(key);
    if (!row || row.date > meta.date) {
      rows.set(key, { name, body_md5: md5(body), norm_md5: md5(norm(body)), file, commit: meta.commit, date: meta.date,
        secdef: /security\s+definer/i.test(header), search_path: (/set\s+search_path\s*(?:=|to)\s*([^\n]*)/i.exec(header) || [])[1]?.trim() ?? null });
    }
  }
}

// Which version a migration prefix leaves in place: the last definition in
// file order. "release" = every migration at HEAD; "baseline" = up to
// 20261016071633, the schema production was expected to have.
function lastDefinitions(upTo) {
  const map = new Map();
  for (const f of git("ls-files", "supabase/migrations").split("\n").filter((f) => f.endsWith(".sql")).sort()) {
    if (upTo && f.split("/").pop() > upTo) continue;
    const text = git("show", `HEAD:${f}`);
    const re = new RegExp(fnRe.source, "gi");
    let m;
    while ((m = re.exec(text))) {
      const rest = text.slice(m.index);
      const q = /\bas\s+(\$[A-Za-z_]*\$)/i.exec(rest);
      if (!q) continue;
      const end = rest.indexOf(q[1], q.index + q[0].length);
      if (end < 0 || /;/.test(rest.slice(0, q.index).replace(/'[^']*'/g, ""))) continue;
      map.set(m[1].toLowerCase(), md5(rest.slice(q.index + q[0].length, end)));
    }
  }
  return map;
}
const head = lastDefinitions(null);
const baseline = lastDefinitions("20261016071633_~");

const esc = (v) => (v === null ? "null" : `'${String(v).replace(/'/g, "''")}'`);
const out = [...rows.values()].sort((a, b) => a.name.localeCompare(b.name) || a.date.localeCompare(b.date) || a.file.localeCompare(b.file));
const lines = out.map((r) => `  (${esc(r.name)}, ${esc(r.body_md5)}, ${esc(r.norm_md5)}, ${esc(r.file)}, ${esc(r.commit)}, ${esc(r.date)}, ${baseline.get(r.name) === r.body_md5}, ${head.get(r.name) === r.body_md5})`);
const cte = `-- Generated by scripts/reconciliation/build-function-catalog.mjs: ${out.length} versions of ${new Set(out.map((r) => r.name)).size} functions\n` +
  `repo_versions(name, body_md5, norm_md5, file, commit, committed, is_baseline_version, is_release_version) as (values\n${lines.join(",\n")}\n)`;
// Attributes the expected baseline gives each drifted function (q09 of
// docs/release/prod-inspection/expected/baseline.tsv), so R01 can say which
// attribute differs: security mode, search_path setting, owner or EXECUTE.
const { readFileSync: rf } = await import("node:fs");
const q09 = rf("docs/release/prod-inspection/expected/baseline.tsv", "utf8").split("\n").find((l) => l.startsWith("q09_functions\t"));
const attrs = JSON.parse(q09.slice(q09.indexOf("\t") + 1)).filter((r) => DRIFTED.includes(r.k.slice(0, r.k.indexOf("("))));
const attrCte = `baseline_attrs(k, security_definer, config, execute, owner, definition_md5) as (values\n` +
  attrs.map((r) => `  (${esc(r.k)}, ${r.security_definer}, ${esc(r.config ? JSON.stringify(r.config) : null)}, ${esc(r.execute)}, ${esc(r.owner)}, ${esc(r.definition_md5)})`).join(",\n") + "\n)";
const [, , mode, template, target] = process.argv;
if (mode === "--write") {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const t = readFileSync(template, "utf8");
  if (!t.includes("-- @@REPO_VERSIONS@@")) throw new Error("template marker missing");
  if (!t.includes("-- @@BASELINE_ATTRS@@")) throw new Error("template marker missing");
  writeFileSync(target, t.replaceAll("-- @@REPO_VERSIONS@@", cte).replaceAll("-- @@BASELINE_ATTRS@@", attrCte));
  process.exit(0);
}
process.stdout.write(cte + "\n");
