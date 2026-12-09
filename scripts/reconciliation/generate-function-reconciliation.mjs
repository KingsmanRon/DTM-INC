#!/usr/bin/env node
// Generates supabase/migrations/20261206090200_reconcile_drifted_functions.sql
// from a LOCAL database built at the release baseline (every migration up to
// 20261016071633, before the release migrations).
//
//   node scripts/reconciliation/generate-function-reconciliation.mjs [container]
//
// The migration brings the 25 functions G0 flagged back to their baseline
// repository code, and never replaces code it does not recognise:
//   1. Before: each function must exist with the baseline signature, security
//      mode and owner, and its code must match SOME version that existed in
//      the repository (catalogue from build-function-catalog.mjs, compared
//      after removing case, comments and whitespace). Otherwise it stops:
//      production code written outside the repository must be captured first.
//   2. The baseline definitions (pg_get_functiondef of the baseline build).
//   3. After: search_path and other settings keep whichever is stricter
//      (production's when the baseline has none; the baseline's when
//      production has none; a conflict stops). EXECUTE is the intersection of
//      production's and the baseline's grantees: never wider than either.
//      Every body must then equal the baseline exactly.
//   4. Where package 2 (R01) showed production stricter than the baseline,
//      CAPTURED below adopts production's attributes for every build, so a
//      fresh database matches production.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const DB = process.argv[2] || process.env.REHEARSAL_DB_CONTAINER || "supabase_db_dtm-inc";
const OUT = "supabase/migrations/20261206090200_reconcile_drifted_functions.sql";
const md5 = (s) => createHash("md5").update(s, "utf8").digest("hex");
const psql = (sql) => execFileSync("docker", ["exec", "-i", DB, "psql", "-U", "postgres", "-X", "-At", "-v", "ON_ERROR_STOP=1"], { input: sql, encoding: "utf8", maxBuffer: 1 << 28 });

