-- Synthetic data in the shape and volume of DTM production, for the local
-- migration rehearsal only. Applied to a database built from the baseline
-- migrations (0001 to 20261016071633), never to a real one.
--
-- Every name, number and identifier here is generated. SA ID numbers are
-- valid in form (date, Luhn check digit) so the date-of-birth backfill can be
-- rehearsed, but they belong to nobody.
--
-- Volumes follow the 8 December inspection: 1,741 active patients, plus
-- archived ones, ACCESS inbox history in every status, documents, notes and
-- an audit chain.

begin;

select setseed(0.1211);

-- Staff accounts (synthetic).
-- Empty strings, not nulls, in the token columns: Supabase Auth cannot load a
-- user whose token columns are null. No password: the acceptance run sets one.
insert into auth.users (instance_id, id, aud, role, email, confirmation_token, recovery_token,
                        email_change_token_new, email_change, email_change_token_current, phone_change, phone_change_token, reauthentication_token,
                        raw_app_meta_data, raw_user_meta_data, created_at, updated_at) values
  ('00000000-0000-0000-0000-000000000000', 'd0c70000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'rehearsal-doctor@example.invalid', '', '', '', '', '', '', '', '', '{"provider":"email","providers":["email"]}', '{}', now(), now()),
  ('00000000-0000-0000-0000-000000000000', 'd0c70000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'rehearsal-staff@example.invalid',  '', '', '', '', '', '', '', '', '{"provider":"email","providers":["email"]}', '{}', now(), now()),
  ('00000000-0000-0000-0000-000000000000', 'd0c70000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'rehearsal-admin@example.invalid',  '', '', '', '', '', '', '', '', '{"provider":"email","providers":["email"]}', '{}', now(), now());
insert into public.app_users (id, email, full_name, role_id, status, mfa_enabled) values
  ('d0c70000-0000-4000-8000-000000000001', 'rehearsal-doctor@example.invalid', 'Rehearsal Doctor', (select id from public.roles where name = 'doctor'), 'active', true),
  ('d0c70000-0000-4000-8000-000000000002', 'rehearsal-staff@example.invalid',  'Rehearsal Staff',  (select id from public.roles where name = 'staff'),  'active', true),
  ('d0c70000-0000-4000-8000-000000000003', 'rehearsal-admin@example.invalid',  'Rehearsal Admin',  (select id from public.roles where name = 'admin'),  'active', true);

-- Luhn check digit for a 12-digit SA ID prefix.
create function pg_temp.sa_id(p_dob date, p_seq int) returns text language plpgsql as $$
declare
  body text := to_char(p_dob, 'YYMMDD') || lpad((p_seq % 10000)::text, 4, '0') || '08';
  s int := 0; d int; i int;
begin
  for i in 1..12 loop
    d := substr(body, 13 - i, 1)::int;
    if i % 2 = 1 then d := d * 2; if d > 9 then d := d - 9; end if; end if;
    s := s + d;
  end loop;
  return body || ((10 - s % 10) % 10)::text;
end $$;

create temp table seed_patients as
select g as n,
       ('5eed0000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid as id,
       (date '1940-01-01' + (random() * 29000)::int) as dob,
       case when g % 20 = 0 then 'passport' when g % 36 = 0 then 'none_minor' else 'sa_id' end as id_type,
       (array['Nkanyezi Private Hospital', 'Fountain Private Hospital', 'Mediclinic Vereeniging Hospital', 'Midvaal Private Hospital'])[1 + g % 4] as hospital,
       (array['NKA', 'FOU', 'MED', 'MID'])[1 + g % 4] as prefix,
       case when g <= 1741 then 'active' else 'archived' end as status
  from generate_series(1, 1790) g;
-- Children: a quarter under 18 by date of birth; some flagged, some not
-- (a stale flag is what the backfill and patient_is_minor must cope with).
-- Adults are sa_id or passport (patients_identity_minor_guardrails); a
-- flagged minor may have no ID (none_minor).
update seed_patients set dob = current_date - (365 * (2 + n % 15)) - (n % 300) where n % 9 = 0;

insert into public.patients (id, file_number, hospital, title, first_names, surname, id_number, id_type, id_country,
                             phone, address, is_minor, status, archived_at, archived_by, payer_type, created_by)
select s.id,
       s.prefix || '-2026-' || lpad((800000 + s.n)::text, 6, '0'),
       s.hospital,
       (array['Mr', 'Mrs', 'Miss', 'Dr'])[1 + s.n % 4]::public.title_enum,
       'Synthetic' || s.n, 'Patient' || s.n,
       case s.id_type when 'sa_id' then pg_temp.sa_id(s.dob, s.n) when 'passport' then 'P' || lpad(s.n::text, 7, '0') end,
       s.id_type::public.id_type,
       case when s.id_type = 'passport' then 'ZW' end,
       '+2782' || lpad((1000000 + s.n)::text, 7, '0'),
       s.n || ' Synthetic Street, Sebokeng',
       s.n % 18 = 0,
       s.status::public.patient_status,
       case when s.status = 'archived' then now() end,
       case when s.status = 'archived' then 'd0c70000-0000-4000-8000-000000000002'::uuid end,
       (array['medical_aid', 'private'])[1 + s.n % 2]::public.payer_type,
       'd0c70000-0000-4000-8000-000000000002'
  from seed_patients s;

-- Referrals recorded on patients (pre-native model).
insert into public.patient_referrals (id, patient_id, referrer_type, referrer_name)
select ('5eed0001-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, id,
       (array['gp', 'specialist', 'self', 'hospital'])[1 + n % 4]::public.referrer_type, 'Dr Synthetic Referrer ' || (n % 40)
  from seed_patients where n % 3 = 0;

-- ACCESS inbox history: pending, accepted (linked) and declined; both modes.
insert into public.access_referral_inbox (
  access_execution_id, access_correlation_id, access_tenant_id, access_case_reference, access_referral_id, data_mode,
  payload_sha256, patient_given_name, patient_family_name, patient_date_of_birth, patient_identifier, referrer_name,
  reason, requested_service, funding_type, received_at, status, linked_patient_id, linked_referral_id,
  decline_reason, resolved_at, resolved_by)
select gen_random_uuid(), gen_random_uuid(), '5eed0002-0000-4000-8000-000000000001', 'REF-' || upper(lpad(to_hex(4096 + g), 8, '0')),
       gen_random_uuid(), (case when g % 5 = 0 then 'real' else 'synthetic' end)::public.access_data_mode,
       encode(sha256(('inbox' || g)::bytea), 'hex'), 'Inbox' || g, 'Referral' || g, date '1970-01-01' + g * 37,
       case when g % 2 = 0 then 'P' || lpad(g::text, 7, '0') end, 'Dr Synthetic GP ' || (g % 12),
       'Synthetic referral reason ' || g, 'GENERAL_SURGERY', 'MEDICAL_AID', now() - (g || ' hours')::interval,
       (case when g <= 80 then 'pending' when g <= 120 then 'accepted' else 'declined' end)::public.access_inbox_status,
       case when g between 81 and 120 then ('5eed0000-0000-4000-8000-' || lpad((g * 3)::text, 12, '0'))::uuid end,
       case when g between 81 and 120 then ('5eed0001-0000-4000-8000-' || lpad((g * 3)::text, 12, '0'))::uuid end,
       case when g > 120 then 'Synthetic decline reason' end,
       case when g > 80 then now() - (g || ' minutes')::interval end,
       case when g > 80 then 'd0c70000-0000-4000-8000-000000000002'::uuid end
  from generate_series(1, 140) g;

-- Document metadata (no stored bytes; the rehearsal checks rows, not objects).
insert into public.patient_documents (patient_id, category, storage_key, original_filename, mime_type, file_size, sha256_hash, uploaded_by)
select id, (array['id_copy', 'medical_aid_card', 'referral_letter', 'pathology_result'])[1 + n % 4]::public.doc_category,
       id || '/' || gen_random_uuid() || '.pdf', 'synthetic-' || n || '.pdf', 'application/pdf', 1000 + n,
       encode(sha256(('doc' || n)::bytea), 'hex'), 'd0c70000-0000-4000-8000-000000000002'
  from seed_patients where n % 3 = 1;

-- Encrypted clinical notes (synthetic ciphertext).
insert into public.patient_encryption_keys (id, patient_id, wrapped_dek, kek_id, created_at)
select ('5eed0003-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, id, gen_random_bytes(48), 'rehearsal-kek', now()
  from seed_patients where n % 5 = 0;
insert into public.clinical_notes (patient_id, author_user_id, note_date, encrypted_body, nonce, dek_id, is_finalised, finalised_at)
select id, 'd0c70000-0000-4000-8000-000000000001', current_date - n % 400, gen_random_bytes(64), gen_random_bytes(12),
       ('5eed0003-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, n % 2 = 0, case when n % 2 = 0 then now() end
  from seed_patients where n % 5 = 0;

-- An audit chain, written through the production writer.
select public.write_audit_entry_atomic('d0c70000-0000-4000-8000-000000000002', 'staff', 'patient_view', 'patient', id::text, id,
                                       '{"surface":"rehearsal"}'::jsonb, null, null, now())
  from seed_patients where n % 25 = 0;

commit;
