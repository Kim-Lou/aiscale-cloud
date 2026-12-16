import { randomUUID } from 'node:crypto';
import {readPost,passwordHash} from './accounts.js';
import { HttpError } from './ingest.js';

const lists = {
  stations: "SELECT id, COALESCE(NULLIF(name, ''), id) AS name, address, manager, contact, owner_user_id, (SELECT name FROM platform_users WHERE id=owner_user_id) AS owner_name FROM stations ORDER BY name,id",
  devices: `SELECT d.id,d.name,d.enabled,d.last_seen_at,d.edge_version,d.key_activated_at,d.station_id,
    (SELECT COALESCE(NULLIF(s.name, ''), s.id) FROM stations s WHERE s.id=d.station_id) AS station_name,
    CASE
      WHEN NOT d.enabled THEN 'offline'
      WHEN d.last_seen_at IS NULL THEN 'never'
      WHEN d.last_seen_at <= statement_timestamp() - interval '5 minutes' THEN 'offline'
      ELSE 'online'
    END AS connection_status,
    (SELECT expires_at FROM device_pairings WHERE device_id=d.id AND expires_at>clock_timestamp()) AS pairing_expires_at
    FROM devices d WHERE d.deleted_at IS NULL AND ($1::text IS NULL OR EXISTS(SELECT 1 FROM site_device_access x WHERE x.device_id=d.id AND x.user_id=$1)) ORDER BY d.id`,
  users: `SELECT u.id,u.name,u.admin,
      ARRAY(SELECT m.station_id FROM station_memberships m WHERE m.user_id=u.id ORDER BY m.station_id) AS station_ids,
      ARRAY(SELECT COALESCE(NULLIF(s.name,''),s.id) FROM site_account_access a JOIN stations s ON s.id=a.station_id
            WHERE a.user_id=u.id ORDER BY s.name,s.id) AS station_names
    FROM platform_users u ORDER BY u.id`,
  card: "SELECT code,person FROM operator_credentials WHERE kind='card' ORDER BY person,code",
};

async function saveUserSites(pool, id, stationIds, account) {
  if (!Array.isArray(stationIds) || stationIds.some(site => typeof site !== 'string' || !site || site.length > 128))
    throw new HttpError(400, 'invalid_station');
  const sites = [...new Set(stationIds)];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (account) {
      await client.query('INSERT INTO platform_users(id,name,password_hash) VALUES ($1,$2,$3)', [id, account.name, account.hash]);
    } else {
      const user = await client.query('SELECT id FROM platform_users WHERE id=$1 FOR UPDATE', [id]);
      if (!user.rowCount) throw new HttpError(404, 'not_found');
      await client.query('DELETE FROM station_memberships WHERE user_id=$1', [id]);
    }
    try {
      await client.query('INSERT INTO station_memberships (user_id,station_id) SELECT $1,unnest($2::text[])', [id, sites]);
    } catch (error) {
      if (error.code === '23503') throw new HttpError(400, 'invalid_station');
      throw error;
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function manage(pool, req, reply,user) {
  const resource = req.url.slice('/manage/'.length);
  if (!Object.hasOwn(lists,resource)) throw new HttpError(404,'not_found');
  if(!user.admin && !['devices','qr'].includes(resource))throw new HttpError(403,'forbidden');
  if (req.method === 'GET') {
    reply(200,{rows:(await pool.query(lists[resource],['devices','qr'].includes(resource)?[user.admin?null:user.id]:[])).rows});
    return;
  }
  if(!user.admin && resource!=='qr')throw new HttpError(403,'forbidden');
  const data=await readPost(req);
  function field(key) {
    const value=data?.[key];
    if(typeof value!=='string'||!value.trim()||value.length>128) throw new HttpError(400,'invalid_input');
    return value.trim();
  }
  try {
    let result;
    if (resource === 'stations') {
      const values = ['name', 'address', 'manager', 'contact'].map(field);
      const owner = data.owner_user_id === '' ? null : field('owner_user_id');
      if (owner && !(await pool.query(
        'SELECT 1 FROM platform_users WHERE id=$1 AND password_hash IS NOT NULL', [owner],
      )).rowCount) throw new HttpError(400, 'invalid_owner');
      const create = data.action === 'create';
      if (!create && data.action !== 'update') throw new HttpError(400, 'invalid_action');
      const id = create ? 'site-' + randomUUID() : field('id');
      const change = create
        ? 'INSERT INTO stations (id,name,address,manager,contact,owner_user_id) VALUES ($1,$2,$3,$4,$5,$6)'
        : 'UPDATE stations SET name=$2,address=$3,manager=$4,contact=$5,owner_user_id=$6 WHERE id=$1';
      result = await pool.query(`WITH changed AS (${change} RETURNING id,owner_user_id),
        operator AS (INSERT INTO station_users (station_id,user_id)
          SELECT id,owner_user_id FROM changed WHERE owner_user_id IS NOT NULL ON CONFLICT DO NOTHING)
        SELECT id FROM changed`, [id, ...values, owner]);
      if (!result.rowCount) throw new HttpError(404, 'not_found');
      return reply(create ? 201 : 200, { id });
    } else if(resource==='devices') {
      if (!Array.isArray(data.ids) || data.ids.length !== 1 || typeof data.ids[0] !== 'string' ||
        typeof data.name !== 'string' || data.name.length > 128 || Object.hasOwn(data, 'owner'))
        throw new HttpError(400,'invalid_input');
      result = await pool.query('UPDATE devices SET name=$2 WHERE id=$1 AND deleted_at IS NULL', [data.ids[0], data.name.trim()]);
    } else if(resource==='users' && data.action==='rename'){
      result=await pool.query('UPDATE platform_users SET name=$2 WHERE id=$1',[field('id'),field('name')]);
    } else if(resource==='users') {
      if(data.action==='sites'){
        await saveUserSites(pool, field('id'), data.station_ids);
        return reply(200,{ok:true});
      }
      if(data.action==='create' && (typeof data.id!=='string'||!data.id.length||data.id.length>128||/[^A-Za-z0-9]/.test(data.id)))
        throw new HttpError(400,'invalid_account');
      const hash=await passwordHash(data.password);
      if(data.action==='reset'){
        const changed=await pool.query(`WITH changed AS (UPDATE platform_users SET password_hash=$2,password_version=password_version+1 WHERE id=$1 RETURNING id)
          , revoked AS (DELETE FROM web_sessions WHERE user_id IN(SELECT id FROM changed)) SELECT id FROM changed`,[field('id'),hash]);
        if(!changed.rowCount)throw new HttpError(404,'not_found');
        return reply(200,{ok:true});
      }
      if(data.action!=='create') throw new HttpError(400,'invalid_action');
      await saveUserSites(pool, field('id'), data.station_ids === undefined ? [] : data.station_ids, { name: field('name'), hash });
      return reply(200,{ok:true});
    } else {
      result=await pool.query('INSERT INTO operator_credentials(kind,code,person) VALUES ($1,$2,$3)',[resource,field('code'),field('person')]);
    }
    if(!result.rowCount && data.action!=='bind') throw new HttpError(404,'not_found');
    reply(200,{ok:true});
  } catch(error) {
    if(error.code==='23505') throw new HttpError(409,'already_exists');
    if(error.code==='23503') throw new HttpError(400,'unknown_device_or_user');
    throw error;
  }
}
