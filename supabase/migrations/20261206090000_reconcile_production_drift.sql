-- Reconcile production's out-of-repository schema changes (G0 inspection and
-- read-only package 2, 9 December 2026). docs/release/reconciliation/README.md
-- has the analysis.
--
-- Production was built by pasting migrations into the SQL editor, and some
-- changes were made there that the repository never recorded. This migration
-- makes the repository describe production, and closes the one integrity gap,
-- without rewriting anything production already has:
--
--   A. patient_documents: production's document optimisation and source
--      retention columns, their four CHECK constraints, the nullable
--      compression_status and production's pending-work index are captured.
--   B. file_number_reservations: production's column types, NOT NULL reason
--      and forced RLS are captured; the missing seq > 0 check is added.
--   C. patients_identity_minor_guardrails: production's validated definition
--      is captured.
--   D. roles: the extra SELECT policy production has is folded into the
--      baseline policy (identical effect).
--   E. patient-documents bucket: production's 25 MiB limit is captured (the
--      app still enforces 10 MB after optimisation).
--
-- Converge or stop: every item is first compared with what this database
-- has. When it already matches the captured production definition, nothing
-- happens. When it matches the repository's previous definition (a fresh
-- build), it is converted. Anything else stops the whole migration before a
-- single change, with the list of differences.
--
-- The captured definitions are production's, as package 2 reported them
-- (R03, R08, R09, R10). On production every item already matches, so this
-- migration changes nothing there except dropping the duplicate roles policy.
--
-- Not changed here, by decision (README §1): column order of
-- file_number_reservations; practice_settings.doctor_qualifications default;
-- the values in the document optimisation and retention columns; the audit
-- outbox (no event is replayed or deleted).

begin;

do $reconcile$
declare
  v_problems text[] := '{}';
  v_actions text[] := '{}';
  v_action text;
  c record;
  v_actual text;
  v_expected text;
  v_repo text;
  v_exists boolean;
  v_notnull boolean;
  v_validated boolean;
