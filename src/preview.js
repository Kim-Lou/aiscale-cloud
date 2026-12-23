import { deleteDevicePairing, issueDevicePairing } from './device-pairing.js';
import { correctEvent } from './correct-event.js';
import { deleteEvent } from './delete-event.js';
import { manageBinCatalog } from './bin-catalog.js';
import { wasteTypes } from '../config/waste-types.js';
import {qrManagement} from './qr.js';
import {auth,session,readPost} from './accounts.js';
import { manage } from './management.js';
import { readFileSync } from 'node:fs';
import { HttpError } from './ingest.js';

const recordPath = /^\/preview\/events\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:\/(photo|correction|delete))?$/i;

export function createPreview(pool, adminOrigin = '') {
  const publicUrl = adminOrigin ? new URL(adminOrigin) : null;
  if (publicUrl && (publicUrl.protocol !== 'https:' || adminOrigin !== publicUrl.origin)) {
    throw new Error('AISCALE_ADMIN_ORIGIN must be an HTTPS origin without a path');
  }
  const assets = new Map([
    ['/', ['../preview/index.html', 'text/html']],
    ['/favicon.svg', ['../preview/favicon.svg', 'image/svg+xml']],
    ['/console.css', ['../preview/console.css', 'text/css']],
  ]);
  return async (req, res, reply) => {
    if (publicUrl) {
      if (req.headers.host !== publicUrl.host) return false;
      req.aiscaleAdminOrigin = publicUrl.origin;
    } else if (req.socket.remoteAddress !== '127.0.0.1' ||
        !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? '')) return false;
    if (req.method === 'GET' && req.url === '/preview/') {
      res.writeHead(302, { location: '/', 'cache-control': 'no-store' });
      res.end();
      return true;
    }
    if (req.method==='GET' && assets.has(req.url)) {
      const [path, type] = assets.get(req.url);
      const page = readFileSync(new URL(path, import.meta.url));
      res.writeHead(200, {
        'content-type': type + '; charset=utf-8', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(page);
      return true;
    }
    if(req.url.startsWith('/auth/')){await auth(pool,req,res,reply);return true;}
    if(!req.url.startsWith('/manage/')&&!req.url.startsWith('/preview/'))return false;
    const user=await session(pool,req);
    if(!user)throw new HttpError(401,'login_required');
    if (req.url === '/manage/bin-types' || req.url.startsWith('/manage/bin-types/')) {
      await manageBinCatalog(pool,req,res,reply,user);
      return true;
    }
    if (req.url === '/manage/devices/delete') {
      await deleteDevicePairing(pool, req, reply, user);
      return true;
    }
    if (req.url === '/manage/device-pairings') {
      await issueDevicePairing(pool, req, reply, user);
      return true;
    }
    if(req.url==='/manage/card'||req.url==='/manage/qr'||req.url.startsWith('/manage/qr/')){
      await qrManagement(pool,req,res,reply,user);return true;
    }
    if(req.url.startsWith('/manage/')||req.url==='/preview/devices'){
      if(req.url==='/preview/devices'){req.url='/manage/devices';if(req.method!=='GET')throw new HttpError(405,'method');}
      await manage(pool,req,reply,user);return true;
    }
    const match = recordPath.exec(req.url);
    const action = match?.[2]?.toLowerCase();
    if (action === 'correction' || action === 'delete') {
      const apply = action === 'delete' ? deleteEvent : correctEvent;
      await apply(pool, user, match[1], await readPost(req));
      reply(200, { ok: true });
      return true;
    }
    if(req.method!=='GET')return false;
    if (req.url.split('?')[0] === '/preview/events') {
      const params=new URL(req.url,'http://localhost').searchParams;
      const { rows } = await pool.query(`
        SELECT d.name,e.record_id, j.state AS classification_state, e.station_id, device_id, user_id, metadata->>'person_name' AS person_name, weighed_at, (metadata->>'weighed_offset_minutes')::integer AS weighed_offset_minutes, weight_g,e.waste_type,recognized_bin AS bin_type,tare_g,net_g
        FROM weighing_events e JOIN devices d ON d.id=e.device_id LEFT JOIN classification_jobs j ON j.record_id=e.record_id
        WHERE e.deleted_at IS NULL
          AND (strpos(lower(d.name),lower($1))>0 OR strpos(lower(d.id),lower($1))>0)
          AND ($2::timestamptz IS NULL OR weighed_at >= $2) AND ($3::timestamptz IS NULL OR weighed_at < $3)
          AND ($4::text IS NULL OR EXISTS(SELECT 1 FROM site_account_access x WHERE x.user_id=$4 AND x.station_id=e.station_id))
          AND (strpos(lower(e.user_id),lower($5))>0 OR strpos(lower(e.metadata->>'person_name'),lower($5))>0)
        ORDER BY weighed_at DESC, e.record_id DESC LIMIT 100
      `,[params.get('q')||'',params.get('start')||null,params.get('end')||null,user.admin?null:user.id,params.get('person')||'']);
      const health = await pool.query("SELECT EXISTS(SELECT 1 FROM classifier_health WHERE ready AND seen_at>now()-interval '1 minute') AS ready");
      const bins = await pool.query('SELECT id FROM bin_types ORDER BY length(id),id');
      reply(200, { records: rows, modelReady:health.rows[0].ready, wasteTypes, binTypes:bins.rows.map(row=>row.id) });
      return true;
    }
    if (!match) return false;
    const id = match[1];
    if (action === 'photo') {
      const { rows: [row] } = await pool.query(
        'SELECT jpeg FROM weighing_evidence JOIN weighing_events USING(record_id) WHERE record_id=$1 AND deleted_at IS NULL AND ($2::text IS NULL OR station_id IN(SELECT station_id FROM site_account_access WHERE user_id=$2))', [id,user.admin?null:user.id],
      );
      if (!row) throw new HttpError(404, 'photo_not_found');
      res.writeHead(200, {
        'content-type': 'image/jpeg', 'content-length': row.jpeg.length,
        'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      });
      res.end(row.jpeg);
    } else {
      const { rows: [row] } = await pool.query(
        'SELECT record_id, received_at, metadata, waste_type FROM weighing_events WHERE record_id=$1 AND deleted_at IS NULL AND ($2::text IS NULL OR station_id IN(SELECT station_id FROM site_account_access WHERE user_id=$2))', [id,user.admin?null:user.id],
      );
      if (!row) throw new HttpError(404, 'record_not_found');
      reply(200, row);
    }
    return true;
  };
}
