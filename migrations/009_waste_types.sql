CREATE TABLE waste_types (id text PRIMARY KEY);
ALTER TABLE weighing_events ADD COLUMN waste_type text REFERENCES waste_types(id);
