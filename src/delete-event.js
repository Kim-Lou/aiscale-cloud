import { HttpError } from './ingest.js';

export async function deleteEvent(pool, user, id, input) {
  if (!user.admin) throw new HttpError(403, 'forbidden');
  if (Object.keys(input).length) throw new HttpError(400, 'invalid_input');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Match the worker's lock order (job before event). Keep completed results for audit.
    await client.query("DELETE FROM classification_jobs WHERE record_id=$1 AND state='pending'", [id]);
    const result = await client.query(
      `UPDATE weighing_events SET deleted_at=clock_timestamp(), deleted_by=$2
       WHERE record_id=$1 AND deleted_at IS NULL`,
      [id, user.id],
    );
    if (!result.rowCount) throw new HttpError(404, 'record_not_found');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
