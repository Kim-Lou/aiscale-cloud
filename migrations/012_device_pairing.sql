CREATE TABLE device_pairings (
  device_id text PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  user_id text NOT NULL,
  code_sha256 text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL
);
