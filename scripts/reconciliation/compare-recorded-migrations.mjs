#!/usr/bin/env node
// Which repository migration did each recorded production version apply?
// Compares the statements Supabase stored for each history row (package 2,
// R14) with every migration file in supabase/migrations, after removing case,
// "--" comments, whitespace and semicolons.
//
//   node scripts/reconciliation/compare-recorded-migrations.mjs <r14 json | inspection-2 tsv>
//
// Prints one line per recorded version: the matching file, or the closest
// files by statement overlap when nothing matches exactly.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const src = process.argv[2];
if (!src) { console.error("usage: compare-recorded-migrations.mjs <r14_migration_history.json | prod-inspection-2.tsv>"); process.exit(2); }
let rows;
const raw = readFileSync(src, "utf8");
if (src.endsWith(".tsv")) {
  const line = raw.split("\n").find((l) => l.startsWith("r14_migration_history\t"));
  rows = JSON.parse(line.slice(line.indexOf("\t") + 1));
} else {
  const j = JSON.parse(raw);
  rows = Array.isArray(j) ? j : j.rows;
}

const norm = (s) => s.toLowerCase().replace(/--[^\n]*/g, "").replace(/[\s;]+/g, "");
const dir = "supabase/migrations";
const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()
  .map((f) => ({ f, n: norm(readFileSync(join(dir, f), "utf8")) }));
const stmtSet = (stmts) => new Set(stmts.map(norm).filter(Boolean));

let unmatched = 0;
for (const r of rows) {
  const stmts = Array.isArray(r.statements) ? r.statements : [];
  const whole = norm(stmts.join("\n"));
  const exact = files.filter((x) => x.n === whole);
  if (exact.length) { console.log(`${r.version}\t${r.name ?? ""}\tSAME\t${exact.map((x) => x.f).join(",")}`); continue; }
  unmatched++;
  const mine = stmtSet(stmts);
  const scored = files.map((x) => {
    const covered = [...mine].filter((s) => x.n.includes(s)).length;
    return { f: x.f, covered };
  }).sort((a, b) => b.covered - a.covered).slice(0, 3);
  console.log(`${r.version}\t${r.name ?? ""}\tDIFFERENT\t${stmts.length} statements; closest: ${scored.map((s) => `${s.f} (${s.covered}/${mine.size} statements found)`).join("; ")}`);
}
process.exit(unmatched ? 1 : 0);
