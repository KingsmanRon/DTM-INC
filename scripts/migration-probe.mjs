#!/usr/bin/env node
// Builds a read-only SQL query that tells, for every migration in
// supabase/migrations, whether the objects it leaves behind exist in a
// database. Use it where the migration history (supabase_migrations) does not
// match the schema, to decide which versions to mark as applied and which to
// apply, instead of replaying history blindly.
//
//   node scripts/migration-probe.mjs > /tmp/probe.sql
//   psql "$DATABASE_URL" -f /tmp/probe.sql      (or paste into the SQL editor)
//
// The query only reads the catalog (pg_class, pg_proc, pg_enum, pg_attribute,
// pg_policies, pg_trigger) and supabase_migrations. It reads no table rows.
//
// Objects are tracked to their final state: an object dropped by a later
// migration is not expected, and an object recreated later belongs to the
// migration that recreated it. Each migration is reported as
//   present  every object it leaves is there        -> mark applied (repair)
//   absent   none of its objects are there          -> apply it
//   partial  some are there                          -> investigate first
//   no_objects  nothing it creates survives on its own: data/grant-only, or
//               every object was replaced or dropped by a later migration.
//               Judge it with its neighbours (and by reading it).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = join(process.cwd(), "supabase", "migrations");
const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();

const ident = String.raw`(?:"[^"]+"|[a-zA-Z_][a-zA-Z0-9_]*)`;
const qname = String.raw`(?:(${ident})\.)?(${ident})`;
const unq = (s) => (s ?? "").replace(/^"|"$/g, "").toLowerCase();
const lit = (s) => `'${s.replace(/'/g, "''")}'`;

