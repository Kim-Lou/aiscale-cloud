import pg from 'pg';

// Consume a trusted classifier result. The image digest binds the result to its input.
export async function applyBinResult(pool, recordId, photoHash, binType) {
  const saved = await pool.query(`
    UPDATE weighing_events e SET recognized_bin=b.id, bin_type=CASE WHEN b.tare_g IS NOT NULL THEN b.id END, tare_g=b.tare_g
    FROM bin_types b WHERE e.record_id=$1 AND e.deleted_at IS NULL AND e.metadata->>'photo_sha256'=$2
      AND b.id=$3 AND e.bin_type IS NULL AND (e.recognized_bin IS NULL OR e.recognized_bin=b.id) AND (b.tare_g IS NULL OR b.tare_g<=e.weight_g)
    RETURNING e.weight_g,e.tare_g,e.net_g`, [recordId,photoHash,binType]);
  if (saved.rowCount) return saved.rows[0];
  const replay = await pool.query(`SELECT weight_g,tare_g,net_g FROM weighing_events
    WHERE record_id=$1 AND deleted_at IS NULL AND metadata->>'photo_sha256'=$2 AND bin_type=$3`, [recordId,photoHash,binType]);
  if (replay.rowCount) return replay.rows[0];
  throw new Error('Check record ID, photo digest, calibrated bin type, gross weight and existing result');
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
  const [record,hash,type]=process.argv.slice(2);
  if (!process.env.DATABASE_URL || !record || !/^[a-f0-9]{64}$/.test(hash||'') || !type)
    throw new Error('Usage: node src/apply-bin-result.js RECORD_UUID PHOTO_SHA256 BIN_TYPE');
  const pool=new pg.Pool({connectionString:process.env.DATABASE_URL});
  try { console.log(await applyBinResult(pool,record,hash,type)); } finally { await pool.end(); }
}
