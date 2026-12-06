CREATE TABLE qr_badges (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), token text UNIQUE NOT NULL,
 person text NOT NULL, creator text REFERENCES platform_users, enabled boolean NOT NULL DEFAULT true
);
CREATE TABLE qr_devices (
 badge uuid REFERENCES qr_badges, device_id text REFERENCES devices, PRIMARY KEY(badge,device_id)
);
INSERT INTO qr_badges(token,person,creator) SELECT code,person,creator FROM operator_credentials WHERE kind='qr';
INSERT INTO qr_devices SELECT b.id,c.device_id FROM operator_credentials c JOIN qr_badges b ON b.token=c.code WHERE c.kind='qr' AND c.device_id IS NOT NULL;
DELETE FROM operator_credentials WHERE kind='qr';
