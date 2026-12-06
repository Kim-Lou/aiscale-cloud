CREATE TABLE classifier_health (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  ready boolean NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE classification_jobs (
  record_id uuid PRIMARY KEY REFERENCES weighing_events(record_id),
  created_at timestamptz NOT NULL DEFAULT now(),
  next_attempt timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','done','failed')),
  prediction jsonb,
  model_sha256 text
);
CREATE INDEX classification_pending ON classification_jobs(next_attempt,created_at) WHERE state='pending';
