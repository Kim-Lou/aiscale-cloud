CREATE TABLE weighing_corrections (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  record_id uuid NOT NULL REFERENCES weighing_events(record_id),
  changed_by text NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  previous_values jsonb NOT NULL,
  corrected_values jsonb NOT NULL
);
