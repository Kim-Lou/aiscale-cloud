import { createHash, randomUUID } from 'node:crypto';
import Busboy from '@fastify/busboy';
import jpeg from 'jpeg-js';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const maxImage = 2 * 1024 * 1024;
const identityFields = ['device_id', 'station_id', 'user_id'];
const dateFields = ['scanned_at', 'weighed_at', 'photo_requested_at', 'photo_received_at'];
const revisionFields = ['identity_revision', 'calibration_revision', 'config_revision'];
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}$/;
const utc = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseUpload(req) {
  return new Promise((resolve, reject) => {
    if (!/^multipart\/form-data(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
      reject(new HttpError(400, 'expected_multipart'));
      return;
    }
    let parser;
    try {
      parser = new Busboy({ headers: req.headers, limits: {
        files: 1, fields: 1, fieldSize: 8192, fileSize: maxImage + 1, parts: 3,
      } });
    } catch {
      reject(new HttpError(400, 'invalid_multipart'));
      return;
    }
    let metadata;
    let image;
    let failure;
    let bytes = 0;
    function fail(status, message) {
      failure ??= new HttpError(status, message);
    }
    req.on('aborted', () => reject(new HttpError(400, 'request_aborted')));
    req.on('error', reject);
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxImage + 16384) {
        fail(413, 'request_too_large');
        req.unpipe(parser);
        parser.destroy();
        reject(failure);
      }
    });
    parser.on('field', (name, value, nameTruncated, truncated) => {
      if (truncated || nameTruncated) fail(413, 'metadata_too_large');
      if (name !== 'metadata') fail(400, 'unexpected_field');
      metadata = value;
    });
    parser.on('file', (name, stream, _filename, _encoding, mime) => {
      if (name !== 'image' || mime !== 'image/jpeg') fail(422, 'expected_jpeg');
      const chunks = [];
      stream.on('limit', () => fail(413, 'image_too_large'));
      stream.on('error', () => fail(400, 'invalid_image_part'));
      stream.on('data', (chunk) => chunks.push(chunk));
      stream.on('end', () => { image = Buffer.concat(chunks); });
    });
    for (const name of ['filesLimit', 'fieldsLimit', 'partsLimit']) {
      parser.on(name, () => fail(400, 'unexpected_parts'));
    }
    parser.on('error', () => reject(failure ?? new HttpError(400, 'invalid_multipart')));
    parser.on('finish', () => {
      if (failure) reject(failure);
      else if (!metadata || !image) reject(new HttpError(400, 'missing_metadata_or_image'));
      else resolve({ metadata, image });
    });
    req.pipe(parser);
  });
}

function validDate(value) {
  if (typeof value !== 'string' || !utc.test(value)) return false;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return false;
  return date.toISOString().slice(0, 19) === value.slice(0, 19);
}

