import { createHmac } from 'node:crypto';
import { readJson } from './accounts.js';
import { activateDevicePairing, redeemDevicePairing } from './device-pairing.js';
import {startClassifier} from './classifier.js';
import { createServer } from 'node:http';
import pg from 'pg';
import { createPreview } from './preview.js';
import { commitEvent, HttpError, parseUpload, sha256, validateUpload } from './ingest.js';

async function heartbeatVersion(req) {
  // Older clients send an empty body. Optional metadata must not suppress liveness.
  try {
    const { edge_version: version } = await readJson(req, 1024);
    return typeof version === 'string' && /^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$/.test(version) ? version : null;
  } catch (error) {
    if (error instanceof HttpError && error.status === 400) return null;
    throw error;
  }
}

export function makeServer(pool, { preview = false, adminOrigin = '' } = {}) {
  const servePreview = preview ? createPreview(pool, adminOrigin) : null;
  return createServer({ requestTimeout: 30000 }, async (req, res) => {
    function reply(status, body) {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    }
    try {
      if (servePreview && await servePreview(req, res, reply)) return;
      if (req.method === 'GET' && req.url === '/healthz') {
        await pool.query('SELECT 1 FROM schema_migrations WHERE version = 21').then(({ rowCount }) => {
          if (!rowCount) throw new Error('schema not migrated');
        });
        reply(200, { status: 'ok' });
        return;
      }
      if (req.method === 'POST' && req.url === '/api/v2/device/pair') {
        await redeemDevicePairing(pool, req, reply);
        return;
      }
      if (req.method === 'POST' && req.url === '/api/v2/device/pair/activate') {
        await activateDevicePairing(pool, req, reply);
        return;
      }
      const cardSnapshot = req.url === '/api/v2/device/card-snapshot';
      const snapshot = cardSnapshot || req.url === '/api/v2/device/qr-snapshot';
      const heartbeat = req.url === '/api/v2/device/heartbeat';
      const cardSession = req.url === '/api/v2/device/verify-card-session';
      const session = cardSession || req.url === '/api/v2/device/verify-qr-session';
      const badgeKind = cardSnapshot || cardSession || req.url === '/api/v2/device/verify-card' ? 'card'
        : (session || req.url === '/api/v2/device/verify-qr') ? 'qr' : null;
      if (req.method !== 'POST' || (!badgeKind && !heartbeat && !snapshot && req.url !== '/api/v2/weighing-events')) {
        throw new HttpError(404, 'not_found');
      }
      const token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? '')?.[1];
      if (!token) throw new HttpError(401, 'invalid_device');
      const tokenHash = sha256(token);
      if (heartbeat) {
        const version = await heartbeatVersion(req);
        const { rows } = await pool.query(
          `UPDATE devices SET last_seen_at = clock_timestamp(), edge_version = COALESCE($2, edge_version)
           WHERE token_sha256 = $1 AND enabled RETURNING id AS device_id, last_seen_at, edge_version`,
          [tokenHash, version],
        );
        if (!rows.length) throw new HttpError(401, 'invalid_device');
        reply(200, rows[0]);
        return;
      }
      if (snapshot || badgeKind) {
        let code = null;
        if (snapshot) {
          req.resume();
        } else {
          const chunks = [];
          let size = 0;
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 4096) throw new HttpError(413, 'too_large');
            chunks.push(chunk);
          }
          try { code = JSON.parse(Buffer.concat(chunks)).code; } catch {}
          if (typeof code !== 'string' || !code.length) throw new HttpError(400, 'invalid_input');
        }
        const { rows: [result] } = await pool.query(`
          WITH device AS (
            SELECT id, station_id, max_weight_g FROM devices WHERE token_sha256=$1 AND enabled
          ), allowed AS (
            SELECT b.id::text AS user_id, b.person, b.token, d.station_id
            FROM device d JOIN qr_devices x ON x.device_id=d.id
            JOIN qr_badges b ON x.badge=b.id LEFT JOIN platform_users p ON b.creator=p.id
            WHERE b.kind=$3 AND b.enabled AND ($2::text IS NULL OR b.token=$2)
              AND (b.kind='card' OR p.admin OR EXISTS(
                SELECT 1 FROM site_device_access u WHERE u.user_id=b.creator AND u.device_id=d.id))
          ), operators AS (
            INSERT INTO station_users (station_id, user_id)
            SELECT a.station_id, a.user_id FROM allowed a
            WHERE $4::boolean AND NOT EXISTS (
              SELECT 1 FROM station_users u WHERE u.station_id=a.station_id AND u.user_id=a.user_id)
            ON CONFLICT DO NOTHING
          )
          SELECT d.id AS device_id, d.station_id, d.max_weight_g,
                 COALESCE((SELECT json_agg(json_build_object('user_id', user_id, 'person', person,
                   'token', token)) FROM allowed), '[]') AS badges
          FROM device d`, [tokenHash, code, badgeKind ?? 'qr', session || snapshot]);
        if (!result) throw new HttpError(401, 'invalid_device');
        const { badges, ...device } = result;
        if (snapshot) {
          reply(200, { ...device, badges: badges.map(({ token: code, ...badge }) =>
            ({ ...badge, digest: cardSnapshot
              ? createHmac('sha256', token).update(code).digest('hex') : sha256(code) })) });
          return;
        }
        if (cardSession && !badges.length && /^[ -~]{1,128}$/.test(code) && code.trim() === code && code.length % 43 !== 0) {
          // A known card that is disabled or assigned elsewhere must stay denied.
          const pending = await pool.query(`
            INSERT INTO pending_cards(code,device_id)
            SELECT $1,id FROM devices WHERE id=$2 AND token_sha256=$3 AND enabled
              AND NOT EXISTS (SELECT 1 FROM qr_badges WHERE kind='card' AND token=$1)
            ON CONFLICT(code) DO UPDATE SET device_id=EXCLUDED.device_id,seen_at=now()`,
            [code,device.device_id,tokenHash]);
          if (pending.rowCount) throw new HttpError(403, 'card_pending');
        }
        if (!badges.length) throw new HttpError(403, badgeKind + '_denied');
        const { person, user_id } = badges[0];
        reply(200, session ? { person, user_id, ...device } : { person });
        return;
      }
      const event = validateUpload(await parseUpload(req));
      const result = await commitEvent(pool, tokenHash, event);
      reply(result.created ? 201 : 200, result.receipt);
    } catch (error) {
      req.resume();
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      if (error instanceof HttpError) {
        if (error.message === 'event_content_conflict') console.warn('weighing_event_content_conflict');
        reply(error.status, { error: error.message });
      } else {
        console.error('weighing_service_failure', error.code ?? error.name);
        reply(503, { error: 'service_unavailable' });
      }
    }
  });
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL required');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000 });
  pool.on('error', (error) => console.error('database_connection_error', error.code ?? error.name));
  const adminOrigin = process.env.AISCALE_ADMIN_ORIGIN || '';
  const server = makeServer(pool, { preview: process.env.AISCALE_PREVIEW === '1' || Boolean(adminOrigin), adminOrigin });
  let stopClassifier;
  server.listen(Number(process.env.PORT ?? '8080'), process.env.AISCALE_BIND_HOST || '127.0.0.1',()=>{ stopClassifier=startClassifier(); });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => { stopClassifier?.(); server.close(() => pool.end()); });
  }
}
