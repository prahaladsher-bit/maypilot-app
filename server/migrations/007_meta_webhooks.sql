CREATE TABLE IF NOT EXISTS meta_webhook_events (
 id bigserial PRIMARY KEY,
 object_type text NOT NULL,
 payload jsonb NOT NULL,
 received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_meta_webhook_events_received ON meta_webhook_events(received_at DESC);
