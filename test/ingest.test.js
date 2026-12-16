import {correctEvent} from '../src/correct-event.js';
import {applyWasteResult} from '../src/apply-waste-result.js';
import {binTareGrams} from '../config/bin-types.js';
import {applyBinResult} from '../src/apply-bin-result.js';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import jpeg from 'jpeg-js';
import pg from 'pg';
import { sha256 } from '../src/ingest.js';
import { migrate } from '../src/migrate.js';
import { makeServer } from '../src/server.js';

test('PostgreSQL ingest, replay, tenant isolation and atomic rollback', async () => {
  assert.ok(process.env.TEST_DATABASE_URL, 'TEST_DATABASE_URL required');
  const admin = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const schema = 'test_' + randomBytes(8).toString('hex');
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
  const server = makeServer(pool);
  try {
    await migrate(pool);
    await migrate(pool);
    await pool.query("INSERT INTO stations VALUES ('s1'), ('s2')");
    await pool.query("INSERT INTO station_users VALUES ('s1', 'u1')");
    const token = randomBytes(32).toString('hex');
    const otherToken = randomBytes(32).toString('hex');
    await pool.query(
      "INSERT INTO devices (id,station_id,token_sha256,max_weight_g) VALUES ('d1','s1',$1,50000),('d2','s2',$2,50000)",
      [sha256(token), sha256(otherToken)],
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/api/v2/weighing-events`;
    const image = jpeg.encode({ data: Buffer.from([1, 2, 3, 255]), width: 1, height: 1 }).data;
    const metadata = {
      schema_version: 2, event_id: randomUUID(), device_id: 'd1', station_id: 's1', user_id: 'u1',
      scanned_at: '2026-11-29T00:00:00Z', weighed_at: '2026-11-29T00:00:01Z',
      photo_requested_at: '2026-11-29T00:00:00Z', photo_received_at: '2026-11-29T00:00:01Z',
      weight_g: 1234, photo_sha256: sha256(image), photo_size_bytes: image.length,
      identity_mode: 'online', identity_revision: '1', calibration_revision: '1', config_revision: '1',
    };
    async function send(value, bearer = token, bytes = image) {
      const body = new FormData();
      body.append('metadata', JSON.stringify(value));
      body.append('image', new Blob([bytes], { type: 'image/jpeg' }), 'event.jpg');
      const response = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${bearer}` }, body });
      return [response.status, await response.json()];
    }
    const results = await Promise.all(Array.from({ length: 4 }, () => send(metadata)));
    assert.deepEqual(results.map(([status]) => status).sort(), [200, 200, 200, 201], JSON.stringify(results));
    assert.equal((await pool.query('SELECT record_id FROM classification_jobs')).rowCount,1);
    for (const [, receipt] of results) assert.deepEqual(receipt, results[0][1]);
    assert.equal((await send({ ...metadata, weight_g: 1235 }))[0], 409);
    assert.equal((await send(metadata, otherToken))[0], 403);
    assert.equal((await send(metadata, randomBytes(32).toString('hex')))[0], 401);
    assert.equal((await send({ ...metadata, photo_sha256: 'a'.repeat(64) }))[0], 422);
    const invalidImage = Buffer.from('not a jpeg');
    assert.equal((await send({
      ...metadata, photo_sha256: sha256(invalidImage), photo_size_bytes: invalidImage.length,
    }, token, invalidImage))[0], 422);
    const { rows: [saved] } = await pool.query(
      'SELECT e.jpeg,w.weight_g,w.weighed_at FROM weighing_evidence e JOIN weighing_events w USING (record_id)',
    );
    assert.deepEqual(saved.jpeg, image);
    assert.equal(saved.weight_g, metadata.weight_g);
    assert.equal(saved.weighed_at.toISOString(), '2026-11-29T00:00:01.000Z');
    await pool.query("INSERT INTO bin_types VALUES ('test-bin',234),('heavy',2000)");
    await pool.query("UPDATE bin_types SET tare_g=2100 WHERE id='120L'");
    await migrate(pool);
    const catalog=await pool.query("SELECT id,tare_g FROM bin_types WHERE id=ANY($1)",[Object.keys(binTareGrams)]);
    assert.deepEqual(Object.fromEntries(catalog.rows.map(row=>[row.id,row.tare_g])),{...binTareGrams,'120L':2100});
    const record=results[0][1].record_id;
    await assert.rejects(applyBinResult(pool,record,metadata.photo_sha256,'heavy'));
    await assert.rejects(applyBinResult(pool,record,'0'.repeat(64),'test-bin'));
    await assert.rejects(applyWasteResult(pool,record,'0'.repeat(64),'glass'));
    await assert.rejects(applyWasteResult(pool,record,metadata.photo_sha256,'unknown'));
    assert.equal(await applyWasteResult(pool,record,metadata.photo_sha256,'glass'),'glass');
    assert.equal(await applyWasteResult(pool,record,metadata.photo_sha256,'glass'),'glass');
    await assert.rejects(applyWasteResult(pool,record,metadata.photo_sha256,'metal'));
    const amounts=await applyBinResult(pool,record,metadata.photo_sha256,'test-bin');
    assert.deepEqual(amounts,{weight_g:1234,tare_g:234,net_g:1000});
    await pool.query("UPDATE bin_types SET tare_g=999 WHERE id='test-bin'");
    assert.deepEqual(await applyBinResult(pool,record,metadata.photo_sha256,'test-bin'),amounts);
    const adminUser={id:'reviewer',admin:true};
    const correction={previousBin:'test-bin',previousWaste:'glass',bin:'120L',waste:'metal'};
    await assert.rejects(correctEvent(pool,{id:'outsider',admin:false},record,correction),/record_not_found/);
    await assert.rejects(correctEvent(pool,adminUser,record,correction),/tare_exceeds_gross/);
    await pool.query("UPDATE bin_types SET tare_g=300 WHERE id='120L'");
    await correctEvent(pool,adminUser,record,correction);
    await assert.rejects(correctEvent(pool,adminUser,record,correction),/record_changed/);
    await pool.query("UPDATE bin_types SET tare_g=400 WHERE id='120L'");
    await correctEvent(pool,adminUser,record,{previousBin:'120L',previousWaste:'metal',bin:'120L',waste:'paper'});
    const corrected=await pool.query('SELECT weight_g,tare_g,net_g,waste_type FROM weighing_events WHERE record_id=$1',[record]);
    assert.deepEqual(corrected.rows[0],{weight_g:1234,tare_g:300,net_g:934,waste_type:'paper'});
    assert.equal((await pool.query('SELECT id FROM weighing_corrections WHERE record_id=$1',[record])).rowCount,2);
    if (process.env.AISCALE_EDGE_BINARY) {
      await verifyEdge({ pool, url, metadata, token });
    }
    const beforeRollback = (await pool.query('SELECT count(*) FROM weighing_events')).rows[0].count;
    await pool.query('ALTER TABLE weighing_evidence ADD CHECK (octet_length(jpeg) = 1) NOT VALID');
    const second = { ...metadata, event_id: randomUUID() };
    assert.equal((await send(second))[0], 503);
    assert.equal((await pool.query('SELECT count(*) FROM weighing_events')).rows[0].count, beforeRollback);
    await pool.query("UPDATE devices SET enabled = false WHERE id = 'd1'");
    assert.equal((await send(metadata))[0], 401);
  } finally {
    if (server.listening) {
      server.close();
      await once(server, 'close');
    }
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

async function verifyEdge({ pool, url, metadata, token }) {
  const directory = await mkdtemp(join(tmpdir(), 'aiscale-loop-'));
  let forward = false;
  let finishForward;
  const faultServer = createServer(async (req, res) => {
    if (!forward) {
      res.destroy();
      return;
    }
    try {
      const upstream = await fetch(url, {
        method: 'POST', headers: { authorization: req.headers.authorization,
          'content-type': req.headers['content-type'] },
        body: req, duplex: 'half',
      });
      await upstream.text();
      finishForward(upstream.status);
    } catch (error) {
      finishForward(error);
    } finally {
      res.destroy();
    }
  });
  try {
    faultServer.listen(0, '127.0.0.1');
    await once(faultServer, 'listening');
    const faultOrigin = `http://127.0.0.1:${faultServer.address().port}`;
    const cloudOrigin = new URL(url).origin;
    const execute = promisify(execFile);
    const env = { ...process.env, TZ: 'Asia/Kathmandu', AISCALE_DEVICE_TOKEN: token };
    const db = join(directory, 'queue.db');
    const replayDb = join(directory, 'replay.db');
    const file = join(directory, 'event.json');
    const photo = join(directory, 'photo.jpg');
    const run = (command, database, ...args) =>
      execute(process.env.AISCALE_EDGE_BINARY, [command, database, ...args], { env, timeout: 20000 });
    const counts = async (database = db) => JSON.parse((await run('status', database)).stdout);
    const lookup = (id) => pool.query(
      `SELECT w.record_id,w.weighed_at,w.metadata->>'weighed_offset_minutes' AS offset_minutes,
              w.metadata->>'photo_sha256' AS photo_sha256,
              (w.metadata->>'photo_size_bytes')::integer AS photo_size_bytes,e.jpeg
       FROM weighing_events w JOIN weighing_evidence e USING (record_id) WHERE w.event_id=$1`, [id]);
    const width = 1280;
    const height = 800;
    const pixels = randomBytes(width * height * 4);
    const image = jpeg.encode({data: pixels, width, height}, 85).data;
    assert.ok(image.length > 500000 && image.length <= 2 * 1024 * 1024);
    const photoMetadata = { photo_sha256: sha256(image), photo_size_bytes: image.length };
    const first = { ...metadata, ...photoMetadata, event_id: randomUUID() };
    const second = { ...first, event_id: randomUUID(), weight_g: metadata.weight_g + 1 };
    await writeFile(photo, image);
    await writeFile(file, JSON.stringify(first));
    await run('enqueue', db, file, photo);
    await run('enqueue', db, file, photo);
    await run('enqueue', replayDb, file, photo);
    await writeFile(file, JSON.stringify(second));
    await run('enqueue', db, file, photo);

    await assert.rejects(run('sync-once', db, faultOrigin));
    assert.deepEqual(await counts(), { pending: 2, synced: 0, attention: 0 });
    assert.equal((await lookup(first.event_id)).rowCount, 0);

    forward = true;
    const forwarded = new Promise((resolve) => { finishForward = resolve; });
    await assert.rejects(run('sync-once', db, faultOrigin));
    assert.equal(await forwarded, 201);
    assert.deepEqual(await counts(), { pending: 2, synced: 0, attention: 0 });
    const { rows: [committed] } = await lookup(first.event_id);
    assert.ok(committed);
    assert.equal(committed.offset_minutes,'345');
    assert.ok(committed.jpeg.length <= 500000);
    assert.equal(committed.photo_size_bytes, committed.jpeg.length);
    assert.equal(committed.photo_sha256, sha256(committed.jpeg));
    assert.equal(committed.weighed_at.toISOString(), '2026-11-29T00:00:01.000Z');

    await run('sync-once', db, cloudOrigin);
    assert.deepEqual(await counts(), { pending: 1, synced: 1, attention: 0 });
    await run('sync-once', db, cloudOrigin);
    await run('sync-once', replayDb, cloudOrigin);
    assert.deepEqual(await counts(), { pending: 0, synced: 2, attention: 0 });
    assert.deepEqual(await counts(replayDb), { pending: 0, synced: 1, attention: 0 });
    const { rows } = await lookup(first.event_id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].record_id, committed.record_id);
    assert.equal((await lookup(second.event_id)).rowCount, 1);
  } finally {
    if (faultServer.listening) {
      faultServer.close();
      await once(faultServer, 'close');
    }
    await rm(directory, { recursive: true, force: true });
  }
}
