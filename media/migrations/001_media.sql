CREATE TABLE media_api_keys (
  id uuid PRIMARY KEY,
  project_id text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

CREATE TABLE media_assets (
  id uuid PRIMARY KEY,
  project_id text NOT NULL,
  state text NOT NULL DEFAULT 'awaiting_upload'
    CHECK (state IN ('awaiting_upload', 'queued', 'processing', 'ready', 'failed')),
  output_prefix text,
  failure_reason text,
  playback_id uuid UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  ready_at timestamptz,
  deleted_at timestamptz,
  CHECK (state <> 'ready' OR (output_prefix IS NOT NULL AND ready_at IS NOT NULL)),
  CHECK (playback_id IS NULL OR state = 'ready')
);

CREATE INDEX media_assets_project_active_order
  ON media_assets (project_id, created_at DESC, id DESC) WHERE deleted_at IS NULL;

CREATE TABLE media_uploads (
  id uuid PRIMARY KEY,
  asset_id uuid NOT NULL UNIQUE REFERENCES media_assets (id),
  bucket text NOT NULL,
  object_key text NOT NULL,
  source_generation text,
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  completed_at timestamptz,
  UNIQUE (bucket, object_key)
);

CREATE TABLE media_jobs (
  id uuid PRIMARY KEY,
  asset_id uuid NOT NULL REFERENCES media_assets (id),
  kind text NOT NULL CHECK (kind IN ('transcode', 'cleanup')),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'done', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_expires_at timestamptz,
  UNIQUE (asset_id, kind)
);

CREATE INDEX media_jobs_pending ON media_jobs (kind, available_at) WHERE state = 'queued';

CREATE TABLE media_events (
  id uuid PRIMARY KEY,
  asset_id uuid NOT NULL REFERENCES media_assets (id),
  type text NOT NULL CHECK (type IN ('asset.ready', 'asset.failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  payload jsonb NOT NULL,
  UNIQUE (asset_id, type)
);
