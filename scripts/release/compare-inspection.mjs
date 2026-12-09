#!/usr/bin/env node
// Compares two runs of docs/release/prod-inspection/inspection.sql: the
// expected baseline (a local database built from this repository) and
// production. Prints every object that is missing, extra or different.
//
//   node scripts/release/compare-inspection.mjs <expected> <actual> [--json]
//
// Each side is either the psql output (one "q<TAB>json" line per query) or a
// directory of <q>.json files, as an SQL connector would save them.
//
// Exit code: 0 when the schema matches, 1 when any schema difference exists
// (q01-q14, q16, q17). Aggregate counts (q15) and the session (q00) are
// printed side by side for the record and never fail the comparison.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, basename } from "node:path";

const [expectedPath, actualPath] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const asJson = process.argv.includes("--json");
if (!expectedPath || !actualPath) {
  console.error("usage: compare-inspection.mjs <expected> <actual> [--json]");
  process.exit(2);
}

function load(path) {
  if (!existsSync(path)) throw new Error(`not found: ${path}`);
  const out = {};
  if (statSync(path).isDirectory()) {
    for (const f of readdirSync(path).filter((f) => f.endsWith(".json"))) {
      const raw = JSON.parse(readFileSync(join(path, f), "utf8"));
      // A connector may save the whole row ({q, rows}) or only rows.
      out[basename(f, ".json")] = Array.isArray(raw) ? raw : raw.rows;
    }
    return out;
  }
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0 || !line.startsWith("q")) continue;
    out[line.slice(0, tab)] = JSON.parse(line.slice(tab + 1));
  }
  return out;
}

const INFORMATIONAL = new Set(["q00_session", "q15_counts"]);
// Fields that legitimately differ between a local build and the platform.
// q01: a version marked applied by `migration repair` has no stored statements
// or name, so only which versions are recorded is compared.
const IGNORED_FIELDS = {
  q01_migration_history: ["name", "statements", "statements_md5"],
  q02_extensions: ["default_version"],
  q14_storage: ["count", "bytes", "newest"],
};

const expected = load(expectedPath);
const actual = load(actualPath);
const report = { schema_differences: 0, queries: {} };

for (const q of [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort()) {
  const a = new Map((expected[q] ?? []).map((r) => [r.k, r]));
  const b = new Map((actual[q] ?? []).map((r) => [r.k, r]));
  const entry = { missing: [], extra: [], changed: [] };
  if (!(q in actual)) entry.not_run = true;
  for (const [k, r] of a) {
    if (!b.has(k)) { entry.missing.push(k); continue; }
    const fields = [];
    for (const f of new Set([...Object.keys(r), ...Object.keys(b.get(k))])) {
      if (f === "k" || (IGNORED_FIELDS[q] ?? []).includes(f)) continue;
      if (JSON.stringify(r[f]) !== JSON.stringify(b.get(k)[f])) fields.push({ field: f, expected: r[f], actual: b.get(k)[f] });
    }
    if (fields.length) entry.changed.push({ k, fields });
  }
  for (const k of b.keys()) if (!a.has(k)) entry.extra.push(k);
  const n = entry.missing.length + entry.extra.length + entry.changed.length + (entry.not_run ? 1 : 0);
  if (!INFORMATIONAL.has(q)) report.schema_differences += n;
  report.queries[q] = { informational: INFORMATIONAL.has(q), differences: n, ...entry };
}

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
} else {
  for (const [q, e] of Object.entries(report.queries)) {
    const tag = e.informational ? "info" : e.differences ? "DIFF" : "same";
    console.log(`${tag.padEnd(4)} ${q}${e.differences ? `  (${e.differences})` : ""}`);
    if (e.not_run) console.log("     not run on the actual side");
    for (const k of e.missing) console.log(`     - missing  ${k}`);
    for (const k of e.extra) console.log(`     + extra    ${k}`);
    for (const c of e.changed) {
      for (const f of c.fields) {
        console.log(`     ~ changed  ${c.k} :: ${f.field}\n         expected ${JSON.stringify(f.expected)}\n         actual   ${JSON.stringify(f.actual)}`);
      }
    }
  }
  console.log(`\nschema differences: ${report.schema_differences}`);
}
process.exit(report.schema_differences ? 1 : 0);
