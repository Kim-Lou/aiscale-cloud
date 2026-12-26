CREATE TABLE weighing_export_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor text NOT NULL,
  format text NOT NULL CHECK (format IN ('xlsx','csv','photos','bundle','jpg')),
  filename text NOT NULL,
  record_count integer NOT NULL CHECK (record_count BETWEEN 1 AND 100),
  photo_count integer NOT NULL CHECK (photo_count BETWEEN 0 AND record_count),
  byte_count integer NOT NULL DEFAULT 0 CHECK (byte_count >= 0),
  status text NOT NULL DEFAULT 'started' CHECK (status IN ('started','success','failed','interrupted'))
);
CREATE INDEX weighing_export_actor_idx ON weighing_export_audit(actor, id DESC);
CREATE INDEX weighing_history_page_idx ON weighing_events(weighed_at DESC, record_id DESC)
  WHERE deleted_at IS NULL;
