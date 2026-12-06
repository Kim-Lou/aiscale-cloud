CREATE TABLE stations (
  id text PRIMARY KEY
);
CREATE TABLE station_users (
  station_id text REFERENCES stations,
  user_id text NOT NULL,
  PRIMARY KEY (station_id, user_id)
);
CREATE TABLE devices (
  id text PRIMARY KEY,
  station_id text NOT NULL REFERENCES stations,
  token_sha256 text UNIQUE NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  max_weight_g integer NOT NULL CHECK (max_weight_g > 0),
  UNIQUE (id, station_id)
);
CREATE TABLE weighing_events (
  device_id text NOT NULL,
  station_id text NOT NULL,
  event_id uuid NOT NULL,
  record_id uuid NOT NULL UNIQUE,
  user_id text NOT NULL,
  weighed_at timestamptz NOT NULL,
  weight_g integer NOT NULL CHECK (weight_g > 0),
  metadata jsonb NOT NULL,
  metadata_sha256 text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (device_id, event_id),
  FOREIGN KEY (device_id, station_id) REFERENCES devices (id, station_id),
  FOREIGN KEY (station_id, user_id) REFERENCES station_users
);
CREATE TABLE weighing_evidence (
  record_id uuid PRIMARY KEY REFERENCES weighing_events (record_id),
  jpeg bytea NOT NULL CHECK (octet_length(jpeg) BETWEEN 1 AND 2097152)
);
