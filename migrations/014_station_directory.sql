ALTER TABLE stations
  ADD COLUMN name text NOT NULL DEFAULT '',
  ADD COLUMN address text NOT NULL DEFAULT '',
  ADD COLUMN manager text NOT NULL DEFAULT '',
  ADD COLUMN contact text NOT NULL DEFAULT '';

UPDATE stations SET name=id WHERE name='';
