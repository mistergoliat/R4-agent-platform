-- ADR-079 (reply first), F1 — platform steps for a recorded decision.
--
-- 1. Besides READs, responses and waits, the platform (never a model call,
--    never tokens) may record the single actions it runs for a recorded
--    decision: the elements of a `respond.then` or of a `propose_action`
--    sequence. Each is its own governed proposal (or a refused step).
alter table agent_run_steps drop constraint agent_run_steps_platform_origin_decisions;
alter table agent_run_steps
  add constraint agent_run_steps_platform_origin_decisions
  check (origin = 'model' or (decision_type in ('read_capability', 'respond', 'wait', 'propose_action') and input_tokens = 0 and output_tokens = 0));

-- 2. A step's snapshot is the context of the model call that drafted its
--    decision. For a model step that is its own call (same iteration, as the
--    kernel always records it); a platform step that performs part of a
--    recorded decision (an element, a reply written in advance) carries the
--    snapshot of that earlier call of the same run, so every rule that judges
--    a response by what its context saw (delivery supersession, duplicate
--    replies, the turn guard) judges it like any other response.
alter table context_snapshots add constraint context_snapshots_snapshot_run_key unique (snapshot_id, run_id);
alter table agent_run_steps drop constraint agent_run_steps_context_snapshot_fk;
alter table agent_run_steps
  add constraint agent_run_steps_context_snapshot_fk
  foreign key (context_snapshot_id, run_id) references context_snapshots (snapshot_id, run_id);

-- 3. The agent definition's own `replyFirst` (which extensions it enables and
--    with which capabilities). Null for every definition that declares none:
--    those keep the base protocol, unchanged.
alter table agent_definitions add column reply_first jsonb;

-- 4. (D2) The structured context a channel adapter may attach to an input
--    (flat, scalar, validated). Null for every input that carries none.
alter table task_inputs add column context jsonb;
