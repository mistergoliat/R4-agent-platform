-- ADR-067 S3: a platform notice may carry reply buttons (1 to 3 of `{id, title}`, validated by the store), sent only by a
-- channel adapter that supports them. A tap comes back as the button's id, never as the title. Never with a document.
alter table outbound_messages add column reply_buttons jsonb
  check (reply_buttons is null or (origin = 'platform' and jsonb_typeof(reply_buttons) = 'array' and jsonb_array_length(reply_buttons) between 1 and 3));
