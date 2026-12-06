import { HttpError } from './ingest.js';
import { binTareGrams } from '../config/bin-types.js';
import { wasteTypes } from '../config/waste-types.js';

export async function correctEvent(pool, user, id, input) {
  const { bin, waste, previousBin, previousWaste } = input;
  if ((bin !== null && !Object.hasOwn(binTareGrams, bin)) ||
      (waste !== null && !Object.hasOwn(wasteTypes, waste)) ||
      (!bin && previousBin) || (!waste && previousWaste))
    throw new HttpError(400, 'invalid_input');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const columns = 'recognized_bin, waste_type, tare_g, net_g';
    const {rows:[row]} = await client.query(`SELECT ${columns},weight_g FROM weighing_events e
      WHERE record_id=$1 AND ($2::text IS NULL OR EXISTS
        (SELECT 1 FROM site_account_access WHERE station_id=e.station_id AND user_id=$2)) FOR UPDATE`,
      [id, user.admin ? null : user.id]);
    if (!row) throw new HttpError(404,'record_not_found');
    if (row.recognized_bin !== previousBin || row.waste_type !== previousWaste)
      throw new HttpError(409,'record_changed');
    if (row.recognized_bin !== bin || row.waste_type !== waste) {
      let tare = row.tare_g;
      if (row.recognized_bin !== bin) {
        const catalog = await client.query('SELECT tare_g FROM bin_types WHERE id=$1',[bin]);
        if (!catalog.rowCount) throw new HttpError(400,'invalid_input');
        tare = catalog.rows[0].tare_g;
        if (tare !== null && tare > row.weight_g) throw new HttpError(422,'tare_exceeds_gross');
      }
      const {rows:[saved]} = await client.query(`UPDATE weighing_events SET
        recognized_bin=$2, bin_type=$3, tare_g=$4, waste_type=$5 WHERE record_id=$1 RETURNING ${columns}`,
        [id,bin,tare===null ? null : bin,tare,waste]);
      const {weight_g,...previous} = row;
      await client.query('INSERT INTO weighing_corrections(record_id,changed_by,previous_values,corrected_values) VALUES ($1,$2,$3,$4)',
        [id,user.id,previous,saved]);
    }
    await client.query('COMMIT');
  } catch(error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}