// Strip comments and dollar-quoted bodies so a function body that mentions
// "create table" is not read as DDL.
function strip(sql) {
  return sql
    .replace(/\$([a-zA-Z_]*)\$[\s\S]*?\$\1\$/g, "''")
    .replace(/--[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
}

const final = new Map(); // key -> { kind, schema, name, table?, owner, present }
const set = (key, v) => final.set(key, v);

for (const file of files) {
  const version = file.split("_")[0];
  const sql = strip(readFileSync(join(dir, file), "utf8"));
  const ops = [];
  const push = (re, fn) => {
    for (const m of sql.matchAll(re)) ops.push({ at: m.index, run: () => fn(m) });
  };
  push(new RegExp(String.raw`create\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?${qname}`, "gi"), (m) => {
    const schema = unq(m[1]) || "public";
    set(`rel:${schema}.${unq(m[2])}`, { kind: "table", schema, name: unq(m[2]), owner: version, present: true });
  });
  push(new RegExp(String.raw`create\s+(?:unique\s+)?index\s+(?:concurrently\s+)?(?:if\s+not\s+exists\s+)?(${ident})\s+on\s+(?:only\s+)?${qname}`, "gi"), (m) => {
    const schema = unq(m[2]) || "public";
    set(`rel:${schema}.${unq(m[1])}`, { kind: "index", schema, name: unq(m[1]), table: unq(m[3]), owner: version, present: true });
  });
  push(new RegExp(String.raw`create\s+(?:or\s+replace\s+)?view\s+${qname}`, "gi"), (m) => {
    const schema = unq(m[1]) || "public";
    set(`rel:${schema}.${unq(m[2])}`, { kind: "view", schema, name: unq(m[2]), owner: version, present: true });
  });
  push(new RegExp(String.raw`create\s+sequence\s+(?:if\s+not\s+exists\s+)?${qname}`, "gi"), (m) => {
    const schema = unq(m[1]) || "public";
    set(`rel:${schema}.${unq(m[2])}`, { kind: "sequence", schema, name: unq(m[2]), owner: version, present: true });
  });
  push(new RegExp(String.raw`create\s+(?:or\s+replace\s+)?function\s+${qname}\s*\(`, "gi"), (m) => {
    const schema = unq(m[1]) || "public";
    set(`fn:${schema}.${unq(m[2])}`, { kind: "function", schema, name: unq(m[2]), owner: version, present: true });
  });
  push(new RegExp(String.raw`create\s+type\s+${qname}\s+as\s+enum`, "gi"), (m) => {
    const schema = unq(m[1]) || "public";
    set(`type:${schema}.${unq(m[2])}`, { kind: "type", schema, name: unq(m[2]), owner: version, present: true });
  });
  push(new RegExp(String.raw`alter\s+type\s+${qname}\s+add\s+value\s+(?:if\s+not\s+exists\s+)?'([^']+)'`, "gi"), (m) => {
    const schema = unq(m[1]) || "public";
    set(`enum:${schema}.${unq(m[2])}.${m[3]}`, { kind: "enum_value", schema, name: unq(m[2]), value: m[3], owner: version, present: true });
  });
  push(new RegExp(String.raw`alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?${qname}([^;]*)`, "gi"), (m) => {
    const schema = unq(m[1]) || "public";
    const table = unq(m[2]);
    for (const c of m[3].matchAll(new RegExp(String.raw`add\s+column\s+(?:if\s+not\s+exists\s+)?(${ident})`, "gi"))) {
      set(`col:${schema}.${table}.${unq(c[1])}`, { kind: "column", schema, name: unq(c[1]), table, owner: version, present: true });
    }
    for (const c of m[3].matchAll(new RegExp(String.raw`drop\s+column\s+(?:if\s+exists\s+)?(${ident})`, "gi"))) {
      final.delete(`col:${schema}.${table}.${unq(c[1])}`);
    }
  });
  push(new RegExp(String.raw`create\s+policy\s+(${ident})\s+on\s+${qname}`, "gi"), (m) => {
    const schema = unq(m[2]) || "public";
    set(`pol:${schema}.${unq(m[3])}.${unq(m[1])}`, { kind: "policy", schema, name: unq(m[1]), table: unq(m[3]), owner: version, present: true });
  });
  push(new RegExp(String.raw`create\s+(?:or\s+replace\s+)?(?:constraint\s+)?trigger\s+(${ident})[\s\S]*?\bon\s+${qname}`, "gi"), (m) => {
    const schema = unq(m[2]) || "public";
    set(`trg:${schema}.${unq(m[3])}.${unq(m[1])}`, { kind: "trigger", schema, name: unq(m[1]), table: unq(m[3]), owner: version, present: true });
  });
  // Drops remove the expectation, whichever migration created the object.
  push(new RegExp(String.raw`drop\s+(table|view|sequence|index)\s+(?:if\s+exists\s+)?${qname}`, "gi"), (m) => {
    const schema = unq(m[2]) || "public";
    final.delete(`rel:${schema}.${unq(m[3])}`);
    // A dropped table takes its columns, indexes, policies and triggers.
    if (m[1].toLowerCase() === "table") {
      for (const [k, v] of final) if (v.schema === schema && v.table === unq(m[3])) final.delete(k);
    }
  });
  push(new RegExp(String.raw`drop\s+function\s+(?:if\s+exists\s+)?${qname}`, "gi"), (m) => {
    // Overloads share a name: dropping one signature may leave another. Only
    // forget the function if no later create brings it back (handled by order).
    final.delete(`fn:${unq(m[1]) || "public"}.${unq(m[2])}`);
  });
  push(new RegExp(String.raw`drop\s+type\s+(?:if\s+exists\s+)?${qname}`, "gi"), (m) => {
    final.delete(`type:${unq(m[1]) || "public"}.${unq(m[2])}`);
  });
  push(new RegExp(String.raw`drop\s+policy\s+(?:if\s+exists\s+)?(${ident})\s+on\s+${qname}`, "gi"), (m) => {
    final.delete(`pol:${unq(m[2]) || "public"}.${unq(m[3])}.${unq(m[1])}`);
  });
  push(new RegExp(String.raw`drop\s+trigger\s+(?:if\s+exists\s+)?(${ident})\s+on\s+${qname}`, "gi"), (m) => {
    final.delete(`trg:${unq(m[2]) || "public"}.${unq(m[3])}.${unq(m[1])}`);
  });
  push(new RegExp(String.raw`alter\s+table\s+(?:if\s+exists\s+)?${qname}\s+rename\s+to\s+(${ident})`, "gi"), (m) => {
    const schema = unq(m[1]) || "public";
    const from = final.get(`rel:${schema}.${unq(m[2])}`);
    final.delete(`rel:${schema}.${unq(m[2])}`);
    if (from) set(`rel:${schema}.${unq(m[3])}`, { ...from, name: unq(m[3]), owner: version });
  });
  ops.sort((a, b) => a.at - b.at).forEach((o) => o.run());
}
const versions = files.map((f) => f.split("_")[0]);

function check(o) {
  const s = lit(o.schema ?? "public");
  switch (o.kind) {
    case "table":
    case "view":
    case "sequence":
    case "index":
      return `to_regclass(${lit(`${o.schema}.${o.name}`)}) is not null`;
    case "function":
      return `exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = ${s} and p.proname = ${lit(o.name)})`;
    case "type":
      return `exists (select 1 from pg_type t join pg_namespace n on n.oid = t.typnamespace where n.nspname = ${s} and t.typname = ${lit(o.name)})`;
    case "enum_value":
      return `exists (select 1 from pg_enum e join pg_type t on t.oid = e.enumtypid join pg_namespace n on n.oid = t.typnamespace where n.nspname = ${s} and t.typname = ${lit(o.name)} and e.enumlabel = ${lit(o.value)})`;
    case "column":
      return `exists (select 1 from pg_attribute a where a.attrelid = to_regclass(${lit(`${o.schema}.${o.table}`)}) and a.attname = ${lit(o.name)} and not a.attisdropped)`;
    case "policy":
      return `exists (select 1 from pg_policies p where p.schemaname = ${s} and p.tablename = ${lit(o.table)} and p.policyname = ${lit(o.name)})`;
    case "trigger":
      return `exists (select 1 from pg_trigger g where g.tgrelid = to_regclass(${lit(`${o.schema}.${o.table}`)}) and g.tgname = ${lit(o.name)} and not g.tgisinternal)`;
    default:
      return "null";
  }
}

const rows = [...final.values()].filter((o) => o.kind !== "none").map((o) => {
  const label = o.kind === "none" ? "" : o.kind === "enum_value" ? `${o.name}.${o.value}` : o.table ? `${o.table}.${o.name}` : o.name;
  return `(${lit(o.owner)}, ${lit(o.kind)}, ${lit(label)}, ${check(o)})`;
});

process.stdout.write(`-- Generated by scripts/migration-probe.mjs from ${files.length} migrations. Read-only.
with expected(version, kind, object, present) as (values
  ${rows.join(",\n  ")}
),
versions(version) as (values ${versions.map((v) => `(${lit(v)})`).join(", ")}),
recorded as (
  select version from supabase_migrations.schema_migrations
)
select v.version,
       exists (select 1 from recorded r where r.version = v.version) as recorded,
       case when count(e.kind) = 0 then 'no_objects'
            when bool_and(e.present) then 'present'
            when not bool_or(e.present) then 'absent'
            else 'partial' end as state,
       count(e.kind) as objects,
       count(*) filter (where e.present) as found,
       string_agg(e.kind || ' ' || e.object, ', ' order by e.kind, e.object) filter (where not e.present) as missing
  from versions v
  left join expected e on e.version = v.version
 group by v.version
 order by v.version;
`);
