-- ADR-091 — what a contact allowed their data to be used for, inside one conversation.
--
-- Append-only: the newest row of a (binding, purpose) is what holds, and one purpose never implies another. A row says
-- what was decided, under which notice, with which identity proof (who issued it, never the account), the channel event
-- that carried the contact's own act (never a model's reading of a text) and until when it holds.
create table data_use_permissions (
  permission_id   uuid        primary key,
  seq             bigint      generated always as identity unique,
  binding_id      uuid        not null references channel_conversation_bindings (binding_id),
  purpose         text        not null check (purpose in ('web_analytics', 'conversation_personalization', 'persistent_personalization', 'group_segmentation', 'outbound_contact')),
  scope           text        not null check (scope ~ '^[a-z][a-z0-9_]{0,31}$'),
  state           text        not null check (state in ('granted', 'denied', 'revoked')),
  identity_issuer text        check (length(identity_issuer) between 1 and 80),
  origin          text        not null check (origin in ('contact', 'identity_change')),
  notice_version  text        check (length(notice_version) between 1 and 40),
  evidence_ref    text        not null check (length(evidence_ref) between 1 and 200),
  occurred_at     timestamptz not null,
  recorded_at     timestamptz not null default clock_timestamp(),
  valid_until     timestamptz,
  unique (binding_id, purpose, evidence_ref),
  check ((state = 'granted') = (valid_until is not null)),
  check (state <> 'granted' or (identity_issuer is not null and notice_version is not null and origin = 'contact'))
);
create index data_use_permissions_latest on data_use_permissions (binding_id, purpose, seq desc);

create function data_use_permissions_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'data use permissions are append-only' using errcode = '55000';
end;
$$;
create trigger data_use_permissions_append_only before update or delete on data_use_permissions
  for each row execute function data_use_permissions_append_only();

-- A reply written while the model saw data under a permission that ended since (item `data_use:<permission_id>`).
create function r4_used_ended_permission(snapshot uuid) returns boolean language sql stable as $$
  select exists (
    select 1 from context_snapshot_items i
      join data_use_permissions g on g.permission_id::text = substr(i.item_id, 10)
      join data_use_permissions l on l.binding_id = g.binding_id and l.purpose = g.purpose and l.seq > g.seq and l.state <> 'granted'
     where i.snapshot_id = snapshot and i.item_id like 'data\_use:%' and i.decision = 'included')
$$;
