-- ADR-084 D2 — an account the channel verified for one conversation, on the conversation's binding.
--
-- Who issued the proof, the account's reference there, a display hint the contact recognizes (never the full
-- identifier), until when the proof holds, and when R4 last wrote it. Written only on the OPEN binding; a proof
-- without an account clears the four account columns and keeps `verified_account_at`. Generic: R4 never interprets
-- the reference, and it never links contacts (ADR-053). No data is rewritten: every existing binding reads as none.
alter table channel_conversation_bindings
  add column verified_account_issuer text check (verified_account_issuer is null or length(verified_account_issuer) between 1 and 80),
  add column verified_account_ref    text check (verified_account_ref is null or length(verified_account_ref) between 1 and 64),
  add column verified_account_hint   text check (verified_account_hint is null or length(verified_account_hint) between 1 and 260),
  add column verified_account_until  timestamptz,
  add column verified_account_at     timestamptz,
  add constraint channel_conversation_bindings_verified_account check (
    (verified_account_issuer is null) = (verified_account_ref is null)
    and (verified_account_ref is null) = (verified_account_hint is null)
    and (verified_account_ref is null) = (verified_account_until is null)
    and (verified_account_ref is null or verified_account_at is not null));
