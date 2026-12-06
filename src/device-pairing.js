import { randomBytes } from 'node:crypto';
import { HttpError, sha256 } from './ingest.js';
import { readJson, readPost } from './accounts.js';

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}$/;
const validId = value => typeof value === 'string' && identifier.test(value);

async function transaction(pool, callback) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function issueDevicePairing(pool, req, reply, user) {
  if (!user.admin) throw new HttpError(403, 'forbidden');
  const { device_id: device, station_id: station, user_id: operator, name = "", max_weight_g: maxWeight } = await readPost(req);
  if (![device, station, operator].every(validId) ||
      typeof name !== "string" || name.length > 128 || !Number.isInteger(maxWeight) || maxWeight < 1 || maxWeight > 2147483647) {
    throw new HttpError(400, 'invalid_input');
  }

  const code = randomBytes(16).toString('hex');
  const { expires_at } = await transaction(pool, async client => {
    const account = await client.query('SELECT 1 FROM platform_users WHERE id=$1 AND password_hash IS NOT NULL', [operator]);
    if (!account.rowCount) throw new HttpError(400, 'invalid_owner');
    await client.query('INSERT INTO stations VALUES ($1) ON CONFLICT DO NOTHING', [station]);
    await client.query('INSERT INTO station_users VALUES ($1,$2) ON CONFLICT DO NOTHING', [station, operator]);
    const deviceRow = await client.query(
      `INSERT INTO devices AS d (id,station_id,token_sha256,max_weight_g,enabled,name)
       VALUES ($1,$2,$3,$4,false,$5)
       ON CONFLICT (id) DO UPDATE SET name=COALESCE(NULLIF(EXCLUDED.name, ''), d.name), deleted_at=NULL
       WHERE d.station_id=EXCLUDED.station_id AND d.max_weight_g=EXCLUDED.max_weight_g
       RETURNING id`,
      [device, station, sha256(randomBytes(32)), maxWeight, name.trim()],
    );
    if (!deviceRow.rowCount) throw new HttpError(409, 'device_pairing_conflict');
    const { rows } = await client.query(
      `INSERT INTO device_pairings (device_id,user_id,code_sha256,expires_at)
       VALUES ($1,$2,$3,clock_timestamp()+interval '10 minutes')
       ON CONFLICT (device_id) DO UPDATE SET user_id=EXCLUDED.user_id,
         code_sha256=EXCLUDED.code_sha256,pending_sha256=NULL,expires_at=EXCLUDED.expires_at
       RETURNING expires_at`, [device, operator, sha256(code)],
    );
    await audit(client, device, 'issue', user.id);
    return rows[0];
  });
  reply(201, { device_id: device, pairing_code: code, expires_at });
}

export async function redeemDevicePairing(pool, req, reply) {
  if (req.headers['content-type'] !== 'application/json') throw new HttpError(400, 'invalid_input');
  const { device_id: device, pairing_code: code } = await readJson(req, 1024);
  if (!validId(device) || typeof code !== 'string' || !/^[0-9a-f]{32}$/.test(code)) {
    throw new HttpError(400, 'invalid_input');
  }

  const codeHash = sha256(code);
  const token = randomBytes(32).toString('hex');
  const binding = await transaction(pool, async client => {
    const { rows: [registered] } = await client.query(
      'SELECT id AS device_id,station_id,max_weight_g FROM devices WHERE id=$1 AND deleted_at IS NULL FOR UPDATE', [device],
    );
    if (!registered) throw new HttpError(401, 'invalid_pairing');
    const { rows: [pairing] } = await client.query(
      `UPDATE device_pairings SET code_sha256=NULL,pending_sha256=$3,expires_at=clock_timestamp()+interval '10 minutes'
       WHERE device_id=$1 AND code_sha256=$2 AND expires_at>clock_timestamp()
       RETURNING expires_at`, [device, codeHash, sha256(token)],
    );
    if (!pairing) throw new HttpError(401, 'invalid_pairing');
    return { ...registered, expires_at: pairing.expires_at };
  });
  reply(200, { ...binding, device_token: token });
}

export async function activateDevicePairing(pool, req, reply) {
  const token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? '')?.[1];
  if (!token) throw new HttpError(401, 'invalid_pairing');
  const { device_id: device } = await readJson(req, 1024);
  if (!validId(device)) throw new HttpError(400, 'invalid_input');
  const hash = sha256(token);
  const result = await transaction(pool, async client => {
    const { rows: [row] } = await client.query(
      'SELECT enabled,token_sha256,key_activated_at FROM devices WHERE id=$1 AND deleted_at IS NULL FOR UPDATE', [device],
    );
    if (!row) throw new HttpError(401, 'invalid_pairing');
    if (row.enabled && row.token_sha256 === hash && row.key_activated_at) {
      return { device_id: device, activated_at: row.key_activated_at };
    }
    const { rows: [pairing] } = await client.query(
      `DELETE FROM device_pairings WHERE device_id=$1 AND pending_sha256=$2 AND expires_at>clock_timestamp()
       RETURNING user_id`, [device, hash],
    );
    if (!pairing) throw new HttpError(401, 'invalid_pairing');
    const account = await client.query('SELECT 1 FROM platform_users WHERE id=$1 AND password_hash IS NOT NULL FOR SHARE', [pairing.user_id]);
    if (!account.rowCount) throw new HttpError(409, 'invalid_owner');
    await client.query('DELETE FROM user_devices WHERE device_id=$1', [device]);
    await client.query('INSERT INTO user_devices (device_id,user_id) VALUES ($1,$2)', [device, pairing.user_id]);
    const { rows: [activated] } = await client.query(
      `UPDATE devices SET token_sha256=$2,enabled=true,key_activated_at=clock_timestamp(),last_seen_at=NULL
       WHERE id=$1 RETURNING id AS device_id,key_activated_at AS activated_at`, [device, hash],
    );
    await audit(client, device, 'activate', device);
    return activated;
  });
  reply(200, result);
}

async function audit(client, device, action, actor) {
  await client.query('INSERT INTO device_key_audit(device_id,action,actor) VALUES ($1,$2,$3)', [device, action, actor]);
}

export async function deleteDevicePairing(pool, req, reply, user) {
  if (!user.admin) throw new HttpError(403, 'forbidden');
  const { device_id: device } = await readPost(req);
  if (!validId(device)) throw new HttpError(400, 'invalid_input');
  await transaction(pool, async client => {
    const result = await client.query(
      `UPDATE devices SET enabled=false,deleted_at=clock_timestamp(),key_activated_at=NULL,
       last_seen_at=NULL,token_sha256=$2 WHERE id=$1 RETURNING id`, [device, sha256(randomBytes(32))],
    );
    if (!result.rowCount) throw new HttpError(404, 'not_found');
    await client.query('DELETE FROM device_pairings WHERE device_id=$1', [device]);
    await client.query('DELETE FROM user_devices WHERE device_id=$1', [device]);
    await client.query('DELETE FROM qr_devices WHERE device_id=$1', [device]);
    await audit(client, device, 'delete', user.id);
  });
  reply(200, { ok: true });
}
