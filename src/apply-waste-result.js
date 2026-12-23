import pg from 'pg';
import { wasteTypes } from '../config/waste-types.js';

export async function applyWasteResult(pool, recordId, photoHash, material) {
  if (!Object.hasOwn(wasteTypes, material)) throw new Error('Unknown waste type');
  const result = await pool.query(`
    UPDATE weighing_events SET waste_type=$3
    WHERE record_id=$1 AND deleted_at IS NULL AND metadata->>'photo_sha256'=$2
      AND (waste_type IS NULL OR waste_type=$3)
    RETURNING waste_type`, [recordId, photoHash, material]);
  if (!result.rowCount) throw new Error('Check record ID, photo digest and existing waste type');
  return result.rows[0].waste_type;
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
  const [record, hash, material] = process.argv.slice(2);
  if (!process.env.DATABASE_URL || !record || !/^[a-f0-9]{64}$/.test(hash || '') || !material)
    throw new Error('Usage: node src/apply-waste-result.js RECORD_UUID PHOTO_SHA256 MATERIAL');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try { console.log(await applyWasteResult(pool, record, hash, material)); } finally { await pool.end(); }
}
