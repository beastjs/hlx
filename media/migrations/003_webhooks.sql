CREATE TABLE media_webhook_endpoints (
  project_id text PRIMARY KEY,
  url text NOT NULL,
  signing_secret text NOT NULL,
  enabled_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE media_webhook_deliveries (
  event_id uuid PRIMARY KEY REFERENCES media_events (id),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sending', 'delivered', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_expires_at timestamptz
);

CREATE INDEX media_webhook_deliveries_pending ON media_webhook_deliveries (available_at) WHERE state = 'pending';

CREATE TABLE media_webhook_attempts (
  event_id uuid NOT NULL REFERENCES media_webhook_deliveries (event_id),
  attempt integer NOT NULL,
  attempted_at timestamptz NOT NULL DEFAULT now(),
  http_status integer,
  outcome text NOT NULL CHECK (outcome IN ('delivered', 'retry', 'failed')),
  PRIMARY KEY (event_id, attempt)
);
UPDATE media_events SET payload = (payload #>> '{}')::jsonb WHERE jsonb_typeof(payload) = 'string';
ALTER TABLE media_events ADD CHECK (jsonb_typeof(payload) = 'object');
