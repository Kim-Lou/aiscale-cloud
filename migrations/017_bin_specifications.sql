ALTER TABLE bin_types
  ADD COLUMN length_mm integer CHECK (length_mm BETWEEN 1 AND 10000),
  ADD COLUMN width_mm integer CHECK (width_mm BETWEEN 1 AND 10000),
  ADD COLUMN height_mm integer CHECK (height_mm BETWEEN 1 AND 10000),
  ADD COLUMN reference_jpeg bytea CHECK (octet_length(reference_jpeg) <= 1048576),
  ADD CONSTRAINT bin_spec_dimensions_complete CHECK (num_nonnulls(length_mm, width_mm, height_mm) IN (0, 3));