// The catalogue of every repository version (name -> normalised fingerprints).
const cat = execFileSync("node", ["scripts/reconciliation/build-function-catalog.mjs"], { encoding: "utf8", maxBuffer: 1 << 28 });
const approved = new Map();
for (const m of cat.matchAll(/\('([a-z_0-9]+)', '([0-9a-f]{32})', '([0-9a-f]{32})', '[^']*', '[^']*', '[^']*', (true|false), (true|false)\)/g)) {
  if (!approved.has(m[1])) approved.set(m[1], new Set());
  approved.get(m[1]).add(m[3]);
}
const names = [...approved.keys()].sort();

// Refuse to generate from anything but the baseline build.
const recorded = psql("select coalesce(max(version), '') from supabase_migrations.schema_migrations where version >= '20261207'").trim();
if (recorded) throw new Error(`database has release migration ${recorded}: generate from the baseline build (release migrations held out)`);

// Code fingerprints the pre-check compares with the baseline. STRICT ignores
// only comments and whitespace (letter case counts); LITERALS is every string
// literal, exactly. Together they rule out the differences a lowercase,
// whitespace-free comparison would hide (for example "T" versus "t" inside a
// to_char format). Inspection package 3 (P02) uses the same expressions.
const STRICT = (x) => `md5(regexp_replace(regexp_replace(${x}, '--[^\\n]*', '', 'g'), '\\s+', '', 'g'))`;
const LITERALS = (x) => `md5(coalesce((select string_agg(m[1], E'\\n' order by o) from regexp_matches(regexp_replace(${x}, '--[^\\n]*', '', 'g'), '(''(?:[^'']|'''')*'')', 'g') with ordinality t(m, o)), ''))`;

const rows = JSON.parse(psql(`select jsonb_agg(jsonb_build_object(
    'name', p.proname, 'sig', p.oid::regprocedure::text, 'def', pg_get_functiondef(p.oid), 'body_md5', md5(p.prosrc),
    'strict_md5', ${STRICT("p.prosrc")}, 'literals_md5', ${LITERALS("p.prosrc")},
    'secdef', p.prosecdef, 'owner', pg_get_userbyid(p.proowner), 'config', p.proconfig,
    'execute', (select jsonb_agg((case when x.grantee = 0 then 'PUBLIC' else pg_get_userbyid(x.grantee)::text end) order by 1)
                  from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x where x.privilege_type = 'EXECUTE'))
  order by p.proname)
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public' and p.proname = any (array[${names.map((n) => `'${n}'`).join(",")}])`));
const byName = new Map();
for (const r of rows) {
  if (byName.has(r.name)) throw new Error(`overloaded function ${r.name}: extend the generator`);
  byName.set(r.name, r);
}
for (const n of names) if (!byName.has(n)) throw new Error(`baseline build lacks ${n}`);

// Production attributes captured by inspection package 2 (R01, 9 December 2026)
// that are stricter than the baseline. They become the target everywhere.
const CAPTURED = {
  // Production grants EXECUTE to audit_writer and service_role only; the
  // baseline also granted authenticated. The app never calls it directly.
  write_audit_entry: { execute: ["audit_writer", "service_role"] },
  // Production pins search_path on the four document compression functions.
  lease_patient_document_for_compression: { config: ["search_path=public, pg_temp"] },
  patient_document_compression_status_counts: { config: ["search_path=public, pg_temp"] },
  rollback_patient_document_compression: { config: ["search_path=public, pg_temp"] },
  swap_patient_document_to_compressed: { config: ["search_path=public, pg_temp"] },
};
for (const n of Object.keys(CAPTURED)) if (!byName.has(n)) throw new Error(`CAPTURED names unknown function ${n}`);
const setClause = (cfg) => cfg.map((c) => {
  const [k, v] = [c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1)];
  return ` SET ${k} TO ${v.split(/,\s*/).map((x) => `'${x}'`).join(", ")}\n`;
}).join("");
for (const [n, c] of Object.entries(CAPTURED)) {
  const r = byName.get(n);
  if (c.config) {
    if (r.config) throw new Error(`${n}: baseline already has settings ${r.config}; review CAPTURED`);
    r.config = c.config;
    r.def = r.def.replace(/^AS \$function\$/m, `${setClause(c.config)}AS $function$`);
    if (!r.def.includes(setClause(c.config))) throw new Error(`${n}: could not place SET clause`);
  }
  if (c.execute) {
    const extra = c.execute.filter((g) => !r.execute.includes(g));
    if (extra.length) throw new Error(`${n}: CAPTURED would widen EXECUTE to ${extra}`);
    r.execute = c.execute;
  }
}

const lit = (s) => (s === null || s === undefined ? "null" : `'${String(s).replace(/'/g, "''")}'`);
const arr = (a) => (a && a.length ? `array[${a.map(lit).join(", ")}]::text[]` : "null::text[]");
const spec = names.map((n) => {
  const r = byName.get(n);
  return `    (${lit(r.sig)}, ${lit(r.body_md5)}, ${lit(r.strict_md5)}, ${lit(r.literals_md5)}, ${r.secdef},${lit(r.owner)}, ${arr(r.config)}, ${arr(r.execute)},\n     ${arr([...approved.get(n)].sort())})`;
}).join(",\n");

