import { pipeline } from 'node:stream/promises';
import { readPost } from './accounts.js';
import { HttpError, sha256 } from './ingest.js';
import { exportRows, exportPhotos, pageSize, recordId } from './weighing-history.js';
import { makeCsv, makeXlsx } from './export-sheet.js';
import { storedZipSize, ZipWriter } from './zip.js';

const photoLimit = 100 * 1024 * 1024;
const types = {
  csv: 'text/csv; charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  jpg: 'image/jpeg',
  photos: 'application/zip',
  bundle: 'application/zip',
};

async function history(pool, user, cursor) {
  if (cursor !== null && (!/^[1-9]\d{0,18}$/.test(cursor) || BigInt(cursor) > 9223372036854775807n)) {
    throw new HttpError(400, 'invalid_cursor');
  }
  const { rows } = await pool.query(`
    SELECT id, created_at, actor, format, filename, record_count, photo_count, byte_count,
      CASE WHEN status='started' AND created_at < now()-interval '15 minutes'
           THEN 'interrupted' ELSE status END AS status
    FROM weighing_export_audit
    WHERE ($1::text IS NULL OR actor=$1) AND ($2::bigint IS NULL OR id<$2)
    ORDER BY id DESC LIMIT 21
  `, [user.admin ? null : user.id, cursor]);
  return { items: rows.slice(0, 20), nextCursor: rows.length > 20 ? rows[19].id : null };
}

function validate({ ids, format, locale, snapshot, page = '', ...extra }, preview) {
  if (!Array.isArray(ids) || !ids.length) throw new HttpError(400, 'empty');
  if (ids.length > pageSize) throw new HttpError(413, 'export_too_large');
  if (ids.some(id => typeof id !== 'string' || !recordId.test(id)) ||
      new Set(ids.map(id => id.toLowerCase())).size !== ids.length ||
      typeof format !== 'string' || !Object.hasOwn(types, format) ||
      !['zh-CN', 'en'].includes(locale) || Object.keys(extra).length || typeof page !== 'string' ||
      (format === 'jpg' && (preview || ids.length !== 1)) ||
      (preview || format === 'jpg' ? snapshot !== undefined :
        typeof snapshot !== 'string' || !/^[0-9a-f]{64}$/.test(snapshot))) {
    throw new HttpError(400, 'invalid_input');
  }
}

function stamp(date) {
  return date.toISOString().slice(0, 19).replace('T', '_').replace(/[-:]/g, '');
}

function photoPath(row) {
  const device = row.device_id.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 64);
  const local = new Date(row.weighed_at.getTime() + (row.weighed_offset_minutes ?? 0) * 60000);
  return 'Photos/' + device + '_' + stamp(local) + '_' + row.record_id + '.jpg';
}

function prepare(rows, format, locale) {
  const photos = rows.filter(row => row.photo_size);
  const photoBytes = photos.reduce((sum, row) => sum + row.photo_size, 0);
  for (const row of rows) row.photo_path = row.photo_size ? photoPath(row) : null;
  const archive = format === 'bundle' || format === 'photos';
  const problem = archive && photoBytes > photoLimit ? 'photo_limit'
    : format === 'photos' && !photos.length ? 'no_photos' : null;
  const files = [];
  if (format === 'xlsx' || format === 'bundle') {
    files.push({ name: 'Weighing_Records.xlsx', data: makeXlsx(rows, locale, archive) });
  }
  if (format === 'csv' || format === 'bundle') {
    files.push({ name: 'Weighing_Records.csv', data: makeCsv(rows, locale) });
  }
  if (archive && photos.length < rows.length) {
    const missing = rows.filter(row => !row.photo_size).map(row => row.record_id);
    const title = locale === 'en' ? 'Record ID (missing photo)' : '缺少图片的记录编号';
    files.push({ name: 'Missing_Photos.csv', data: Buffer.from('\uFEFF' + [title, ...missing, ''].join('\r\n')) });
  }
  const estimatedBytes = archive ? storedZipSize([
    ...files.map(file => ({ name: file.name, size: file.data.length })),
    ...photos.map(row => ({ name: row.photo_path, size: row.photo_size })),
  ]) : format === 'jpg' ? photoBytes : files[0].data.length;
  const snapshot = sha256(JSON.stringify([format, locale, rows]));
  return {
    summary: { count: rows.length, photoCount: photos.length, photoBytes, estimatedBytes, snapshot, problem },
    files, photos: archive || format === 'jpg' ? photos : [], archive,
  };
}

