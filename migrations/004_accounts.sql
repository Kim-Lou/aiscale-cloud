ALTER TABLE platform_users ADD COLUMN password_hash text, ADD COLUMN password_version bigint NOT NULL DEFAULT 0, ADD COLUMN admin boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX sole_admin ON platform_users(admin) WHERE admin;
CREATE TABLE web_sessions(token_hash text PRIMARY KEY, user_id text NOT NULL REFERENCES platform_users, expires_at timestamptz NOT NULL,password_version bigint NOT NULL);
ALTER TABLE operator_credentials ADD COLUMN device_id text REFERENCES devices, ADD COLUMN creator text REFERENCES platform_users;
