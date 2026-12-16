-- (Review 2026-12-12) A quote send the Quote owner refused for good is not an issued quote.
--
-- quote.create settles `failed` or `rejected` when the owner answers with a definitive refusal (401/403, 400, 409,
-- 422): the platform never sends that execution key again and nothing exists for it at the owner. Until now its
-- `authorized` decision (0008) still counted as issued: the same snapshot was refused as `duplicate_quote` ("already
-- issued") forever, and it used the conversation and hourly limits.
--
-- Append-only, one row per execution key, written only from the owner's own refusal. A later authorization of the
-- same snapshot must name the refused one it replaces (`supersedes`, single use), so the database still allows at most
-- one live authorization per (task, snapshot).
create table sales.quote_v2_send_failures (
  execution_key text primary key references sales.quote_autonomous_decisions (execution_key),
  reason_code   text not null check (length(reason_code) between 1 and 100),
  recorded_at   timestamptz not null default clock_timestamp()
);

create trigger sales_quote_v2_send_failures_immutable before update or delete on sales.quote_v2_send_failures
  for each row execute function sales.forbid_mutation();

alter table sales.quote_autonomous_decisions
  add column supersedes text unique references sales.quote_v2_send_failures (execution_key);

drop index sales.sales_quote_autonomous_one_per_snapshot;
create unique index sales_quote_autonomous_one_per_snapshot on sales.quote_autonomous_decisions (task_id, preview_id, coalesce(supersedes, ''))
  where outcome = 'authorized';
