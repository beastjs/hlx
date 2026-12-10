CREATE TABLE media_playback_daily (
  project_id text NOT NULL,
  day date NOT NULL DEFAULT current_date,
  origin_bytes bigint NOT NULL DEFAULT 0,
  player_errors bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, day)
);
