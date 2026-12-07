-- ADR-081 D3 (N1) — the «someone replied» notice for a contact who left the conversation.
--
-- 1. The address the contact left for that notice, on the conversation's binding. The platform accepts only an address
--    the contact wrote in that same conversation (live-ops acceptNoticeAddress); retention is the conversation's.
alter table channel_conversation_bindings
  add column notice_address    text check (notice_address is null or length(notice_address) between 3 and 254),
  add column notice_address_at timestamptz,
  add constraint channel_conversation_bindings_notice_address_at check ((notice_address is null) = (notice_address_at is null));

-- 2. One notice per absence: (binding, the moment the contact went away). The row is written BEFORE the send, so a
--    crash never sends twice: a row left in 'sending' is turned 'unknown' and never retried.
create table reply_notices (
  notice_id    uuid        primary key,
  binding_id   uuid        not null references channel_conversation_bindings (binding_id),
  task_id      uuid        references agent_tasks (task_id),
  absence_at   timestamptz not null,
  address      text        not null check (length(address) between 3 and 254),
  author_name  text,
  status       text        not null check (status in ('sending', 'sent', 'failed', 'unknown')),
  provider_ref text,
  error_code   text,
  created_at   timestamptz not null default clock_timestamp(),
  finished_at  timestamptz,
  unique (binding_id, absence_at),
  check ((status = 'sending') = (finished_at is null))
);
create index reply_notices_sending on reply_notices (created_at) where status = 'sending';
