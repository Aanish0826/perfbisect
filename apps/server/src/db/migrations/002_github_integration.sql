CREATE TABLE IF NOT EXISTS webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,
  event_name TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE pull_requests
  ADD COLUMN IF NOT EXISTS last_check_run_id BIGINT;

ALTER TABLE jobs
  ADD COLUMN IF NOT EXISTS check_run_id BIGINT;