const header = `-- Reconcile the 25 functions the G0 production inspection flagged (9 December 2026).
--
-- GENERATED by scripts/reconciliation/generate-function-reconciliation.mjs from a
-- baseline build; do not edit by hand. Regenerate after any change to the
-- function catalogue or the baseline.
--
-- Production was built by pasting migrations into the SQL editor, so its
-- function fingerprints differ from the repository's. This migration:
--   1. stops, changing nothing, if any of these functions differs from the
--      baseline in anything but comments and whitespace between tokens
--      (letter case and every string literal must be identical), or has a
--      different security mode or owner: that code must be reviewed first;
--   2. re-applies the baseline definitions (bodies identical to the
--      repository's; header formatting from pg_get_functiondef);
--   3. keeps the stricter of production's and the baseline's settings
--      (search_path), and EXECUTE only for roles both grant: it never widens
--      access;
--   4. stops if any body then differs from the baseline.
-- Production's stricter attributes (package 2, R01) are the target in every
-- build: EXECUTE on write_audit_entry for audit_writer and service_role only,
-- and search_path = public, pg_temp on the four compression functions.
-- On a fresh build the bodies are already at the baseline; only the captured
-- production attributes above change.

begin;

create temporary table _reconcile_fn_spec (
  sig text primary key, body_md5 text not null, strict_md5 text not null, literals_md5 text not null,
  secdef boolean not null, owner text not null,
  config text[], grantees text[], approved_norm text[] not null
);

insert into _reconcile_fn_spec values
${spec};

create temporary table _reconcile_fn_before as
select s.sig, p.proconfig as config,
       (select array_agg((case when x.grantee = 0 then 'PUBLIC' else pg_get_userbyid(x.grantee)::text end) order by 1)
          from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x where x.privilege_type = 'EXECUTE') as grantees,
       md5(p.prosrc) <> s.body_md5 as replaced
  from _reconcile_fn_spec s join pg_proc p on p.oid = to_regprocedure(s.sig);

do $pre$
declare s record; p record; v_norm text; v_problems text[] := '{}';
begin
  for s in select * from _reconcile_fn_spec order by sig loop
    select pr.prosecdef, pg_get_userbyid(pr.proowner) as owner, pr.prosrc,
           ${STRICT("pr.prosrc")} as strict_md5, ${LITERALS("pr.prosrc")} as literals_md5
      into p from pg_proc pr where pr.oid = to_regprocedure(s.sig);
    if not found then v_problems := v_problems || format('%s: missing (signature differs?)', s.sig); continue; end if;
    v_norm := md5(regexp_replace(regexp_replace(lower(p.prosrc), '--[^\\n]*', '', 'g'), '\\s+', '', 'g'));
    if not v_norm = any (s.approved_norm) then
      v_problems := v_problems || format('%s: code not from the repository; capture it before reconciling', s.sig);
    elsif p.strict_md5 <> s.strict_md5 or p.literals_md5 <> s.literals_md5 then
      v_problems := v_problems || format('%s: differs from the baseline in letter case, a string literal or version (%s); review it before reconciling',
        s.sig, concat_ws(', ', case when p.strict_md5 <> s.strict_md5 then 'code' end, case when p.literals_md5 <> s.literals_md5 then 'literals' end));
    end if;
    if p.prosecdef is distinct from s.secdef then
      v_problems := v_problems || format('%s: security %s in this database, %s in the baseline', s.sig,
        case when p.prosecdef then 'definer' else 'invoker' end, case when s.secdef then 'definer' else 'invoker' end);
    end if;
    if p.owner is distinct from s.owner then
      v_problems := v_problems || format('%s: owner %s in this database, %s in the baseline', s.sig, p.owner, s.owner);
    end if;
  end loop;
  if cardinality(v_problems) > 0 then
    raise exception 'function reconciliation stopped, nothing changed: %', array_to_string(v_problems, '; ');
  end if;
end
$pre$;
`;

const defs = names.map((n) => `${byName.get(n).def.trimEnd()};\n`).join("\n");

