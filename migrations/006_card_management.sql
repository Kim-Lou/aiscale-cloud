ALTER TABLE qr_badges ADD COLUMN kind text NOT NULL DEFAULT 'qr' CHECK (kind IN ('qr','card'));
ALTER TABLE qr_badges DROP CONSTRAINT qr_badges_token_key, ADD UNIQUE(kind,token);
INSERT INTO qr_badges(kind,token,person,creator)
SELECT kind,code,person,creator FROM operator_credentials WHERE kind='card';
INSERT INTO qr_devices(badge,device_id)
SELECT b.id,c.device_id FROM operator_credentials c JOIN qr_badges b ON b.kind=c.kind AND b.token=c.code
WHERE c.kind='card' AND c.device_id IS NOT NULL;
DELETE FROM operator_credentials WHERE kind='card';
