-- ADR-053 F2: one person across channels. A contact is (channel, conversation_key), the keyed hash every channel table
-- already uses (never an address). Two contacts become one person only with a proof: a bridge code the contact carried
-- from one channel to another, or a person of the team who linked them with a reason. A link gives no access to orders
-- or account data and no continuity to the agent (F3): it puts conversations side by side for the team.

-- contact_bridge_codes: a code a channel gave one of its contacts (any channel; the web chat is the first issuer), to be
-- carried in the text the person sends on another channel. Only its SHA-256 is kept. Redeemable once, before expires_at
-- (10 minutes), and only from ANOTHER channel. Not evidence: an expired code's row may be replaced by a new code with
-- the same hash.
create table contact_bridge_codes (
  code_sha256      text        primary key check (code_sha256 ~ '^[0-9a-f]{64}$'),
  channel          text        not null check (channel ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  conversation_key text        not null check (conversation_key ~ '^[0-9a-f]{64}$'),
  created_at       timestamptz not null default clock_timestamp(),
  expires_at       timestamptz not null,
  redeemed_at      timestamptz,
  redeemed_channel text        check (redeemed_channel is null or redeemed_channel ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  redeemed_key     text        check (redeemed_key is null or redeemed_key ~ '^[0-9a-f]{64}$'),
  check (expires_at > created_at),
  check ((redeemed_at is null) = (redeemed_channel is null) and (redeemed_at is null) = (redeemed_key is null)),
  check (redeemed_channel is null or redeemed_channel <> channel)
);
create index contact_bridge_codes_by_contact on contact_bridge_codes (channel, conversation_key, created_at desc);

-- contact_links: append-only. The pair is stored ordered (a < b). The only change ever allowed is revoking it, once,
-- by a person with a reason. A revoked pair can be linked again (a new row). One active link per pair.
create table contact_links (
  link_id       uuid        primary key default gen_random_uuid(),
  a_channel     text        not null check (a_channel ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  a_key         text        not null check (a_key ~ '^[0-9a-f]{64}$'),
  b_channel     text        not null check (b_channel ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  b_key         text        not null check (b_key ~ '^[0-9a-f]{64}$'),
  method        text        not null check (method in ('bridge_code', 'operator')),
  -- {inboundId} for a bridge code; {taskIds: [a, b]} for an operator link.
  evidence      jsonb       not null check (jsonb_typeof(evidence) = 'object'),
  reason        text        check (reason is null or length(reason) between 3 and 500),
  created_by    text        not null check (length(created_by) between 1 and 256),
  created_at    timestamptz not null default clock_timestamp(),
  revoked_at    timestamptz,
  revoked_by    text        check (revoked_by is null or length(revoked_by) between 1 and 256),
  revoke_reason text        check (revoke_reason is null or length(revoke_reason) between 3 and 500),
  check ((a_channel, a_key) < (b_channel, b_key)),
  check (method <> 'operator' or reason is not null),
  check ((revoked_at is null) = (revoked_by is null) and (revoked_at is null) = (revoke_reason is null))
);
create unique index contact_links_one_active_pair on contact_links (a_channel, a_key, b_channel, b_key) where revoked_at is null;
create index contact_links_by_a on contact_links (a_channel, a_key) where revoked_at is null;
create index contact_links_by_b on contact_links (b_channel, b_key) where revoked_at is null;

create function contact_links_revoke_once() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' or old.revoked_at is not null or new.revoked_at is null
     or (new.link_id, new.a_channel, new.a_key, new.b_channel, new.b_key, new.method, new.evidence, new.reason, new.created_by, new.created_at)
        is distinct from (old.link_id, old.a_channel, old.a_key, old.b_channel, old.b_key, old.method, old.evidence, old.reason, old.created_by, old.created_at) then
    raise exception 'contact_links rows are append-only (only a single revoke is allowed)' using errcode = '55000';
  end if;
  return new;
end;
$$;
create trigger contact_links_revoke_once before update or delete on contact_links for each row execute function contact_links_revoke_once();
