ALTER TABLE stations ADD COLUMN owner_user_id text REFERENCES platform_users(id);
CREATE INDEX stations_owner_user_idx ON stations(owner_user_id);

-- Migrate only when a single account already owns every non-deleted device.
WITH owners AS (
  SELECT d.station_id, min(u.user_id) AS user_id
  FROM devices d
  LEFT JOIN user_devices u ON u.device_id=d.id
  WHERE d.deleted_at IS NULL
  GROUP BY d.station_id
  HAVING count(DISTINCT u.user_id)=1 AND count(*)=count(u.user_id)
)
UPDATE stations s SET owner_user_id=owners.user_id
FROM owners WHERE s.id=owners.station_id;

INSERT INTO station_users (station_id,user_id)
SELECT id,owner_user_id FROM stations WHERE owner_user_id IS NOT NULL
ON CONFLICT DO NOTHING;

ALTER TABLE device_pairings ALTER COLUMN user_id DROP NOT NULL;

CREATE VIEW site_device_access AS
SELECT d.id AS device_id, s.owner_user_id AS user_id
FROM devices d JOIN stations s ON s.id=d.station_id
WHERE d.deleted_at IS NULL AND s.owner_user_id IS NOT NULL;
