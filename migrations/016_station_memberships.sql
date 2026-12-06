CREATE TABLE station_memberships (
  station_id text NOT NULL REFERENCES stations(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES platform_users(id) ON DELETE CASCADE,
  PRIMARY KEY (station_id, user_id)
);
CREATE INDEX station_memberships_user_idx ON station_memberships(user_id);

CREATE VIEW site_account_access AS
SELECT station_id, user_id FROM station_memberships
UNION
SELECT id, owner_user_id FROM stations WHERE owner_user_id IS NOT NULL;

CREATE OR REPLACE VIEW site_device_access AS
SELECT d.id AS device_id, a.user_id
FROM devices d JOIN site_account_access a ON a.station_id=d.station_id
WHERE d.deleted_at IS NULL;