// Fetch only a few JPEGs at a time. Recheck visibility for every batch, and
// never keep a database transaction open waiting for a slow download.
async function* content(pool, user, { files, photos, archive }) {
  const zip = archive ? new ZipWriter() : null;
  for (const { name, data } of files) {
    if (zip) yield* zip.add(name, data);
    else yield data;
  }
  for (let i = 0; i < photos.length; i += 5) {
    const batch = photos.slice(i, i + 5);
    const images = await exportPhotos(pool, user, batch.map(row => row.record_id));
    for (const row of batch) {
      const jpeg = images.get(row.record_id);
      if (jpeg.length !== row.photo_size) throw new HttpError(409, 'records_changed');
      if (zip) yield* zip.add(row.photo_path, jpeg);
      else yield jpeg;
    }
  }
  if (zip) yield* zip.finish();
}

async function send(pool, user, res, format, job) {
  const { summary, archive, photos } = job;
  const prefix = format === 'photos' ? 'Weighing_Photos_' : 'Weighing_Records_';
  const filename = format === 'jpg' ? photos[0].photo_path.slice('Photos/'.length)
    : prefix + stamp(new Date()) + (archive ? '.zip' : '.' + format);
  const { rows: [audit] } = await pool.query(`
    INSERT INTO weighing_export_audit(actor,format,filename,record_count,photo_count)
    VALUES ($1,$2,$3,$4,$5) RETURNING id
  `, [user.id, format, filename, summary.count, photos.length]);
  let status = 'failed';
  try {
    res.writeHead(200, {
      'content-type': types[format], 'content-length': summary.estimatedBytes,
      'content-disposition': 'attachment; filename="' + filename + '"',
      'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
    });
    await pipeline(content(pool, user, job), res, { signal: AbortSignal.timeout(15 * 60 * 1000) });
    status = 'success';
  } catch (error) {
    if (!['ERR_STREAM_PREMATURE_CLOSE','ABORT_ERR','ECONNRESET','EPIPE'].includes(error.code)) throw error;
    status = 'interrupted';
  } finally {
    await pool.query('UPDATE weighing_export_audit SET status=$2, byte_count=$3 WHERE id=$1',
      [audit.id, status, status === 'success' ? summary.estimatedBytes : 0]);
  }
}

export async function handleExport(pool, user, req, res, reply) {
  const { pathname, searchParams } = new URL(req.url, 'http://localhost');
  if (pathname === '/preview/events/export/history' && req.method === 'GET') {
    return reply(200, await history(pool, user, searchParams.get('cursor')));
  }
  const preview = pathname === '/preview/events/export/preview';
  if (!preview && pathname !== '/preview/events/export') throw new HttpError(404, 'not_found');
  const input = await readPost(req);
  validate(input, preview);
  const { ids, format, locale, snapshot } = input;
  const rows = await exportRows(pool, user, ids, format === 'jpg' ? null : new URLSearchParams(input.page));
  const job = prepare(rows, format, locale);
  const { summary } = job;
  if (preview) return reply(200, summary);
  if (format === 'jpg') {
    if (!summary.photoCount) throw new HttpError(404, 'photo_not_found');
  } else if (snapshot !== summary.snapshot) throw new HttpError(409, 'records_changed');
  if (summary.problem) throw new HttpError(summary.problem === 'photo_limit' ? 413 : 400, summary.problem);
  await send(pool, user, res, format, job);
}
