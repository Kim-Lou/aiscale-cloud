import {applyBinResult} from '../src/apply-bin-result.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import pg from 'pg';
import jpeg from 'jpeg-js';
import {makeServer} from '../src/server.js';
import {migrate} from '../src/migrate.js';

test('account setup, site membership and isolation, QR assignment and password reset',async()=>{
  const connectionString=process.env.TEST_DATABASE_URL;
  assert.ok(connectionString);
  const admin=new pg.Pool({connectionString});
  const schema='acct_'+randomBytes(8).toString('hex');
  await admin.query('CREATE SCHEMA '+schema);
  const db=new pg.Pool({connectionString,options:'-c search_path='+schema});
  const server=makeServer(db,{preview:true});
  try{
    await migrate(db);
    await db.query("INSERT INTO stations VALUES ('s'),('otherSite'); INSERT INTO devices(id,station_id,token_sha256,max_weight_g) VALUES ('d','s','1',10),('other','otherSite','2',10)");
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const origin='http://127.0.0.1:'+server.address().port;
    const call=(url,body,cookie='')=>fetch(origin+url,{method:body?'POST':'GET',headers:{origin,cookie,'Content-Type':'application/json'},body:body&&JSON.stringify(body)});
    const password=randomBytes(18).toString('hex');
    const setup=await call('/auth/setup',{id:'root',password});
    assert.equal(setup.status,200);
    const root=setup.headers.get('set-cookie').split(';')[0];
    assert.equal((await call('/auth/setup',{id:'extra',password})).status,409);
    for(const id of ['user_1','user-1','用户1',' user1','user1 ','Ａ1','a@b']){
      const invalid=await call('/manage/users',{id,name:'Member',password,action:'create'},root);
      assert.equal(invalid.status,400);
      assert.equal((await invalid.json()).error,'invalid_account');
    }
    const account={id:'member',password};
    assert.equal((await call('/manage/users',{...account,name:'Member',action:'create'},root)).status,200);
    const assign = (id, owner_user_id) => call('/manage/stations', {
      action: 'update', id, name: id, address: 'Test road', manager: 'Manager', contact: '555', owner_user_id,
    }, root);
    assert.equal((await call('/auth/login',account)).status,403);
    assert.equal((await assign('s','member')).status,200);
    const login=await call('/auth/login',account);
    assert.equal(login.status,200);
    const member=login.headers.get('set-cookie').split(';')[0];
    assert.equal((await call('/manage/users',null,member)).status,403);
    const specs = '/manage/bin-types';
    const photo = jpeg.encode({width:1,height:1,data:Buffer.from([0,255,0,255])}).data;
    const bin = {id:'360L',action:'create',tare_g:12345,length_mm:700,width_mm:600,height_mm:1000,image:photo.toString('base64')};
    assert.equal((await call(specs,null,member)).status,403);
    assert.equal((await call(specs,bin,member)).status,403);
    assert.equal((await call(specs,{...bin,image:'AAAA'},root)).status,400);
    assert.equal((await call(specs,{...bin,width_mm:null},root)).status,400);
    assert.equal((await call(specs,bin,root)).status,200);
    assert.equal((await call(specs,bin,root)).status,409);
    assert.equal((await call(specs+'/360L/image',null,member)).status,403);
    await migrate(db);
    const specList = await (await call(specs,null,root)).json();
    assert.deepEqual(specList.bins.find(row=>row.id==='360L'),
      {id:'360L',tare_g:12345,length_mm:700,width_mm:600,height_mm:1000,has_image:true});
    assert.ok((await (await call('/preview/events',null,member)).json()).binTypes.includes('360L'));
    const update = {id:'360L',action:'update',length_mm:701,width_mm:600,height_mm:1000};
    assert.equal((await call(specs,update,root)).status,200);
    const readTare=async id=>(await (await call(specs,null,root)).json()).bins.find(b=>b.id===id).tare_g;
    assert.equal(await readTare('360L'),12345);
    for(const tare_g of [0,-1,1.5,2147483648,'123']){
      assert.equal((await call(specs,{...update,tare_g},root)).status,400);
    }
    const standard={...update,id:'660L',tare_g:37525};
    assert.equal((await call(specs,standard,root)).status,200);
    await migrate(db);
    assert.equal(await readTare('660L'),37525);
    const sample='00000000-0000-4000-8000-000000000003';
    const hash='a'.repeat(64);
    await db.query(`INSERT INTO weighing_events (device_id,station_id,event_id,record_id,user_id,weighed_at,weight_g,metadata,metadata_sha256)
      VALUES ('d','s',$1,$1,'member',now(),50000,$2,'hash')`,[sample,{photo_sha256:hash}]);
    const expected={weight_g:50000,tare_g:37525,net_g:12475};
    assert.deepEqual(await applyBinResult(db,sample,hash,'660L'),expected);
    assert.equal((await call(specs,{...standard,tare_g:null},root)).status,200);
    assert.deepEqual(await applyBinResult(db,sample,hash,'660L'),expected);
    await db.query('DELETE FROM weighing_events WHERE record_id=$1',[sample]);
    await migrate(db);
    assert.equal(await readTare('660L'),null);
    const download = await call(specs+'/360L/image',null,root);
    assert.equal(download.headers.get('content-type'),'image/jpeg');
    assert.deepEqual(Buffer.from(await download.arrayBuffer()),photo);
    assert.equal((await call(specs,{...update,image:null},root)).status,200);
    assert.equal((await call(specs+'/360L/image',null,root)).status,404);

    assert.deepEqual((await (await call('/manage/devices',null,member)).json()).rows.map(d=>d.id),['d']);
    const record = '00000000-0000-4000-8000-000000000001';
    await db.query(`INSERT INTO weighing_events (device_id,station_id,event_id,record_id,user_id,weighed_at,weight_g,metadata,metadata_sha256)
      VALUES ('d','s',$1,$1,'member',now(),3,'{}','hash')`, [record]);
    await db.query('INSERT INTO weighing_evidence (record_id,jpeg) VALUES ($1,$2)', [record, Buffer.from([1])]);
    const history = '/preview/events/' + record;
    assert.equal((await call(history,null,member)).status,200);
    assert.equal((await call(history+'/photo',null,member)).status,200);
    const outside = '00000000-0000-4000-8000-000000000002';
    await db.query("INSERT INTO station_users (station_id,user_id) VALUES ('otherSite','operator')");
    await db.query(`INSERT INTO weighing_events (device_id,station_id,event_id,record_id,user_id,weighed_at,weight_g,metadata,metadata_sha256)
      VALUES ('other','otherSite',$1,$1,'operator',now(),3,'{}','hash')`, [outside]);
    await db.query('INSERT INTO weighing_evidence (record_id,jpeg) VALUES ($1,$2)', [outside, Buffer.from([2])]);
    assert.equal((await call('/preview/events/'+outside,null,member)).status,404);
    assert.equal((await call('/preview/events/'+outside+'/photo',null,member)).status,404);
    assert.deepEqual((await (await call('/preview/events',null,member)).json()).records.map(row=>row.record_id),[record]);
    assert.equal((await call('/manage/stations',null,member)).status,403);
    assert.equal((await call('/manage/qr',{action:'register',devices:['d','other'],person:'P'},member)).status,403);
    await assign('otherSite','member');
    const created=await call('/manage/qr',{action:'register',devices:['d','other'],person:'P'},member);
    assert.equal(created.status,200);
    const {id}=await created.json();
    const rename={action:'rename',id:'member',name:'Updated'};
    assert.equal((await call('/manage/users',rename,member)).status,403);
    assert.equal((await call('/manage/users',rename,root)).status,200);
    assert.equal((await (await call('/manage/devices',null,member)).json()).rows[0].station_name,'s');
    const card={action:'register',code:'00123',person:'Cardholder',devices:['other','d']};
    assert.equal((await call('/manage/card',card,member)).status,403);
    const cardResponse=await call('/manage/card',card,root);
    assert.equal(cardResponse.status,200);
    const cardId=(await cardResponse.json()).id;
    assert.equal((await call('/manage/card',card,root)).status,409);
    assert.equal((await call('/manage/card',{action:'status',id:cardId,enabled:false},root)).status,200);
    const cards=(await (await call('/manage/card',null,root)).json()).rows;
    assert.deepEqual(cards,[{id:cardId,code:'00123',person:'Cardholder',enabled:false,devices:['d','other'],device_owners:['Updated','Updated']}]);
    assert.equal((await call('/manage/qr/'+cardId+'.png',null,root)).status,404);
    assert.equal((await call('/manage/card',{action:'update',id:cardId,devices:['other'],person:'Next'},root)).status,200);
    assert.equal((await call('/manage/card',{action:'status',id:cardId,enabled:true},root)).status,200);
    const listed=(await (await call('/manage/qr',null,member)).json()).rows;
    assert.deepEqual(listed,[{id,person:'P',enabled:true,devices:['d','other'],device_owners:['Updated','Updated']}]);
    const png=await call('/manage/qr/'+id+'.png',null,member);
    assert.equal(png.headers.get('content-type'),'image/png');
    assert.equal(Buffer.from(await png.arrayBuffer()).subarray(1,4).toString(),'PNG');
    assert.equal((await call('/manage/qr',{action:'update',id,person:'P2',devices:['d']},member)).status,200);
    const secret=randomBytes(32).toString('hex');
    await db.query("UPDATE devices SET token_sha256=$1 WHERE id='d'",[createHash('sha256').update(secret).digest('hex')]);
    const verifyCard=code=>fetch(origin+'/api/v2/device/verify-card',{method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify({code})});
    const deviceCall=(endpoint,key=secret,code='00123')=>fetch(origin+'/api/v2/device/'+endpoint,{
      method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json'},
      body:JSON.stringify({code})});
    const cardList=async key=>(await (await deviceCall('card-snapshot',key)).json()).badges;
    assert.equal((await deviceCall('card-snapshot','0'.repeat(64))).status,401);
    assert.deepEqual(await cardList(),[]);
    assert.equal((await deviceCall('verify-card-session')).status,403);
    assert.equal((await verifyCard('00123')).status,403);
    await call('/manage/card',{action:'update',id:cardId,devices:['other','d'],person:'Next'},root);
    assert.deepEqual(await (await verifyCard('00123')).json(),{person:'Next'});
    assert.equal((await verifyCard('123')).status,403);
    const second=randomBytes(32).toString('hex');
    await db.query("UPDATE devices SET token_sha256=$1 WHERE id='other'",[createHash('sha256').update(second).digest('hex')]);
    for(const [key,device_id,station_id] of [[secret,'d','s'],[second,'other','otherSite']]){
      assert.deepEqual(await cardList(key),[{person:'Next',user_id:cardId,
        digest:createHmac('sha256',key).update('00123').digest('hex')}]);
      assert.equal((await db.query('SELECT 1 FROM station_users WHERE station_id=$1 AND user_id=$2',[station_id,cardId])).rowCount,1);
      assert.deepEqual(await (await deviceCall('verify-card-session',key)).json(),
        {device_id,station_id,max_weight_g:10,user_id:cardId,person:'Next'});
      assert.equal((await deviceCall('verify-qr-session',key)).status,403);
    }
    await call('/manage/card',{action:'status',id:cardId,enabled:false},root);
    assert.equal((await verifyCard('00123')).status,403);
    assert.deepEqual(await cardList(),[]);
    assert.equal((await deviceCall('verify-card-session')).status,403);
    const getPending=async()=>(await (await call('/manage/card',null,root)).json()).pending;
    assert.deepEqual(await getPending(),[]);
    const report=key=>deviceCall('verify-card-session',key,'00A019');
    assert.equal((await report('0'.repeat(64))).status,401);
    assert.deepEqual(await getPending(),[]);
    for(const key of [secret,secret,second]){
      const swipe=await report(key);
      assert.equal(swipe.status,403);
      assert.deepEqual(await swipe.json(),{error:'card_pending'});
    }
    const pending=await getPending();
    assert.equal(pending.length,1);
    assert.equal(pending[0].code,'00A019');
    assert.equal(pending[0].device_id,'other');
    assert.deepEqual(await cardList(),[]);
    assert.equal((await call('/manage/card',null,member)).status,403);
    assert.equal((await call('/manage/card',{...card,code:'00A019',devices:['d']},root)).status,200);
    assert.deepEqual(await getPending(),[]);
    assert.equal((await report(secret)).status,200);
    assert.equal((await report(second)).status,403);
    assert.deepEqual(await getPending(),[]);
    assert.equal((await cardList()).length,1);
    assert.deepEqual(await cardList(second),[]);
    const approved=(await cardList())[0].user_id;
    const assignCard=devices=>call('/manage/card',{action:'update',id:approved,person:'Shared',devices},root);
    assert.equal((await assignCard(['d','other'])).status,200);
    assert.equal((await report(secret)).status,200);
    assert.equal((await report(second)).status,200);
    assert.equal((await assignCard(['other'])).status,200);
    assert.equal((await report(secret)).status,403);
    assert.deepEqual(await cardList(),[]);
    assert.equal((await report(second)).status,200);
    assert.equal((await cardList(second))[0].user_id,approved);
    assert.deepEqual(await getPending(),[]);
    const code=(await db.query('SELECT token FROM qr_badges WHERE id=$1',[id])).rows[0].token;
    const verify=()=>fetch(origin+'/api/v2/device/verify-qr',{method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify({code})});
    assert.deepEqual(await (await verify()).json(),{person:'P2'});
    assert.equal((await call('/manage/qr',{action:'status',id,enabled:false},member)).status,200);
    assert.equal((await verify()).status,403);
    assert.equal((await call('/manage/qr',{action:'status',id,enabled:true},member)).status,200);
    await assign('otherSite','');
    assert.equal((await assign('otherSite','member')).status,200);
    assert.equal((await assign('s','')).status,200);
    assert.equal((await call(history+'/photo',null,member)).status,404);
    assert.equal((await assign('otherSite','')).status,200);
    assert.equal((await call('/manage/qr',null,member)).status,401);
    assert.equal((await call('/manage/users',{action:'reset',id:'member',password:password+'x'},root)).status,200);
    assert.equal((await assign('s','member')).status,200);
    assert.equal((await call('/manage/qr',null,member)).status,401);
    assert.equal((await call('/auth/login',account)).status,401);
    assert.equal((await call('/auth/login',{...account,password:password+'x'})).status,200);
    const coworker = { id: 'coworker', password };
    const createCoworker = { ...coworker, action: 'create', name: 'Coworker' };
    assert.equal((await call('/manage/users',{...createCoworker,station_ids:['missing']},root)).status,400);
    assert.equal((await call('/manage/users',{...createCoworker,station_ids:['s']},root)).status,200);
    const coworkerLogin = await call('/auth/login',coworker);
    assert.equal(coworkerLogin.status,200);
    const coworkerCookie = coworkerLogin.headers.get('set-cookie').split(';')[0];
    const ownerLogin = await call('/auth/login',{...account,password:password+'x'});
    const ownerCookie = ownerLogin.headers.get('set-cookie').split(';')[0];
    await db.query("INSERT INTO devices(id,station_id,token_sha256,max_weight_g) VALUES ('d2','s','3',10)");
    const visibleDevices = async cookie => (await (await call('/manage/devices',null,cookie)).json()).rows.map(row=>row.id);
    assert.deepEqual(await visibleDevices(coworkerCookie),['d','d2']);
    assert.deepEqual(await visibleDevices(ownerCookie),['d','d2']);
    assert.equal((await call(history+'/photo',null,coworkerCookie)).status,200);
    assert.equal((await call('/preview/events/'+outside+'/photo',null,coworkerCookie)).status,404);
    const userList = (await (await call('/manage/users',null,root)).json()).rows;
    assert.deepEqual(userList.find(row=>row.id==='coworker').station_ids,['s']);
    const assignCoworker = station_ids => call('/manage/users',{action:'sites',id:'coworker',station_ids},root);
    assert.equal((await assignCoworker(['s','missing'])).status,400);
    assert.deepEqual(await visibleDevices(coworkerCookie),['d','d2']);
    assert.equal((await assignCoworker(['otherSite'])).status,200);
    assert.deepEqual(await visibleDevices(coworkerCookie),['other']);
    assert.deepEqual((await (await call('/preview/events',null,coworkerCookie)).json()).records.map(row=>row.record_id),[outside]);
    assert.equal((await call(history+'/photo',null,coworkerCookie)).status,404);
    assert.equal((await call('/preview/events/'+outside+'/photo',null,coworkerCookie)).status,200);
    assert.equal((await assignCoworker([])).status,200);
    assert.equal((await call('/manage/devices',null,coworkerCookie)).status,401);
    assert.deepEqual(await visibleDevices(ownerCookie),['d','d2']);
  }finally{
    server.close();await db.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();
  }
});
