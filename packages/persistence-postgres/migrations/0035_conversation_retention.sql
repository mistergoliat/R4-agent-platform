-- ADR-070 D3: conversation retention anonymizes in place; it never deletes a protected row.
--
-- The append-only triggers accept ONE more kind of UPDATE: inside a transaction that ran
-- `set local r4.redaction = 'retention'`, and only on the content columns named here per table.
-- A content column may only become null, '[borrado]', an empty array, or a JSON object that is
-- the old object minus whole keys plus {"redacted":"retention"}. Every other column (ids, times,
-- statuses, hashes, tokens, counts) must stay byte-for-byte equal. DELETE stays refused.

alter table channel_conversation_bindings add column redacted_at timestamptz;

-- True when this UPDATE is a retention redaction of `cols` and nothing else.
create function r4_retention_redacts(old_row jsonb, new_row jsonb, cols text[]) returns boolean language plpgsql stable as $$
declare c text; o jsonb; n jsonb;
begin
  if current_setting('r4.redaction', true) is distinct from 'retention' or coalesce(cardinality(cols), 0) = 0 then return false; end if;
  if (new_row - cols) is distinct from (old_row - cols) then return false; end if;
  foreach c in array cols loop
    o := old_row -> c;
    n := new_row -> c;
    continue when n = o or n = 'null'::jsonb or n = '"[borrado]"'::jsonb or n = '[]'::jsonb
      or (jsonb_typeof(n) = 'object' and jsonb_typeof(o) = 'object' and n ->> 'redacted' = 'retention'
          and not exists (select 1 from jsonb_each(n - 'redacted') e where e.value is distinct from o -> e.key));
    return false;
  end loop;
  return true;
end $$;

-- The redacted form of a JSON object: only the `keep` keys, plus the marker.
create function r4_retention_redact(j jsonb, keep text[]) returns jsonb language sql immutable as $$
  select case when j is null then null else
    coalesce((select jsonb_object_agg(e.key, e.value) from jsonb_each(j) e where e.key = any(keep)), '{}'::jsonb) || '{"redacted":"retention"}'::jsonb end
$$;

create or replace function memory_entries_append_only() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and r4_retention_redacts(to_jsonb(old), to_jsonb(new), array['content']) then return new; end if;
  if tg_op = 'DELETE' then
    raise exception 'memory entries are append-only (entry %)', old.entry_id using errcode = '55000';
  end if;
  if old.expired_at is not null
     or (to_jsonb(new) - 'expired_at') is distinct from (to_jsonb(old) - 'expired_at') then
    raise exception 'memory entry % is immutable (only expired_at may be set, once)', old.entry_id using errcode = '55000';
  end if;
  return new;
end;
$$;

create or replace function context_snapshots_immutable() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and tg_table_name = 'context_snapshots' and r4_retention_redacts(to_jsonb(old), to_jsonb(new), array['compiled_context']) then return new; end if;
  raise exception 'context snapshots are immutable (%)', tg_table_name using errcode = '55000';
end;
$$;

create or replace function action_ledger_immutable() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and r4_retention_redacts(to_jsonb(old), to_jsonb(new), case tg_table_name
       when 'action_proposals' then array['arguments']
       when 'action_receipts' then array['result', 'error_message', 'error_details']
       when 'observations' then array['payload', 'error_message', 'error_details']
       when 'temporal_events' then array['data']
       when 'goal_transitions' then array['state']
       when 'contact_decisions' then array['text', 'template']
       when 'customer_feedback' then array['comment']
     end) then
    return new;
  end if;
  raise exception '% rows are immutable', tg_table_name using errcode = '55000';
end;
$$;

create or replace function action_executions_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and r4_retention_redacts(to_jsonb(old), to_jsonb(new), array['validated_arguments', 'trusted_context']) then return new; end if;
  if tg_op = 'DELETE' then
    raise exception 'action executions are never deleted (%)', old.execution_id using errcode = '55000';
  end if;
  if (to_jsonb(new) - 'status' - 'version' - 'updated_at') is distinct from (to_jsonb(old) - 'status' - 'version' - 'updated_at') then
    raise exception 'action command % is immutable', old.execution_id using errcode = '55000';
  end if;
  if new.status is distinct from old.status and not (
       (old.status = 'prepared' and new.status = 'executing')
    or (old.status = 'executing' and new.status in ('succeeded', 'rejected', 'failed', 'needs_reconciliation'))
    or (old.status = 'needs_reconciliation' and new.status in ('executing', 'succeeded', 'rejected', 'failed'))) then
    raise exception 'action execution % cannot go from % to %', old.execution_id, old.status, new.status using errcode = '55000';
  end if;
  return new;
end;
$$;

create or replace function action_execution_attempts_append_only() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and r4_retention_redacts(to_jsonb(old), to_jsonb(new), array['detail']) then return new; end if;
  if tg_op = 'DELETE' then
    raise exception 'action attempts are append-only (%)', old.attempt_id using errcode = '55000';
  end if;
  if old.outcome is not null
     or (to_jsonb(new) - 'finished_at' - 'outcome' - 'error_code' - 'detail') is distinct from (to_jsonb(old) - 'finished_at' - 'outcome' - 'error_code' - 'detail') then
    raise exception 'action attempt % is immutable (only its outcome may be recorded, once)', old.attempt_id using errcode = '55000';
  end if;
  return new;
end;
$$;