const footer = `
do $post$
declare
  s record; b record; v_target text[]; v_cfg text; v_name text; v_value text; v_grantee text;
  v_problems text[] := '{}'; v_changed text[] := '{}';
begin
  for s in select * from _reconcile_fn_spec order by sig loop
    select * into b from _reconcile_fn_before where sig = s.sig;
    -- Settings: the stricter of the two; a conflict stops.
    v_target := case
      when b.config is null then s.config
      when s.config is null then b.config
      when b.config = s.config then s.config
      else null end;
    if b.config is not null and s.config is not null and b.config <> s.config then
      v_problems := v_problems || format('%s: settings %s in this database, %s in the baseline', s.sig, b.config, s.config);
      continue;
    end if;
    execute format('alter function %s reset all', s.sig);
    foreach v_cfg in array coalesce(v_target, '{}') loop
      v_name := split_part(v_cfg, '=', 1);
      v_value := substr(v_cfg, length(v_name) + 2);
      execute format('alter function %s set %I to %s', s.sig, v_name, case when v_value = '""' then '''''' else v_value end);
    end loop;
    -- EXECUTE: only roles both this database and the baseline grant.
    foreach v_grantee in array coalesce(b.grantees, '{}') loop
      execute format('revoke execute on function %s from %s', s.sig, case when v_grantee = 'PUBLIC' then 'public' else quote_ident(v_grantee) end);
    end loop;
    execute format('revoke execute on function %s from public', s.sig);
    foreach v_grantee in array coalesce(s.grantees, '{}') loop
      if v_grantee = any (coalesce(b.grantees, '{}')) then
        execute format('grant execute on function %s to %s', s.sig, case when v_grantee = 'PUBLIC' then 'public' else quote_ident(v_grantee) end);
      end if;
    end loop;
    if b.replaced or b.config is distinct from v_target
       or (select array_agg(e order by e) from unnest(b.grantees) e) is distinct from
          (select array_agg(e order by e) from unnest(s.grantees) e where e = any (b.grantees)) then
      v_changed := v_changed || s.sig;
    end if;
  end loop;
  -- Every body now equals the baseline.
  for s in select * from _reconcile_fn_spec loop
    if (select md5(prosrc) from pg_proc where oid = to_regprocedure(s.sig)) is distinct from s.body_md5 then
      v_problems := v_problems || format('%s: body still differs from the baseline', s.sig);
    end if;
  end loop;
  if cardinality(v_problems) > 0 then
    raise exception 'function reconciliation failed: %', array_to_string(v_problems, '; ');
  end if;
  raise notice 'function reconciliation: % of % functions changed%', cardinality(v_changed),
    (select count(*) from _reconcile_fn_spec), coalesce(': ' || array_to_string(v_changed, ', '), '');
end
$post$;

drop table _reconcile_fn_before;
drop table _reconcile_fn_spec;

commit;
`;

writeFileSync(OUT, header + "\n" + defs + footer);
console.log(`wrote ${OUT}: ${names.length} functions`);

// Inspection package 3, P02: the same fingerprints, read-only, so production
// can be checked before G1. Rewrites the block between the P02 markers.
const P3 = "docs/release/reconciliation/inspection-3.sql";
const p3 = readFileSync(P3, "utf8");
const p02 = `-- @@P02 BEGIN (generated by scripts/reconciliation/generate-function-reconciliation.mjs)
-- P02 Function code compared with the repository baseline.
with expected(sig, strict_md5, literals_md5) as (values
${names.map((n) => { const r = byName.get(n); return `  (${lit(r.sig)}, ${lit(r.strict_md5)}, ${lit(r.literals_md5)})`; }).join(",\n")}
)
select 'p02_function_code' as q,
       jsonb_agg(jsonb_build_object('k', e.sig,
         'ok', coalesce(p.strict_md5 = e.strict_md5 and p.literals_md5 = e.literals_md5, false),
         'code_matches', p.strict_md5 = e.strict_md5, 'literals_match', p.literals_md5 = e.literals_md5) order by e.sig) as rows
  from expected e
  left join lateral (select ${STRICT("pr.prosrc")} as strict_md5, ${LITERALS("pr.prosrc")} as literals_md5
                       from pg_proc pr where pr.oid = to_regprocedure('public.' || e.sig)) p on true;
-- @@P02 END`;
if (!/-- @@P02 BEGIN[\s\S]*?-- @@P02 END/.test(p3)) throw new Error(`${P3}: P02 markers missing`);
writeFileSync(P3, p3.replace(/-- @@P02 BEGIN[\s\S]*?-- @@P02 END/, () => p02));
console.log(`wrote ${P3}: P02 for ${names.length} functions`);
