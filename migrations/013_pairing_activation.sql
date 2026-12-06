ALTER TABLE device_pairings ALTER COLUMN code_sha256 DROP NOT NULL;
ALTER TABLE device_pairings ADD COLUMN pending_sha256 text UNIQUE;
ALTER TABLE device_pairings ADD CONSTRAINT pairing_secret_state
  CHECK ((code_sha256 IS NULL) <> (pending_sha256 IS NULL));
ALTER TABLE devices ADD COLUMN key_activated_at timestamptz;
ALTER TABLE devices ADD COLUMN deleted_at timestamptz;

CREATE TABLE device_key_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  device_id text NOT NULL REFERENCES devices(id),
  action text NOT NULL CHECK (action IN ('issue','activate','delete')),
  actor text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
