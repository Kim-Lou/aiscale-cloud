import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import jpeg from 'jpeg-js';
import pg from 'pg';
import { sha256 } from '../src/ingest.js';
import { migrate } from '../src/migrate.js';
import { makeServer } from '../src/server.js';

const events = '/preview/events';
const download = events + '/export';
const preview = download + '/preview';
const history = download + '/history';
const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const photo = jpeg.encode({ width: 1, height: 1, data: Buffer.from([0, 255, 0, 255]) }).data;

async function seed(db) {
  await db.query(`
    INSERT INTO platform_users(id,name,admin) VALUES ('root','Root',true),('member','Member',false);
    INSERT INTO stations(id) VALUES ('home'),('away');
    INSERT INTO station_memberships VALUES ('home','member');
    INSERT INTO station_users VALUES ('home','operator'),('away','operator');
    INSERT INTO devices(id,station_id,token_sha256,max_weight_g)
      VALUES ('local','home','1',100000),('other','away','2',100000);
    INSERT INTO weighing_events
      (device_id,station_id,event_id,record_id,user_id,weighed_at,weight_g,metadata,metadata_sha256)
    SELECT d.id,d.station_id,r,r,'operator','2026-01-01T00:00:00.123456Z',n+1000,'{}','hash'
    FROM (SELECT n, ('00000000-0000-4000-8000-' || lpad(n::text,12,'0'))::uuid AS r
          FROM generate_series(1,104) n) records
    JOIN devices d ON d.id = CASE WHEN n=104 THEN 'other' ELSE 'local' END`);
  await db.query("UPDATE weighing_events SET deleted_at=now(),deleted_by='root' WHERE record_id=$1", [id(103)]);
  await db.query('INSERT INTO weighing_evidence SELECT record_id,$1 FROM weighing_events WHERE record_id >= $2',
    [photo, id(102)]);
  async function login(user) {
    const token = randomBytes(32).toString('hex');
    await db.query("INSERT INTO web_sessions VALUES ($1,$2,now()+interval '1 hour',0)", [sha256(token), user]);
    return 'aiscale_session=' + token;
  }
  return { member: await login('member'), root: await login('root') };
}

