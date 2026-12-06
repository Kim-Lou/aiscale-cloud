import {readPost,passwordHash} from './accounts.js';
import { HttpError } from './ingest.js';

const lists = {
  devices: `SELECT d.id,d.name,d.enabled,d.last_seen_at,d.key_activated_at,
    (SELECT expires_at FROM device_pairings WHERE device_id=d.id AND expires_at>clock_timestamp()) AS pairing_expires_at,
    ARRAY(SELECT u.user_id FROM user_devices u WHERE u.device_id=d.id ORDER BY u.user_id) AS owners,
    (SELECT string_agg(p.name, ', ' ORDER BY p.id) FROM user_devices u JOIN platform_users p ON p.id=u.user_id WHERE u.device_id=d.id) AS owner_names
    FROM devices d WHERE d.deleted_at IS NULL AND ($1::text IS NULL OR EXISTS(SELECT 1 FROM user_devices x WHERE x.device_id=d.id AND x.user_id=$1)) ORDER BY d.id`,
  users: `SELECT u.id,u.name,u.admin,coalesce(string_agg(d.device_id, ', ' ORDER BY d.device_id),'') AS devices
          FROM platform_users u LEFT JOIN user_devices d ON d.user_id=u.id GROUP BY u.id ORDER BY u.id`,
  card: "SELECT code,person FROM operator_credentials WHERE kind='card' ORDER BY person,code",
};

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
    if(resource==='devices') {
      const ids=data.ids;
      if(!Array.isArray(ids)||!ids.length||ids.some(id=>typeof id!=='string'||!id.length)||
         typeof data.owner!=='string'||(data.name!==undefined&&(ids.length!==1||typeof data.name!=='string'||data.name.length>128)))
        throw new HttpError(400,'invalid_input');
      const client=await pool.connect();
      try {
        await client.query('BEGIN');
        result=await client.query('SELECT id FROM devices WHERE id=ANY($1::text[]) AND deleted_at IS NULL ORDER BY id FOR UPDATE',[ids]);
        if(result.rowCount!==ids.length) throw new HttpError(404,'not_found');
        if(data.name!==undefined) await client.query('UPDATE devices SET name=$2 WHERE id=$1',[ids[0],data.name.trim()]);
        await client.query('DELETE FROM user_devices WHERE device_id=ANY($1::text[])',[ids]);
        if(data.owner) await client.query('INSERT INTO user_devices(user_id,device_id) SELECT $1,unnest($2::text[])',[data.owner,ids]);
        await client.query('COMMIT');
      } catch(error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {client.release();}
    } else if(resource==='users' && data.action==='rename'){
      result=await pool.query('UPDATE platform_users SET name=$2 WHERE id=$1',[field('id'),field('name')]);
    } else if(resource==='users') {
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
      result=await pool.query('INSERT INTO platform_users(id,name,password_hash) VALUES ($1,$2,$3)',[field('id'),field('name'),hash]);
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
