ALTER TABLE bin_types ALTER COLUMN tare_g DROP NOT NULL;
INSERT INTO bin_types(id) VALUES ('120L'),('240L'),('660L'),('1100L') ON CONFLICT DO NOTHING;
-- Keep the classification even when the empty bin has not been weighed yet.
ALTER TABLE weighing_events ADD COLUMN recognized_bin text REFERENCES bin_types(id);
UPDATE weighing_events SET recognized_bin=bin_type WHERE bin_type IS NOT NULL;
