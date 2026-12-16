ALTER TABLE devices ADD COLUMN edge_version text
  CHECK (edge_version ~ '^[0-9]{1,6}[.][0-9]{1,6}[.][0-9]{1,6}$');
