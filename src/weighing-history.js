import { HttpError } from './ingest.js';

export const pageSize = 100;
export const recordId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Use the original station of the weighing, even if the device was retired.
const visible = `e.deleted_at IS NULL AND ($1::text IS NULL OR EXISTS (
  SELECT 1 FROM site_account_access x WHERE x.user_id=$1 AND x.station_id=e.station_id))`;
const columns = `d.name, e.record_id, j.state AS classification_state, e.station_id,
  e.device_id, e.user_id, e.metadata->>'person_name' AS person_name, e.weighed_at,
  (e.metadata->>'weighed_offset_minutes')::integer AS weighed_offset_minutes,
  e.weight_g, e.waste_type, e.recognized_bin AS bin_type, e.tare_g, e.net_g`;
const tables = `weighing_events e JOIN devices d ON d.id=e.device_id
  LEFT JOIN classification_jobs j ON j.record_id=e.record_id`;

function parseCursor(value) {
  if (value === null) return [null, null];
  if (/^[A-Za-z0-9_-]{86}$/.test(value)) {
    const [time, id] = Buffer.from(value, 'base64url').toString().split('|');
    const date = new Date(time);
    if (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(time) && time.slice(0, 4) !== '0000' &&
        Number.isFinite(date.valueOf()) && date.toISOString() === time.slice(0, 23) + 'Z' && recordId.test(id)) {
      return [time, id];
    }
  }
  throw new HttpError(400, 'invalid_cursor');
}

function pageSelection(user, params, limit) {
  const cursor = parseCursor(params.get('cursor'));
  for (const field of ['start', 'end']) {
    const value = params.get(field);
    if (value && !Number.isFinite(Date.parse(value))) throw new HttpError(400, 'invalid_time');
  }
  const sql = `
    SELECT e.record_id FROM weighing_events e JOIN devices d ON d.id=e.device_id
    WHERE ${visible}
      AND (strpos(lower(d.name),lower($2))>0 OR strpos(lower(d.id),lower($2))>0)
      AND ($3::timestamptz IS NULL OR e.weighed_at >= $3) AND ($4::timestamptz IS NULL OR e.weighed_at < $4)
      AND (strpos(lower(e.user_id),lower($5))>0 OR strpos(lower(e.metadata->>'person_name'),lower($5))>0)
      AND ($6::timestamptz IS NULL OR (e.weighed_at,e.record_id) < ($6,$7::uuid))
    ORDER BY e.weighed_at DESC, e.record_id DESC LIMIT $8
  `;
  return { sql, args: [user.admin ? null : user.id, params.get('q') || '', params.get('start') || null,
    params.get('end') || null, params.get('person') || '', ...cursor, limit] };
}

export async function historyPage(pool, user, params) {
  // A JS Date truncates microseconds. Preserve the exact ordering key across requests.
  const page = pageSelection(user, params, pageSize + 1);
  const { rows } = await pool.query(`
    SELECT ${columns}, EXISTS(SELECT 1 FROM weighing_evidence p WHERE p.record_id=e.record_id) AS has_photo,
      to_char(e.weighed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS page_time
    FROM ${tables} JOIN (${page.sql}) current_page ON current_page.record_id=e.record_id
    ORDER BY e.weighed_at DESC, e.record_id DESC
  `, page.args);
  const last = rows[pageSize - 1];
  const nextCursor = rows.length > pageSize
    ? Buffer.from(last.page_time + '|' + last.record_id).toString('base64url') : null;
  return { records: rows.slice(0, pageSize).map(({ page_time, ...row }) => row), nextCursor };
}

export async function exportRows(pool, user, ids, params) {
  // Apply the selection only *after* the same page limit used by the console.
  // The photo viewer can request one visible record directly, without a page.
  const page = params ? pageSelection(user, params, pageSize) : null;
  const { rows } = await pool.query(`
    SELECT ${columns}, s.name AS station_name, octet_length(p.jpeg) AS photo_size
    FROM ${tables} JOIN stations s ON s.id=e.station_id
    LEFT JOIN weighing_evidence p ON p.record_id=e.record_id
    WHERE ${page ? `e.record_id IN (${page.sql}) AND e.record_id=ANY($9::uuid[])`
                 : `${visible} AND e.record_id=ANY($2::uuid[])`}
    ORDER BY e.weighed_at DESC, e.record_id DESC
  `, page ? [...page.args, ids] : [user.admin ? null : user.id, ids]);
  if (rows.length !== ids.length) throw new HttpError(404, 'record_not_found');
  return rows;
}

export async function exportPhotos(pool, user, ids) {
  const { rows } = await pool.query(`
    SELECT e.record_id, p.jpeg FROM weighing_events e JOIN weighing_evidence p USING(record_id)
    WHERE ${visible} AND e.record_id=ANY($2::uuid[])
  `, [user.admin ? null : user.id, ids]);
  if (rows.length !== ids.length) throw new HttpError(404, 'photo_not_found');
  return new Map(rows.map(row => [row.record_id, row.jpeg]));
}
