CREATE TABLE pending_cards (
  code text PRIMARY KEY CHECK (length(code) BETWEEN 1 AND 128),
  device_id text NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pending_cards_recent ON pending_cards (seen_at DESC);