begin
  -- Canonical forms are produced by Postgres itself, on empty scratch copies
  -- of the tables, so comparisons are independent of how text was written.
  create temporary table _pd (like public.patient_documents) on commit drop;
  create temporary table _fnr (like public.file_number_reservations) on commit drop;
  create temporary table _pt (like public.patients) on commit drop;

  ----------------------------------------------------------------------------
  -- A. patient_documents columns (R03: all nullable, no default)
  ----------------------------------------------------------------------------
  for c in select * from (values
      ('upload_optimisation_status',  'text',                     false, null),
      ('upload_optimisation_version', 'text',                     false, null),
      ('source_mime_type',            'text',                     false, null),
      ('source_file_size',            'bigint',                   false, null),
      ('source_retention_status',     'text',                     false, null),
      ('source_object_checked_at',    'timestamp with time zone', false, null),
      ('source_deleted_at',           'timestamp with time zone', false, null),
      ('source_deleted_by',           'text',                     false, null),
      ('source_delete_reason',        'text',                     false, null)
    ) s(col, typ, not_null, dflt)
  loop
    -- The scratch copy gets the expected column, to canonicalise defaults
    -- and to evaluate the expected constraints.
    if not exists (select 1 from pg_attribute where attrelid = '_pd'::regclass and attname = c.col and not attisdropped) then
      execute format('alter table _pd add column %I %s', c.col, c.typ);
    end if;
    if c.dflt is not null then
      execute format('alter table _pd alter column %I set default %s', c.col, c.dflt);
    end if;
    select pg_get_expr(d.adbin, d.adrelid) into v_expected
      from pg_attribute a join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
     where a.attrelid = '_pd'::regclass and a.attname = c.col;

    select format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid), true
      into v_actual, v_notnull, v_repo, v_exists
      from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
     where a.attrelid = 'public.patient_documents'::regclass and a.attname = c.col and not a.attisdropped;
    if not found then
      v_actions := v_actions || format('alter table public.patient_documents add column %I %s%s%s', c.col, c.typ,
        case when c.dflt is not null then ' default ' || c.dflt else '' end, case when c.not_null then ' not null' else '' end);
    elsif v_actual <> c.typ or v_notnull <> c.not_null or v_repo is distinct from v_expected then
      v_problems := v_problems || format('patient_documents.%s is %s%s default %s; captured %s%s default %s',
        c.col, v_actual, case when v_notnull then ' not null' else '' end, coalesce(v_repo, 'none'),
        c.typ, case when c.not_null then ' not null' else '' end, coalesce(v_expected, 'none'));
    end if;
  end loop;

  -- compression_status: production has no default and allows NULL (R03);
  -- 2,846 production rows are NULL. The repository had NOT NULL DEFAULT
  -- 'pending' (0055), which would queue every new upload for the compression
  -- worker; production does not.
  select a.attnotnull, pg_get_expr(d.adbin, d.adrelid) into v_notnull, v_actual
    from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
   where a.attrelid = 'public.patient_documents'::regclass and a.attname = 'compression_status';
  if v_notnull is false and v_actual is null then
    null;                                                     -- already production's
  elsif v_notnull is true and v_actual = '''pending''::text' then
    v_actions := v_actions || 'alter table public.patient_documents alter column compression_status drop default'::text
                           || 'alter table public.patient_documents alter column compression_status drop not null'::text;
  else
    v_problems := v_problems || format('patient_documents.compression_status is%s default %s; captured nullable, no default',
      case when v_notnull then ' not null' else ' nullable' end, coalesce(v_actual, 'none'));
  end if;

  -- Constraints (R03; all validated in production).
  for c in select * from (values
      ('patient_documents_upload_optimisation_status_chk',
       'check (upload_optimisation_status is null or upload_optimisation_status in (''not_applicable'', ''not_needed'', ''optimised'', ''failed'', ''unknown''))'),
      ('patient_documents_source_file_size_chk',
       'check (source_file_size is null or source_file_size >= 0)'),
      ('patient_documents_source_retention_status_chk',
       'check (source_retention_status is null or source_retention_status in (''retained'', ''not_retained_at_ingest'', ''deleted'', ''missing'', ''not_applicable'', ''unknown''))'),
      ('patient_documents_deleted_source_audit_chk',
       'check (source_retention_status is distinct from ''deleted'' or (source_deleted_at is not null and nullif(btrim(source_deleted_by), '''') is not null and nullif(btrim(source_delete_reason), '''') is not null))')
    ) s(name, def)
  loop
    execute format('alter table _pd add constraint %I %s not valid', c.name, c.def);
    select replace(pg_get_constraintdef(oid), ' NOT VALID', '') into v_expected from pg_constraint where conrelid = '_pd'::regclass and conname = c.name;
    select replace(pg_get_constraintdef(oid), ' NOT VALID', ''), convalidated into v_actual, v_validated
      from pg_constraint where conrelid = 'public.patient_documents'::regclass and conname = c.name;
    if not found then
      v_actions := v_actions || format('alter table public.patient_documents add constraint %I %s not valid', c.name, c.def)
                             || format('alter table public.patient_documents validate constraint %I', c.name);
    elsif v_actual <> v_expected then
      v_problems := v_problems || format('constraint %s is %s; captured %s', c.name, v_actual, v_expected);
    elsif not v_validated then
      v_actions := v_actions || format('alter table public.patient_documents validate constraint %I', c.name);
    end if;
  end loop;

  -- Pending-work index: production's predicate also excludes archived
  -- documents (R03).
  create index _pd_expected on _pd (uploaded_at)
    where archived_at is null and compression_status in ('pending', 'failed', 'in_progress', 'uploaded', 'verified');
  create index _pd_repo on _pd (uploaded_at)
    where compression_status in ('pending', 'failed', 'in_progress', 'uploaded', 'verified');
  v_expected := regexp_replace(pg_get_indexdef('_pd_expected'::regclass), '^CREATE INDEX \S+ ON \S+ ', '');
  v_repo := regexp_replace(pg_get_indexdef('_pd_repo'::regclass), '^CREATE INDEX \S+ ON \S+ ', '');
  v_actual := regexp_replace(pg_get_indexdef(to_regclass('public.patient_documents_compression_pending_idx')), '^CREATE INDEX \S+ ON \S+ ', '');
  if v_actual is null then
    v_actions := v_actions || 'create index patient_documents_compression_pending_idx on public.patient_documents (uploaded_at) where archived_at is null and compression_status in (''pending'', ''failed'', ''in_progress'', ''uploaded'', ''verified'')'::text;
  elsif v_actual = v_expected then
    null;
  elsif v_actual = v_repo then
    v_actions := v_actions || 'drop index public.patient_documents_compression_pending_idx'::text
                           || 'create index patient_documents_compression_pending_idx on public.patient_documents (uploaded_at) where archived_at is null and compression_status in (''pending'', ''failed'', ''in_progress'', ''uploaded'', ''verified'')'::text;
  else
    v_problems := v_problems || format('index patient_documents_compression_pending_idx is %s; captured %s', v_actual, v_expected);
  end if;

  ----------------------------------------------------------------------------
  -- B. file_number_reservations (R08: integer seq, reason not null, RLS
  --    forced; 9 rows, all consumed, none with seq <= 0)
  ----------------------------------------------------------------------------
  select format_type(atttypid, atttypmod) into v_actual from pg_attribute
   where attrelid = 'public.file_number_reservations'::regclass and attname = 'seq' and not attisdropped;
  if v_actual = 'integer' then
    null;
  elsif v_actual = 'bigint' and not exists (select 1 from public.file_number_reservations) then
    v_actions := v_actions || 'alter table public.file_number_reservations alter column seq type integer'::text;
  else
    v_problems := v_problems || format('file_number_reservations.seq is %s; captured integer', coalesce(v_actual, 'missing'));
  end if;

  select attnotnull into v_notnull from pg_attribute
   where attrelid = 'public.file_number_reservations'::regclass and attname = 'reason' and not attisdropped;
  if v_notnull is null then
    v_problems := v_problems || 'file_number_reservations.reason is missing'::text;
  elsif not v_notnull then
    v_actions := v_actions || 'alter table public.file_number_reservations alter column reason set not null'::text;
  end if;

  if not (select relforcerowsecurity from pg_class where oid = 'public.file_number_reservations'::regclass) then
    v_actions := v_actions || 'alter table public.file_number_reservations force row level security'::text;
  end if;

  -- The integrity check production lacks: add it, then validate it (stops
  -- if any existing reservation has seq <= 0).
  alter table _fnr add constraint file_number_reservations_seq_positive check (seq > 0) not valid;
  select replace(pg_get_constraintdef(oid), ' NOT VALID', '') into v_expected from pg_constraint
   where conrelid = '_fnr'::regclass and conname = 'file_number_reservations_seq_positive';
  select replace(pg_get_constraintdef(oid), ' NOT VALID', ''), convalidated into v_actual, v_validated from pg_constraint
   where conrelid = 'public.file_number_reservations'::regclass and conname = 'file_number_reservations_seq_positive';
  if not found then
    v_actions := v_actions || 'alter table public.file_number_reservations add constraint file_number_reservations_seq_positive check (seq > 0) not valid'::text
                           || 'alter table public.file_number_reservations validate constraint file_number_reservations_seq_positive'::text;
  elsif v_actual <> v_expected then
    v_problems := v_problems || format('constraint file_number_reservations_seq_positive is %s', v_actual);
  elsif not v_validated then
    v_actions := v_actions || 'alter table public.file_number_reservations validate constraint file_number_reservations_seq_positive'::text;
  end if;

  ----------------------------------------------------------------------------
  -- C. patients_identity_minor_guardrails: the repository definition,
  --    validated, as production has it (R09: all 1,741 rows satisfy it)
  ----------------------------------------------------------------------------
  alter table _pt add constraint patients_identity_minor_guardrails check (
    (is_minor is false and id_type is not null and id_type::text in ('sa_id', 'passport')
      and coalesce(btrim(id_number), '') <> '' and (id_type::text <> 'passport' or coalesce(btrim(id_country), '') <> ''))
    or (is_minor is true and id_type is not null and (id_type::text = 'none_minor'
      or (id_type::text in ('sa_id', 'passport') and coalesce(btrim(id_number), '') <> ''
          and (id_type::text <> 'passport' or coalesce(btrim(id_country), '') <> ''))))) not valid;
  select replace(pg_get_constraintdef(oid), ' NOT VALID', '') into v_expected from pg_constraint
   where conrelid = '_pt'::regclass and conname = 'patients_identity_minor_guardrails';
  select replace(pg_get_constraintdef(oid), ' NOT VALID', ''), convalidated into v_actual, v_validated from pg_constraint
   where conrelid = 'public.patients'::regclass and conname = 'patients_identity_minor_guardrails';
  if not found then
    v_problems := v_problems || 'constraint patients_identity_minor_guardrails is missing'::text;
  elsif v_actual <> v_expected then
    v_problems := v_problems || format('constraint patients_identity_minor_guardrails is %s; captured %s', v_actual, v_expected);
  elsif not v_validated then
    v_actions := v_actions || 'alter table public.patients validate constraint patients_identity_minor_guardrails'::text;
  end if;

  ----------------------------------------------------------------------------
  -- D. roles: one SELECT policy for signed-in users, as in the baseline (0059)
  ----------------------------------------------------------------------------
  if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'roles' and policyname = 'roles_select_authenticated') then
    if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'roles' and policyname = 'roles_select_authenticated'
                 and cmd = 'SELECT' and permissive = 'PERMISSIVE' and roles = '{authenticated}' and qual = 'true' and with_check is null) then
      v_actions := v_actions || 'drop policy roles_select_authenticated on public.roles'::text;
    else
      v_problems := v_problems || 'policy roles.roles_select_authenticated grants more than SELECT USING (true) to authenticated; review it'::text;
    end if;
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'roles' and policyname = 'roles_read_authenticated') then
    v_actions := v_actions || 'create policy roles_read_authenticated on public.roles for select to authenticated using (true)'::text;
  end if;

  ----------------------------------------------------------------------------
  -- E. patient-documents bucket: production's 25 MiB limit and MIME list (R10)
  ----------------------------------------------------------------------------
  select file_size_limit::text, allowed_mime_types::text into v_actual, v_repo
    from storage.buckets where id = 'patient-documents';
  if not found then
    v_problems := v_problems || 'storage bucket patient-documents is missing'::text;
  else
    if v_repo is distinct from '{application/pdf,image/jpeg,image/png,image/heic,image/webp}' then
      v_problems := v_problems || format('bucket patient-documents allows %s; captured application/pdf, image/jpeg, image/png, image/heic, image/webp', coalesce(v_repo, 'any type'));
    end if;
    if v_actual = '26214400' then
      null;
    elsif v_actual = '10485760' then
      v_actions := v_actions || 'update storage.buckets set file_size_limit = 26214400 where id = ''patient-documents'''::text;
    else
      v_problems := v_problems || format('bucket patient-documents file_size_limit is %s; captured 26214400', coalesce(v_actual, 'none'));
    end if;
  end if;

  ----------------------------------------------------------------------------
  if cardinality(v_problems) > 0 then
    raise exception 'production drift reconciliation stopped, nothing changed: %', array_to_string(v_problems, '; ')
      using hint = 'This database differs from the production definitions captured by package 2 (docs/release/reconciliation). Investigate before going further.';
  end if;
  foreach v_action in array v_actions loop
    execute v_action;
  end loop;
  raise notice 'production drift reconciliation: % change(s)%', cardinality(v_actions),
    coalesce(': ' || array_to_string(v_actions, '; '), '');
end
$reconcile$;

commit;
