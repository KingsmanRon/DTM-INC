AS $function$
declare
  v_tail_hash text;
  v_entry_hash text;
  v_new_id uuid;
  v_entity_uuid uuid;
  v_row_json jsonb;
  v_created_at timestamptz;
begin
  -- Compatibility-critical: same key as legacy write_audit_entry (0030) so
  -- mixed old/new serverless instances cannot append against separate locks.
  if not pg_try_advisory_xact_lock(hashtext('dtm_audit_chain')) then
    raise exception 'audit chain lock busy' using errcode = '40001';
  end if;

  -- Database clock, sampled under the lock. Callers cannot backdate the chain;
  -- their timestamp is preserved separately in occurred_at.
  v_created_at := clock_timestamp();

  select entry_hash into v_tail_hash
    from public.audit_logs
    order by chain_position desc
    limit 1;

  if p_entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    v_entity_uuid := p_entity_id::uuid;
  else
    v_entity_uuid := null;
  end if;

  v_row_json := jsonb_build_object(
    'actor_user_id', p_actor_user_id,
    'actor_role', p_actor_role,
    'action', p_action,
    'entity_type', p_entity_type,
    'entity_id', v_entity_uuid,
    'patient_id', p_patient_id,
    'metadata_json', coalesce(p_metadata_json, '{}'::jsonb),
    'ip_address', p_ip_address,
    'user_agent', p_user_agent,
    'created_at', public.audit_iso8601_utc(v_created_at),
    'prev_hash', v_tail_hash
  );

  v_entry_hash := encode(
    digest(coalesce(v_tail_hash, '') || '|' || public.audit_canonical_json(v_row_json), 'sha256'),
    'hex'
  );

  insert into public.audit_logs (
    actor_user_id, actor_role, action, entity_type, entity_id,
    patient_id, metadata_json, ip_address, user_agent,
    created_at, occurred_at, prev_hash, entry_hash
  ) values (
    p_actor_user_id, p_actor_role, p_action, p_entity_type, v_entity_uuid,
    p_patient_id, coalesce(p_metadata_json, '{}'::jsonb), p_ip_address, p_user_agent,
    v_created_at, p_created_at, v_tail_hash, v_entry_hash
  )
  returning id into v_new_id;

  return v_new_id;
end;
$function$;

do $normalise_line_endings$
declare
  s record;
  v_body text;
begin
  for s in select * from _reconcile_fn_spec loop
    select prosrc into v_body
    from pg_proc
    where oid = to_regprocedure(s.sig);

    if md5(v_body) <> s.body_md5
       and md5(replace(v_body, chr(13), '')) = s.body_md5
    then
      execute replace(
        pg_get_functiondef(to_regprocedure(s.sig)),
        chr(13),
        ''
      );
    end if;
  end loop;
end
$normalise_line_endings$;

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
