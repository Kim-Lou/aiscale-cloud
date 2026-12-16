import {randomBytes, scrypt, timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
import {HttpError, sha256} from './ingest.js';
const derive=promisify(scrypt);
export async function passwordHash(password){
  if(typeof password!=='string'||password.length<12||password.length>128)throw new HttpError(400,'password_length');
  const salt=randomBytes(16).toString('hex');
  return salt+':'+(await derive(password,salt,64)).toString('hex');
}
export async function readPost(req,limit=65536){
  const origin=req.aiscaleAdminOrigin || 'http://'+req.headers.host;
  if(req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json')throw new HttpError(403,'forbidden');
  return readJson(req,limit);
}
export async function readJson(req,limit){
  const chunks=[];let size=0;
  for await(const chunk of req){size+=chunk.length;if(size>limit)throw new HttpError(413,'too_large');chunks.push(chunk);}
  let data;
  try{data=JSON.parse(Buffer.concat(chunks).toString());}catch{}
  if(!data||Array.isArray(data)||typeof data!=='object')throw new HttpError(400,'invalid_input');
  return data;
}
const eligible='(u.admin OR EXISTS(SELECT 1 FROM site_account_access a WHERE a.user_id=u.id))';
function cookieHash(req){return sha256(/(?:^|; *)aiscale_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie||'')?.[1]||'');}
export async function session(pool,req){
  return (await pool.query(`SELECT u.id,u.admin FROM web_sessions s JOIN platform_users u ON u.id=s.user_id
    WHERE s.token_hash=$1 AND s.password_version=u.password_version AND s.expires_at>now() AND ${eligible}`,[cookieHash(req)])).rows[0];
}
let attempts=[];
export async function auth(pool,req,res,reply){
  const cookieAttributes='; Path=/; HttpOnly; SameSite=Strict'+(req.aiscaleAdminOrigin?'; Secure':'');
  if(req.url==='/auth/status'&&req.method==='GET'){
    const user=await session(pool,req);
    return reply(200,{user:user||null,setup:!(await pool.query('SELECT 1 FROM platform_users WHERE admin')).rowCount});
  }
  const data=await readPost(req);
  if(req.url==='/auth/logout'){
    await pool.query('DELETE FROM web_sessions WHERE token_hash=$1',[cookieHash(req)]);
    res.setHeader('Set-Cookie','aiscale_session=; Max-Age=0'+cookieAttributes);
    return reply(200,{ok:true});
  }
  if(!['/auth/setup','/auth/login'].includes(req.url))throw new HttpError(404,'not_found');
  attempts=attempts.filter(time=>Date.now()-time<60000);
  if(attempts.length>=30)throw new HttpError(429,'try_later');
  attempts.push(Date.now());
  if(typeof data.id!=='string'||!data.id.trim()||data.id.length>128||typeof data.password!=='string'||data.password.length>128)throw new HttpError(400,'invalid_input');
  const id=data.id.trim();
  if(req.url==='/auth/setup'){
    const hash=await passwordHash(data.password);
    try{
      const created=await pool.query('INSERT INTO platform_users(id,name,password_hash,admin) SELECT $1,$1,$2,true WHERE NOT EXISTS(SELECT 1 FROM platform_users WHERE admin)',[id,hash]);
      if(!created.rowCount)throw new HttpError(409,'admin_exists');
    }catch(e){if(e.code==='23505')throw new HttpError(409,'already_exists');throw e;}
  }
  const user=(await pool.query('SELECT id,password_hash FROM platform_users WHERE id=$1',[id])).rows[0];
  const [salt,hash]=user?.password_hash?.split(':')||['unused','00'.repeat(64)];
  const valid=timingSafeEqual(await derive(data.password,salt,64),Buffer.from(hash,'hex'));
  if(!valid||!user?.password_hash)throw new HttpError(401,'invalid_login');
  const token=randomBytes(32).toString('hex');
  const issued=await pool.query(`INSERT INTO web_sessions SELECT $1,u.id,now()+interval '8 hours',u.password_version FROM platform_users u
    WHERE u.id=$2 AND u.password_hash=$3 AND ${eligible} FOR SHARE OF u`,[sha256(token),id,user.password_hash]);
  if(!issued.rowCount)throw new HttpError(403,'device_required');
  res.setHeader('Set-Cookie','aiscale_session='+token+'; Max-Age=28800'+cookieAttributes);
  reply(200,{ok:true});
}
