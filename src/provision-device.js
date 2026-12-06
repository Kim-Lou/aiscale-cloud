import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { sha256 } from './ingest.js';

const [station, user, device, maxWeight] = process.argv.slice(2);
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}$/;
const limit = Number(maxWeight);
if (!process.env.DATABASE_URL || process.argv.length !== 6 ||
    ![station, user, device].every((id) => identifier.test(id)) ||
    !/^\d+$/.test(maxWeight) || !Number.isSafeInteger(limit) || limit < 1 || limit > 2147483647) {
  console.error('Usage: DATABASE_URL=… node src/provision-device.js STATION USER DEVICE MAX_WEIGHT_G');
  process.exit(2);
}
const token = randomBytes(32).toString('hex');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
try {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('INSERT INTO stations (id,name) VALUES ($1,$1) ON CONFLICT DO NOTHING', [station]);
    await client.query('INSERT INTO station_users VALUES ($1,$2) ON CONFLICT DO NOTHING', [station, user]);
    await client.query(
      'INSERT INTO devices (id, station_id, token_sha256, max_weight_g) VALUES ($1,$2,$3,$4)',
      [device, station, sha256(token), limit],
    );
    await client.query('COMMIT');
    process.stdout.write(token + '\n');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
} catch (error) {
  console.error('provisioning failed:', error.code ?? error.name);
  process.exitCode = 1;
} finally {
  await pool.end();
}
