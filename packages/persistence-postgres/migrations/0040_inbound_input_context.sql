-- ADR-079 F2 (D2): the structured, validated context a channel adapter attaches to an inbound (for example the page
-- the contact has open), kept with the received row so a resumed inbound submits exactly the same input. Cleared when
-- the inbound settles, like its content: the task input holds it from then on (task_inputs.context, 0037).
alter table inbound_events add column input_context jsonb check (input_context is null or jsonb_typeof(input_context) = 'object');
