#!/usr/bin/env node
// Differential check of the zod 3 → 4 migration: every input in evaluate.mjs
// runs through the schemas as they were under zod 3 and as they are now under
// zod 4, and the outcomes are compared.
//
//   node scripts/zod-differential/run.mjs [old-ref]     (default old-ref: fe6e636, the last zod 3 commit)
//
// zod 3 is installed into .zod-diff/ (git-ignored) only for the run; it is not
// a project dependency, so the dependency audit is unaffected.
//
// For each case the pass/fail result and the parsed output must be equal. A
// message that differs is allowed only when the zod 3 message was zod's own
// default wording, never one the application wrote. Intended tightenings are
// listed in EXPECTED with the reason, and anything else fails the run.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const repo = process.cwd();
// The last commit on zod 3 (full id, so a shallow or ambiguous checkout cannot pick another).
const oldRef = process.argv[2] ?? "fe6e636f1b54ebb700532fbe0dcb83d51d98594a";
const work = join(repo, ".zod-diff");
const oldRoot = join(work, "old");

// Intended differences: identifiers that only DTM's own tables create
// (gen_random_uuid, RFC 9562 v4) keep zod 4's stricter .uuid(). The legacy
// and external identifiers moved to z.guid() and must not differ.
const EXPECTED = [
  { prefix: "primitive.strict_id.", why: "z.string().uuid() is RFC 9562 in zod 4; legacy sites use z.guid() instead" },
  { prefix: "id.booking.CampaignPayload.", why: "closureId: practice_closures ids are gen_random_uuid (new table)" },
  { prefix: "id.referrals.FinalizeUploadPayload.", why: "intentId: referral_document_intents ids are gen_random_uuid (new table)" },
  { prefix: "id.referrals.IntakeUploadPayload.", why: "referralId on the public intake: new table, stricter input at a public boundary" },
];

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { stdio: ["ignore", "pipe", "inherit"], maxBuffer: 1 << 30, ...opts }).toString();
}

rmSync(oldRoot, { recursive: true, force: true });
mkdirSync(oldRoot, { recursive: true });
// The baseline may be missing from a checkout of a branch it was squashed
// out of; GitHub still serves it by id (it stays reachable from the PR ref).
try {
  execFileSync("git", ["cat-file", "-e", `${oldRef}^{commit}`], { stdio: "ignore" });
} catch {
  execFileSync("git", ["fetch", "--depth=1", "origin", oldRef], { stdio: "inherit" });
}
// The old source tree, exactly as committed.
const tar = execFileSync("git", ["archive", oldRef, "src"], { maxBuffer: 1 << 30 });
execFileSync("tar", ["-x", "-C", oldRoot], { input: tar });
const oldPkg = JSON.parse(sh("git", ["show", `${oldRef}:package.json`]));
const zod3 = oldPkg.dependencies.zod.replace(/^[\^~]/, "");
writeFileSync(join(oldRoot, "package.json"), JSON.stringify({ name: "zod-diff-old", private: true, type: "module" }));
writeFileSync(
  join(oldRoot, "tsconfig.json"),
  JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] }, module: "esnext", moduleResolution: "bundler" } })
);
if (!existsSync(join(oldRoot, "node_modules", "zod"))) {
  // Pin the exact version the old lockfile resolved.
  const lock = JSON.parse(sh("git", ["show", `${oldRef}:package-lock.json`]));
  const exact = lock.packages?.["node_modules/zod"]?.version ?? zod3;
  sh("npm", ["install", "--no-save", "--no-audit", "--no-fund", "--ignore-scripts", `zod@${exact}`], { cwd: oldRoot });
}

const evaluate = join(repo, "scripts", "zod-differential", "evaluate.mjs");
const tsx = join(repo, "node_modules", ".bin", "tsx");
const run = (root, cwd) =>
  JSON.parse(sh(tsx, [evaluate], { cwd, env: { ...process.env, ZD_ROOT: root, TSX_TSCONFIG_PATH: join(cwd, "tsconfig.json") } }));
const before = run(oldRoot, oldRoot);
const after = run(repo, repo);

// Messages the application wrote, from either tree's source text.
const srcText = (root) =>
  sh("git", ["ls-files", "src/lib"], { cwd: repo })
    .split("\n")
    .filter((f) => f.endsWith(".ts"))
    .map((f) => {
      try {
        return readFileSync(join(root, f), "utf8");
      } catch {
        return "";
      }
    })
    .join("\n");
const appText = srcText(oldRoot) + srcText(repo);
// An application message is one written as a string literal in the source.
const isAppMessage = (m) => [`"${m}"`, `'${m}'`, `\`${m}\``].some((q) => appText.includes(q));

const ids = Object.keys(before.results);
const missing = ids.filter((id) => !(id in after.results)).concat(Object.keys(after.results).filter((id) => !(id in before.results)));
const unexpected = [];
const expected = [];
let defaultWording = 0;
const added = [];
let identical = 0;
for (const id of ids) {
  const a = before.results[id];
  const b = after.results[id];
  if (!b) continue;
  const allowed = EXPECTED.find((e) => id.startsWith(e.prefix));
  let problem = null;
  if (a.ok !== b.ok) problem = `pass/fail ${a.ok} → ${b.ok}`;
  else if (a.ok && a.data !== b.data) problem = `parsed output ${a.data} → ${b.data}`;
  else if (!a.ok) {
    const am = a.issues.map((i) => i.message);
    const bm = b.issues.map((i) => i.message);
    const appA = am.filter(isAppMessage).sort().join("|");
    const appB = bm.filter(isAppMessage).sort().join("|");
    const lost = am.filter(isAppMessage).filter((m) => !bm.includes(m));
    if (lost.length) problem = `application messages lost ${JSON.stringify(lost)} (now ${JSON.stringify(bm)})`;
    else if (appA !== appB) {
      // Still refused, every message the application wrote is still there, and
      // zod 4 adds one of the application's messages (it runs length checks on
      // wrong-typed input, and a z.guid("…") message also covers a missing
      // value). The person sees a more specific message; nothing is accepted.
      added.push({ id, from: appA, to: appB });
      continue;
    }
    else if (am.join("|") !== bm.join("|")) {
      defaultWording++;
      continue;
    }
  }
  if (!problem) identical++;
  else if (allowed) expected.push({ id, problem, why: allowed.why });
  else unexpected.push({ id, problem });
}

const report = {
  old: `${oldRef} (zod ${before.zod})`,
  new: `working tree (zod ${after.zod})`,
  schemas: after.schemas.length,
  cases: ids.length,
  identical,
  default_wording_only: defaultWording,
  app_message_added_on_refused_input: added.length,
  expected_tightening: expected.length,
  unexpected: unexpected.length,
  case_set_mismatch: missing.length,
};
console.log(JSON.stringify(report, null, 2));
if (expected.length) {
  const byWhy = {};
  for (const e of expected) byWhy[e.why] = (byWhy[e.why] ?? 0) + 1;
  console.log("expected tightening:", JSON.stringify(byWhy, null, 2));
}
if (added.length) console.log("app message added (still refused), e.g.:", JSON.stringify(added.slice(0, 3)));
for (const u of unexpected.slice(0, 50)) console.log("UNEXPECTED", u.id, u.problem);
process.exit(unexpected.length || missing.length ? 1 : 0);
