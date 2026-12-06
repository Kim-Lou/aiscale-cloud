ALTER TABLE devices ADD COLUMN name text NOT NULL DEFAULT '';
CREATE TABLE platform_users (id text PRIMARY KEY, name text NOT NULL);
CREATE TABLE user_devices (user_id text REFERENCES platform_users, device_id text REFERENCES devices, PRIMARY KEY(user_id,device_id));
CREATE TABLE operator_credentials (kind text CHECK(kind IN ('qr','card')), code text NOT NULL, person text NOT NULL, PRIMARY KEY(kind,code));
