-- ADR-070 D3: the Sales pack's append-only tables accept the Core retention redaction
-- (public.r4_retention_redacts, Core migration 0035) on their customer-content columns only.
-- Ids, keys, hashes, versions, outcomes, measurements and times never change; DELETE stays refused.
create or replace function sales.forbid_mutation() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and public.r4_retention_redacts(to_jsonb(old), to_jsonb(new), case tg_table_name
       when 'workspace_transitions' then array['operations', 'changes', 'result']
       when 'quote_requests' then array['delivery']
       when 'quote_v2_requests' then array['request']
       when 'quote_autonomous_decisions' then array['snapshot', 'quote_request']
     end) then
    return new;
  end if;
  raise exception '% is append-only', tg_table_name using errcode = 'check_violation';
end $$;
