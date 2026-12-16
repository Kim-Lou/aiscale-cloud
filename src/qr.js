import {randomBytes} from 'node:crypto';
import QRCode from 'qrcode';
import {readPost} from './accounts.js';
import {HttpError} from './ingest.js';

// A member may manage a badge only while every assigned device remains in scope.
const scope=`($1::text IS NULL OR (b.creator=$1 AND EXISTS(SELECT 1 FROM qr_devices WHERE badge=b.id)
 AND NOT EXISTS(SELECT 1 FROM qr_devices x WHERE x.badge=b.id AND NOT EXISTS
 (SELECT 1 FROM site_device_access u WHERE u.user_id=$1 AND u.device_id=x.device_id))))`;
export async function qrManagement(pool,req,res,reply,user){
  const owner=user.admin?null:user.id;
  const card=req.url==='/manage/card';
  const kind=card?'card':'qr';
  if(card&&!user.admin)throw new HttpError(403,'forbidden');
  const base=card||req.url==='/manage/qr';
  const image=/^\/manage\/qr\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.png$/.exec(req.url);
  if(!base&&!image)throw new HttpError(404,'not_found');
  if(req.method==='GET' && image){
    const {rows:[row]}=await pool.query('SELECT token FROM qr_badges b WHERE '+scope+" AND kind='qr' AND id=$2",[owner,image[1]]);
    if(!row)throw new HttpError(404,'not_found');
    const png=await QRCode.toBuffer(row.token,{width:512,margin:4,errorCorrectionLevel:'M'});
    res.writeHead(200,{'Content-Type':'image/png','Cache-Control':'no-store','Content-Disposition':'attachment; filename="aiscale-'+image[1]+'.png"','X-Content-Type-Options':'nosniff'});
    res.end(png);return;
  }
  if(!base)throw new HttpError(405,'method');
  if(req.method==='GET'){
    const {rows}=await pool.query(`SELECT b.id,b.person,b.enabled,${card?'b.token AS code,':''}ARRAY(SELECT device_id FROM qr_devices WHERE badge=b.id ORDER BY device_id) AS devices,
      ARRAY(SELECT (SELECT string_agg(p.name, ', ' ORDER BY p.id)
                    FROM site_device_access u JOIN platform_users p ON p.id=u.user_id WHERE u.device_id=x.device_id)
            FROM qr_devices x WHERE x.badge=b.id ORDER BY x.device_id) AS device_owners
      FROM qr_badges b WHERE ${scope} AND b.kind=$2 ORDER BY b.person,b.id`,[owner,kind]);
    if(card){
      const {rows:pending}=await pool.query(`SELECT code,device_id,seen_at FROM pending_cards p
        WHERE NOT EXISTS (SELECT 1 FROM qr_badges b WHERE b.kind='card' AND b.token=p.code)
        ORDER BY seen_at DESC`);
      return reply(200,{rows,pending});
    }
    return reply(200,{rows});
  }
  const data=await readPost(req);
  if(!['register','update','status'].includes(data.action))throw new HttpError(400,'invalid_action');
  if(data.action!=='register'&&!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(data.id))throw new HttpError(400,'invalid_id');
  const db=await pool.connect();
  try{
    await db.query('BEGIN');
    let id=data.id;
    if(data.action!=='register'){
      if(!(await db.query('SELECT id FROM qr_badges b WHERE '+scope+' AND id=$2 AND kind=$3 FOR UPDATE',[owner,id,kind])).rowCount)throw new HttpError(404,'not_found');
    }
    if(data.action==='status'){
      if(typeof data.enabled!=='boolean')throw new HttpError(400,'invalid_state');
      await db.query('UPDATE qr_badges SET enabled=$2 WHERE id=$1',[id,data.enabled]);
    }else{
      if(typeof data.person!=='string'||!data.person.trim()||data.person.length>128||!Array.isArray(data.devices)||!data.devices.length||data.devices.some(d=>typeof d!=='string'))throw new HttpError(400,'invalid_input');
      const ids=[...new Set(data.devices)];
      const allowed=await db.query(`SELECT d.id FROM devices d WHERE d.id=ANY($2::text[]) AND d.deleted_at IS NULL AND
        ($1::text IS NULL OR EXISTS(SELECT 1 FROM site_device_access u WHERE u.user_id=$1 AND u.device_id=d.id)) ORDER BY d.id FOR SHARE`,[owner,ids]);
      if(allowed.rowCount!==ids.length)throw new HttpError(403,'forbidden');
      if(data.action==='register'){
        if(card&&(typeof data.code!=='string'||!data.code.trim()||data.code.length>128))throw new HttpError(400,'invalid_card');
        const token=card?data.code.trim():randomBytes(32).toString('base64url');
        const created=await db.query('INSERT INTO qr_badges(kind,token,person,creator) VALUES($1,$2,$3,$4) RETURNING id',[kind,token,data.person.trim(),user.id]);
        id=created.rows[0].id;
        if(card)await db.query('DELETE FROM pending_cards WHERE code=$1',[token]);
      }else{
        await db.query('UPDATE qr_badges SET person=$2 WHERE id=$1',[id,data.person.trim()]);
        await db.query('DELETE FROM qr_devices WHERE badge=$1',[id]);
      }
      await db.query('INSERT INTO qr_devices SELECT $1,unnest($2::text[])',[id,ids]);
    }
    await db.query('COMMIT');reply(200,{id});
  }catch(error){await db.query('ROLLBACK');if(error.code==='23505')throw new HttpError(409,'already_exists');throw error;}finally{db.release();}
}
