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
  const { device_id: device, station_id: station, user_id: operator, max_weight_g: maxWeight } = await readPost(req);
  if (![device, station, operator].every(validId) ||
      !Number.isInteger(maxWeight) || maxWeight < 1 || maxWeight > 2147483647) {
    throw new HttpError(400, 'invalid_input');
  }

  const code = randomBytes(16).toString('hex');
  const { expires_at } = await transaction(pool, async client => {
    await client.query('INSERT INTO stations VALUES ($1) ON CONFLICT DO NOTHING', [station]);
    await client.query('INSERT INTO station_users VALUES ($1,$2) ON CONFLICT DO NOTHING', [station, operator]);
    const deviceRow = await client.query(
      `INSERT INTO devices AS d (id,station_id,token_sha256,max_weight_g)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (id) DO UPDATE SET id=EXCLUDED.id
       WHERE d.enabled AND d.station_id=EXCLUDED.station_id AND d.max_weight_g=EXCLUDED.max_weight_g
       RETURNING id`,
      [device, station, sha256(randomBytes(32)), maxWeight],
    );
    if (!deviceRow.rowCount) throw new HttpError(409, 'device_pairing_conflict');
    const { rows } = await client.query(
      `INSERT INTO device_pairings (device_id,user_id,code_sha256,expires_at)
       VALUES ($1,$2,$3,clock_timestamp()+interval '10 minutes')
       ON CONFLICT (device_id) DO UPDATE SET user_id=EXCLUDED.user_id,
         code_sha256=EXCLUDED.code_sha256,expires_at=EXCLUDED.expires_at
       RETURNING expires_at`, [device, operator, sha256(code)],
    );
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
    // Both paths lock the device first. Recheck the code after acquiring the lock.
    const { rows: [registered] } = await client.query(
      `SELECT d.id AS device_id,d.station_id,d.max_weight_g
       FROM devices d JOIN device_pairings p ON p.device_id=d.id
       WHERE d.id=$1 AND d.enabled AND p.code_sha256=$2 AND p.expires_at>clock_timestamp()
       FOR UPDATE OF d`, [device, codeHash],
    );
    if (!registered) throw new HttpError(401, 'invalid_pairing');
    const { rows: [pairing] } = await client.query(
      `DELETE FROM device_pairings
       WHERE device_id=$1 AND code_sha256=$2 AND expires_at>clock_timestamp()
       RETURNING user_id`, [device, codeHash],
    );
    if (!pairing) throw new HttpError(401, 'invalid_pairing');
    await client.query('UPDATE devices SET token_sha256=$2,last_seen_at=NULL WHERE id=$1', [device, sha256(token)]);
    return { ...registered, user_id: pairing.user_id };
  });
  reply(200, { ...binding, device_token: token });
}