-- A redaction of a goal's text is not a goal transition: no history row is added.
create or replace function goals_history_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'goals are never deleted' using errcode = '55000'; end if;
  if tg_op = 'UPDATE' and r4_retention_redacts(to_jsonb(old), to_jsonb(new), array['description', 'success_criteria']) then return new; end if;
  if tg_op = 'UPDATE' then
    if old.status <> 'active' or new.status = 'active' or
      (to_jsonb(new) - 'status' - 'version' - 'updated_at') is distinct from (to_jsonb(old) - 'status' - 'version' - 'updated_at') then
      raise exception 'goal transitions only close an active goal' using errcode = '55000';
    end if;
  end if;
  insert into goal_transitions (task_id, goal_id, kind, goal_version, occurred_at, correlation_id, state)
    values (new.task_id, new.goal_id, case when tg_op = 'INSERT' then 'created' else new.status end, new.version, clock_timestamp(), new.correlation_id, to_jsonb(new));
  return new;
end; $$;

create or replace function temporal_projection_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'temporal records are retained' using errcode = '55000'; end if;
  if tg_table_name = 'human_requests' and r4_retention_redacts(to_jsonb(old), to_jsonb(new), array['payload']) then return new; end if;
  if tg_table_name = 'task_waits' and (old.status <> 'waiting' or
    (to_jsonb(new) - 'status' - 'completed_at' - 'resolution') is distinct from (to_jsonb(old) - 'status' - 'completed_at' - 'resolution')) then
    raise exception 'wait is immutable except its terminal transition' using errcode = '55000';
  end if;
  if tg_table_name = 'human_requests' and (
    (to_jsonb(new) - 'status' - 'human_ref' - 'updated_at') is distinct from (to_jsonb(old) - 'status' - 'human_ref' - 'updated_at') or
    not ((old.status = 'requested' and new.status in ('answered','approved','rejected','active','cancelled','expired')) or
         (old.status = 'active' and new.status = 'released'))) then
    raise exception 'invalid human lifecycle transition' using errcode = '55000';
  end if;
  return new;
end; $$;

-- The contact's address becomes its SHA-256 (hex), once, on a closed binding, together with redacted_at.
create or replace function channel_conversation_bindings_identity_immutable() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'conversation binding % cannot be deleted (a historical purge needs an approved D7 policy)', old.binding_id using errcode = '55000'; end if;
  if new.redacted_at is distinct from old.redacted_at and (old.redacted_at is not null or new.status <> 'closed' or current_setting('r4.redaction', true) is distinct from 'retention') then
    raise exception 'conversation binding % is redacted once, closed, by retention (redacted_at)', old.binding_id using errcode = '55000';
  end if;
  if new.binding_id is distinct from old.binding_id then raise exception 'conversation binding % identity is immutable (binding_id)', old.binding_id using errcode = '55000'; end if;
  if new.channel is distinct from old.channel then raise exception 'conversation binding % identity is immutable (channel)', old.binding_id using errcode = '55000'; end if;
  if new.conversation_key is distinct from old.conversation_key then raise exception 'conversation binding % identity is immutable (conversation_key)', old.binding_id using errcode = '55000'; end if;
  if new.account_ref is distinct from old.account_ref then raise exception 'conversation binding % identity is immutable (account_ref)', old.binding_id using errcode = '55000'; end if;
  if new.recipient_ref is distinct from old.recipient_ref
     and not (old.redacted_at is null and new.redacted_at is not null and new.recipient_ref = encode(sha256(convert_to(old.recipient_ref, 'UTF8')), 'hex')) then
    raise exception 'conversation binding % identity is immutable (recipient_ref)', old.binding_id using errcode = '55000';
  end if;
  if new.created_at is distinct from old.created_at then raise exception 'conversation binding % identity is immutable (created_at)', old.binding_id using errcode = '55000'; end if;
  if old.task_id is not null and new.task_id is distinct from old.task_id then raise exception 'conversation binding % identity is immutable (task_id is assigned once)', old.binding_id using errcode = '55000'; end if;
  if old.status = 'closed' and (new.status, new.closed_at, new.closed_reason) is distinct from (old.status, old.closed_at, old.closed_reason) then raise exception 'conversation binding % lifecycle is monotonic (closed is final)', old.binding_id using errcode = '55000'; end if;
  if new.status = 'open' and new.closed_reason is distinct from old.closed_reason then raise exception 'conversation binding % lifecycle is monotonic (closed_reason is set only by the closure)', old.binding_id using errcode = '55000'; end if;
  if old.last_inbound_at is not null and (new.last_inbound_at is null or new.last_inbound_at < old.last_inbound_at) then raise exception 'conversation binding % lifecycle is monotonic (last_inbound_at never moves back)', old.binding_id using errcode = '55000'; end if;
  return new;
end $$;

create or replace function contact_links_revoke_once() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and r4_retention_redacts(to_jsonb(old), to_jsonb(new), array['reason', 'revoke_reason']) then return new; end if;
  if tg_op = 'DELETE' or old.revoked_at is not null or new.revoked_at is null
     or (new.link_id, new.a_channel, new.a_key, new.b_channel, new.b_key, new.method, new.evidence, new.reason, new.created_by, new.created_at)
        is distinct from (old.link_id, old.a_channel, old.a_key, old.b_channel, old.b_key, old.method, old.evidence, old.reason, old.created_by, old.created_at) then
    raise exception 'contact_links rows are append-only (only a single revoke is allowed)' using errcode = '55000';
  end if;
  return new;
end;
$$;
