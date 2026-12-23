-- Retain the event key, digest and receipt so a device retry cannot restore a deleted record.
ALTER TABLE weighing_events
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN deleted_by text,
  ADD CONSTRAINT weighing_deletion_audit CHECK ((deleted_at IS NULL) = (deleted_by IS NULL));
