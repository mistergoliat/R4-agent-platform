-- (2026-12-04, harness latency audit) What one model call cost in time and in cache, kept with the step it produced.
-- Until now both lived only in the model.call.completed log line, so a turn's latency could be measured only from the
-- gaps between steps, and the provider's cache share not at all. Telemetry only: no decision reads these columns.
-- Null for platform steps, for steps written before this migration, and when the provider does not report the value.
alter table agent_run_steps
  add column model_latency_ms    integer check (model_latency_ms is null or model_latency_ms >= 0),
  add column cached_input_tokens integer check (cached_input_tokens is null or cached_input_tokens >= 0);
