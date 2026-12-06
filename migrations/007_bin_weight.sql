CREATE TABLE bin_types (
  id text PRIMARY KEY CHECK (length(trim(id)) > 0),
  tare_g integer NOT NULL CHECK (tare_g >= 0)
);
ALTER TABLE weighing_events
  ADD COLUMN bin_type text REFERENCES bin_types(id),
  ADD COLUMN tare_g integer,
  ADD COLUMN net_g integer GENERATED ALWAYS AS (weight_g - tare_g) STORED,
  ADD CHECK ((bin_type IS NULL) = (tare_g IS NULL)),
  ADD CHECK (tare_g BETWEEN 0 AND weight_g);