export function validateUpload(upload) {
  let value;
  try { value = JSON.parse(upload.metadata); } catch {
    throw new HttpError(400, 'invalid_metadata_json');
  }
  const fields = [
    'schema_version', 'event_id', ...identityFields, ...dateFields, 'weight_g',
    'photo_sha256', 'photo_size_bytes', 'identity_mode', ...revisionFields,
  ];
  if (value && Object.hasOwn(value, 'photo_captured_at')) fields.push('photo_captured_at');
  if (value && Object.hasOwn(value, 'weighed_offset_minutes')) {
    const offset=value.weighed_offset_minutes;
    if (!Number.isInteger(offset) || Math.abs(offset)>840) throw new HttpError(422,'invalid_metadata');
    fields.push('weighed_offset_minutes');
  }
  if (value && Object.hasOwn(value, 'person_name')) {
    if(typeof value.person_name!=='string'||!value.person_name.trim()||value.person_name.length>128)throw new HttpError(422,'invalid_metadata');
    fields.push('person_name');
  }
  if (!value || Array.isArray(value) || typeof value !== 'object' ||
      Object.keys(value).length !== fields.length || fields.some((field) => !Object.hasOwn(value, field)) ||
      value.schema_version !== 2 || typeof value.event_id !== 'string' || !uuid.test(value.event_id) ||
      [...identityFields, ...revisionFields].some((field) =>
        typeof value[field] !== 'string' || !identifier.test(value[field])) ||
      !['online', 'offline'].includes(value.identity_mode) ||
      !Number.isInteger(value.weight_g) || value.weight_g <= 0 || value.weight_g > 2147483647 ||
      !dateFields.every((field) => validDate(value[field])) ||
      (Object.hasOwn(value, 'photo_captured_at') && !validDate(value.photo_captured_at))) {
    throw new HttpError(422, 'invalid_metadata');
  }
  if (Date.parse(value.weighed_at) < Date.parse(value.scanned_at) ||
      Date.parse(value.photo_requested_at) < Date.parse(value.scanned_at) ||
      Date.parse(value.photo_received_at) < Date.parse(value.photo_requested_at)) {
    throw new HttpError(422, 'invalid_event_time_order');
  }
  if (upload.image.length > maxImage) throw new HttpError(413, 'image_too_large');
  if (value.photo_size_bytes !== upload.image.length || value.photo_sha256 !== sha256(upload.image)) {
    throw new HttpError(422, 'image_digest_mismatch');
  }
  try {
    jpeg.decode(upload.image, {
      useTArray: true, tolerantDecoding: false, maxResolutionInMP: 12, maxMemoryUsageInMB: 64,
    });
  } catch {
    throw new HttpError(422, 'invalid_jpeg');
  }
  const metadata = Object.fromEntries(fields.map((field) => [field, value[field]]));
  metadata.event_id = metadata.event_id.toLowerCase();
  return { metadata, digest: sha256(JSON.stringify(metadata)), image: upload.image };
}

export async function commitEvent(pool, tokenHash, { metadata: m, digest, image }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [device] } = await client.query(
      'SELECT id, station_id, max_weight_g FROM devices WHERE token_sha256 = $1 AND enabled FOR SHARE', [tokenHash],
    );
    if (!device) throw new HttpError(401, 'invalid_device');
    if (device.id !== m.device_id || device.station_id !== m.station_id) {
      throw new HttpError(403, 'device_scope_mismatch');
    }
    // Include logically deleted records so retries receive the original receipt without restoring history.
    let { rows: [row] } = await client.query(
      'SELECT record_id, metadata_sha256, received_at FROM weighing_events WHERE device_id = $1 AND event_id = $2',
      [device.id, m.event_id],
    );
    let created = false;
    if (!row) {
      if (m.weight_g > device.max_weight_g) throw new HttpError(422, 'weight_out_of_range');
      const user = await client.query(
        'SELECT 1 FROM station_users WHERE station_id = $1 AND user_id = $2 FOR KEY SHARE',
        [device.station_id, m.user_id],
      );
      if (!user.rowCount) throw new HttpError(422, 'unknown_station_user');
      ({ rows: [row] } = await client.query(
        `INSERT INTO weighing_events
         (device_id, station_id, event_id, record_id, user_id, weighed_at, weight_g, metadata, metadata_sha256)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (device_id, event_id) DO NOTHING
         RETURNING record_id, metadata_sha256, received_at`,
        [device.id, device.station_id, m.event_id, randomUUID(), m.user_id, m.weighed_at, m.weight_g, m, digest],
      ));
      if (row) {
        await client.query('INSERT INTO weighing_evidence VALUES ($1,$2)', [row.record_id, image]);
        await client.query('INSERT INTO classification_jobs(record_id) VALUES ($1)',[row.record_id]);
        created = true;
      } else {
        ({ rows: [row] } = await client.query(
          'SELECT record_id, metadata_sha256, received_at FROM weighing_events WHERE device_id = $1 AND event_id = $2',
          [device.id, m.event_id],
        ));
      }
    }
    if (row.metadata_sha256 !== digest) throw new HttpError(409, 'event_content_conflict');
    await client.query('COMMIT');
    return { created, receipt: {
      event_id: m.event_id, record_id: row.record_id, received_at: row.received_at, status: 'committed',
    } };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