test('cloud history pagination, selected downloads and export audit', async t => {
  const connectionString = process.env.TEST_DATABASE_URL;
  assert.ok(connectionString, 'TEST_DATABASE_URL required');
  const admin = new pg.Pool({ connectionString });
  const schema = 'export_' + randomBytes(8).toString('hex');
  const db = new pg.Pool({ connectionString, options: '-c search_path=' + schema });
  const server = makeServer(db, { preview: true });
  t.after(async () => {
    server.close();
    await db.end();
    try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await admin.end(); }
  });
  await admin.query('CREATE SCHEMA ' + schema);
  assert.equal((await db.query('SELECT current_schema() AS name')).rows[0].name, schema);
  await migrate(db);
  const { member, root } = await seed(db);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const call = (path, body, cookie = member, source = origin) => fetch(origin + path, {
    method: body ? 'POST' : 'GET', headers: { cookie, origin: source, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  async function json(path, body, cookie) {
    const response = await call(path, body, cookie);
    assert.equal(response.status, 200, path);
    return response.json();
  }
  async function rejected(request, status, reason) {
    const response = await request;
    assert.equal(response.status, status);
    if (reason) assert.equal((await response.json()).error, reason);
    else await response.arrayBuffer();
  }
  async function file(body, cookie) {
    const response = await call(download, body, cookie);
    assert.equal(response.status, 200, body.format);
    assert.match(response.headers.get('content-disposition'), /^attachment/i);
    return Buffer.from(await response.arrayBuffer());
  }
  const selected = { ids: [id(102), id(101)], format: 'csv', locale: 'zh-CN' };
  const jpg = { ...selected, ids: [id(102)], format: 'jpg' };

  await t.test('cursor preserves tied timestamps and the 100-row boundary', async () => {
    const first = await json(events);
    assert.equal(first.records.length, 100);
    assert.ok(first.nextCursor);
    const second = await json(events + '?cursor=' + encodeURIComponent(first.nextCursor));
    assert.equal(second.nextCursor, null);
    const ids = [...first.records, ...second.records].map(row => row.record_id);
    assert.deepEqual(ids, Array.from({ length: 102 }, (_, i) => id(102 - i)));
    await rejected(call(events + '?cursor=bad!'), 400);
    const page = { ...selected, ids: ids.slice(0, 100) };
    const { count } = await json(preview, page);
    assert.equal(count, 100);
    const otherPage = { ...selected, ids: ids.slice(100), page: 'cursor=' + first.nextCursor };
    const { snapshot } = await json(preview, otherPage);
    await rejected(call(preview, { ...selected, ids: [ids[0], ids[100]] }), 404);
    await rejected(call(download, { ...otherPage, page: '', snapshot }), 404);
    await rejected(call(preview, { ...selected, page: 'q=other' }), 404);
    assert.deepEqual((await json(history)).items, []);
  });

  await t.test('localized downloads contain selected rows, identify missing photos and populate per-user history', async () => {
    for (const format of ['csv', 'xlsx', 'photos', 'bundle']) {
      const request = { ...selected, format };
      const result = await json(preview, request);
      assert.equal(result.count, 2);
      assert.equal(result.problem, null);
      assert.ok(result.snapshot && result.estimatedBytes > 0);
      const bytes = await file({ ...request, snapshot: result.snapshot });
      assert.equal(bytes.length, result.estimatedBytes);
      if (format === 'csv') {
        const [header, ...rows] = bytes.toString().trim().split(/\r?\n/);
        assert.match(header, /毛重/);
        assert.equal(rows.length, 2);
        for (const record of request.ids) assert.ok(rows.some(row => row.includes(record)));
      } else if (format === 'xlsx') {
        assert.ok(bytes.includes('xl/worksheets/sheet1.xml'));
      } else {
        assert.equal(result.photoCount, 1);
        assert.equal(result.photoBytes, photo.length);
        assert.ok(bytes.includes('Missing_Photos.csv'));
        assert.ok(bytes.includes('Photos/') && bytes.includes(id(102) + '.jpg'));
        for (const ext of ['xlsx', 'csv']) assert.equal(bytes.includes('Weighing_Records.' + ext), format === 'bundle');
      }
    }
    const english = { ...selected, locale: 'en' };
    const { snapshot } = await json(preview, english);
    assert.match((await file({ ...english, snapshot })).toString(), /Gross/);
    assert.deepEqual(await file(jpg), photo);

    // Fill the member's first page of 20, leaving one download on the second.
    for (let i = 0; i < 15; i++) await file(jpg);
    await file({ ...jpg, ids: [id(104)] }, root);
    // The server finalizes the audit after sending the HTTP response.
    let completed;
    for (let i = 0; i < 100; i++) {
      completed = (await db.query("SELECT 1 FROM weighing_export_audit WHERE status='success'")).rowCount;
      if (completed === 22) break;
      await delay(20);
    }
    assert.equal(completed, 22);
    const first = await json(history);
    assert.equal(first.items.length, 20);
    assert.ok(first.nextCursor);
    const last = await json(history + '?cursor=' + encodeURIComponent(first.nextCursor));
    assert.equal(last.nextCursor, null);
    const items = [...first.items, ...last.items];
    assert.equal(items.length, 21);
    assert.equal(new Set(items.map(a => a.id)).size, 21);
    assert.ok(items.every(a => a.actor === 'member' && a.status === 'success' && a.filename && a.created_at && a.byte_count > 0));
    const bundle = items.find(a => a.format === 'bundle');
    assert.equal(bundle.record_count, 2);
    assert.equal(bundle.photo_count, 1);
    const all = await json(history, undefined, root);
    assert.deepEqual(new Set(all.items.map(a => a.actor)), new Set(['root', 'member']));
    await rejected(call(history + '?cursor=bad!'), 400);
  });

  await t.test('login, same origin, valid IDs and site access are required', async () => {
    const { snapshot } = await json(preview, selected);
    for (const path of [preview, download]) {
      const body = path === preview ? selected : { ...selected, snapshot };
      await rejected(call(path, body, ''), 401);
      await rejected(call(path, body, member, 'https://other.invalid'), 403);
      await rejected(call(path, { ...body, ids: Array.from({ length: 101 }, (_, i) => id(i + 1)) }), 413);
      for (const ids of [[], [id(102), id(102)], ['bad-id']]) {
        await rejected(call(path, { ...body, ids }), 400);
      }
    }
    for (const n of [103, 104, 105]) {
      await rejected(call(preview, { ...selected, ids: [id(102), id(n)] }), 404, 'record_not_found');
      await rejected(call(download, { ...jpg, ids: [id(n)] }), 404, 'record_not_found');
    }
    await rejected(call(download, { ...jpg, ids: [id(103)] }, root), 404, 'record_not_found');
    await rejected(call(download, { ...jpg, ids: [id(101)] }), 404, 'photo_not_found');
    await rejected(call(download, { ...jpg, ids: selected.ids }), 400);
    const noPhotos = { ...jpg, format: 'photos', ids: [id(101)] };
    const empty = await json(preview, noPhotos);
    assert.equal(empty.problem, 'no_photos');
    await rejected(call(download, { ...noPhotos, snapshot: empty.snapshot }), 400, 'no_photos');
    await rejected(call(preview, { ...selected, format: 'unknown' }), 400);
    await rejected(call(preview, { ...selected, locale: 'invalid' }), 400);
    await rejected(call(download, selected), 400);
    await rejected(call(history, undefined, ''), 401);
  });

  await t.test('revoking access to one site invalidates the full selection', async () => {
    await db.query("INSERT INTO station_memberships VALUES ('away','member')");
    const combined = { ...selected, ids: [id(104), id(102)] };
    const { snapshot } = await json(preview, combined);
    await db.query("DELETE FROM station_memberships WHERE station_id='away'");
    await rejected(call(download, { ...combined, snapshot }), 404, 'record_not_found');
  });

  await t.test('download rechecks the snapshot and rejects a whole batch after deletion', async () => {
    const { snapshot } = await json(preview, selected);
    await db.query('UPDATE weighing_events SET weight_g=2500 WHERE record_id=$1', [id(101)]);
    await rejected(call(download, { ...selected, snapshot }), 409, 'records_changed');
    const fresh = await json(preview, selected);
    await db.query("UPDATE weighing_events SET deleted_at=now(),deleted_by='root' WHERE record_id=$1", [id(101)]);
    await rejected(call(download, { ...selected, snapshot: fresh.snapshot }), 404, 'record_not_found');
  });

  await t.test('the 100 MiB photo budget is checked before assembling the bundle', async () => {
    const ids = Array.from({ length: 51 }, (_, i) => id(i + 3));
    await db.query(`INSERT INTO weighing_evidence SELECT record_id,repeat('x',2097152)::bytea
      FROM weighing_events WHERE record_id=ANY($1::uuid[])`, [ids]);
    const atLimit = await json(preview, { ...selected, ids: ids.slice(0, 50), format: 'photos' });
    assert.equal(atLimit.problem, null);
    const request = { ...selected, ids, format: 'bundle' };
    const result = await json(preview, request);
    assert.equal(result.photoBytes, 51 * 2097152);
    assert.equal(result.problem, 'photo_limit');
    await rejected(call(download, { ...request, snapshot: result.snapshot }), 413, 'photo_limit');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM weighing_export_audit')).rows[0].n, 22);
  });

  await t.test('an interrupted ZIP is recorded without reporting a complete file', async () => {
    const request = { ...selected, format: 'photos', ids: Array.from({ length: 20 }, (_, i) => id(i + 3)) };
    const { snapshot } = await json(preview, request);
    const response = await call(download, { ...request, snapshot });
    assert.equal(response.status, 200);
    await response.body.cancel();
    let item;
    for (let i = 0; i < 100; i++) {
      item = (await json(history)).items[0];
      if (item.status !== 'started') break;
      await delay(20);
    }
    assert.equal(item.format, 'photos');
    assert.equal(item.status, 'interrupted');
    assert.equal(item.byte_count, 0);
  });
});
