import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import jpeg from 'jpeg-js';
import { sha256 } from '../src/ingest.js';
import { applyBinResult } from '../src/apply-bin-result.js';
import { applyWasteResult } from '../src/apply-waste-result.js';
import { migrate } from '../src/migrate.js';
import { makeServer } from '../src/server.js';

test('device pairing, credential revocation and a new device enrollment at another site', async t => {
  const connectionString = process.env.TEST_DATABASE_URL;
  assert.ok(connectionString, 'TEST_DATABASE_URL required');
  const schema = 'pair_' + randomBytes(8).toString('hex');
  const admin = new pg.Pool({ connectionString });
  const db = new pg.Pool({ connectionString, options: '-c search_path=' + schema });
  const config = await mkdtemp(join(tmpdir(), 'aiscale-pair-'));
  const server = makeServer(db, { preview: true });
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    await migrate(db);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const device_id = 'edge-test';
    const call = (path, body, cookie = '', token = '') => fetch(origin + path, {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify(body),
    });
    const setup = await call('/auth/setup', { id: 'admin', password: randomBytes(16).toString('hex') });
    assert.equal(setup.status, 200);
    const cookie = setup.headers.get('set-cookie').split(';')[0];
    const details = { name: 'Warehouse', address: '1 Test Road', manager: 'Site manager', contact: '+65 1234 5678', owner_user_id: 'admin' };
    const createSite = await call('/manage/stations', { ...details, action: 'create' }, cookie);
    assert.equal(createSite.status, 201);
    const { id: station_id } = await createSite.json();
    const editSite = await call('/manage/stations', { ...details, name: 'Depot', id: station_id, action: 'update' }, cookie);
    assert.equal(editSite.status, 200);
    const listSites = await fetch(origin + '/manage/stations', { headers: { cookie } });
    assert.deepEqual((await listSites.json()).rows, [{ ...details, name: 'Depot', id: station_id, owner_name: 'admin' }]);
    const registration = { device_id, station_id, max_weight_g: 50000 };
    assert.equal((await call('/manage/device-pairings', { ...registration, station_id: 'missing' }, cookie)).status, 400);
    const issue = () => call('/manage/device-pairings', registration, cookie);
    const redeem = code => call('/api/v2/device/pair', { device_id, pairing_code: code });
    const activate = token => call('/api/v2/device/pair/activate', { device_id }, '', token);
    const heartbeat = (token, body) => call('/api/v2/device/heartbeat', body, '', token);

    assert.equal((await call('/manage/device-pairings', registration)).status, 401);
    const first = await issue();
    assert.equal(first.status, 201);
    const firstCode = (await first.json()).pairing_code;
    const exchange = await redeem(firstCode);
    assert.equal(exchange.status, 200);
    const old = (await exchange.json()).device_token;
    assert.equal((await redeem(firstCode)).status, 401);
    assert.equal((await heartbeat(old)).status, 401);
    const activated = await activate(old);
    assert.equal(activated.status, 200);
    assert.deepEqual(await (await activate(old)).json(), await activated.json());
    const listedDevice = async () => {
      const response = await fetch(origin + '/manage/devices', { headers: { cookie } });
      assert.equal(response.status, 200);
      return (await response.json()).rows.find(device => device.id === device_id);
    };
    const connectionStatus = async () => (await listedDevice()).connection_status;
    assert.equal(await connectionStatus(), 'never');
    assert.equal((await heartbeat(old)).status, 200);
    assert.equal(await connectionStatus(), 'online');
    assert.equal((await listedDevice()).edge_version, null);
    const versioned = await heartbeat(old, { edge_version: '1.3.31', device_id: 'other-device' });
    assert.equal(versioned.status, 200);
    const receipt = await versioned.json();
    assert.equal(receipt.device_id, device_id);
    assert.equal(receipt.edge_version, '1.3.31');
    assert.equal((await listedDevice()).edge_version, '1.3.31');
    assert.equal((await activate(old)).status, 200);
    await migrate(db);
    for (const body of [undefined, {}, null, { edge_version: 1 }, { edge_version: ['1.2.3'] },
      { edge_version: '1.2' }, { edge_version: '1234567.8.9' }, { edge_version: '<script>' }]) {
      const legacy = await heartbeat(old, body);
      assert.equal(legacy.status, 200);
      assert.equal((await legacy.json()).edge_version, '1.3.31');
    }
    assert.equal((await heartbeat(old, { edge_version: '1'.repeat(1024) })).status, 413);
    assert.equal((await heartbeat(randomBytes(32).toString('hex'), { edge_version: '9.9.9' })).status, 401);
    assert.equal((await listedDevice()).edge_version, '1.3.31');
    // Rollbacks report the version actually running, even when it is lower.
    assert.equal((await heartbeat(old, { edge_version: '1.3.30' })).status, 200);
    assert.equal((await listedDevice()).edge_version, '1.3.30');
    const qrCode = randomBytes(32).toString('base64url');
    const { rows: [badge] } = await db.query(
      "INSERT INTO qr_badges (token, person, creator) VALUES ($1, 'Bench operator', 'admin') RETURNING id", [qrCode]);
    await db.query('INSERT INTO qr_devices VALUES ($1, $2)', [badge.id, device_id]);
    const snapshot = () => call('/api/v2/device/qr-snapshot', {}, '', old);
    const verify = () => call('/api/v2/device/verify-qr-session', { code: qrCode }, '', old);
    const list = await snapshot();
    assert.equal(list.status, 200);
    assert.deepEqual(await list.json(), {
      device_id, station_id, max_weight_g: 50000,
      badges: [{ user_id: badge.id, person: 'Bench operator', digest: sha256(qrCode) }],
    });
    assert.equal((await (await verify()).json()).user_id, badge.id);
    assert.equal((await db.query('SELECT 1 FROM station_users WHERE station_id=$1 AND user_id=$2',
      [station_id, badge.id])).rowCount, 1);
    await db.query('UPDATE qr_badges SET enabled=false WHERE id=$1', [badge.id]);
    assert.equal((await verify()).status, 403);
    assert.deepEqual((await (await snapshot()).json()).badges, []);
    assert.equal((await call('/api/v2/device/qr-snapshot', {}, '', randomBytes(32).toString('hex'))).status, 401);

    await db.query("UPDATE devices SET last_seen_at=clock_timestamp()-interval '4 minutes 59 seconds' WHERE id=$1", [device_id]);
    assert.equal(await connectionStatus(), 'online');
    await db.query("UPDATE devices SET last_seen_at=clock_timestamp()-interval '5 minutes' WHERE id=$1", [device_id]);
    assert.equal(await connectionStatus(), 'offline');
    assert.equal((await listedDevice()).edge_version, '1.3.30');
    assert.equal((await heartbeat(old)).status, 200);
    assert.equal(await connectionStatus(), 'online');
    assert.equal((await db.query('SELECT user_id FROM site_device_access WHERE device_id=$1', [device_id])).rows[0].user_id, 'admin');

    const replacement = await issue();
    assert.equal(replacement.status, 201);
    const code = (await replacement.json()).pairing_code;
    assert.equal((await heartbeat(old)).status, 200);
    const edge = new URL('../../aiscale-edge/deploy/k1mini/device_pairing.py', import.meta.url);
    if (process.env.AISCALE_EDGE_PAIRING_TEST === '1') {
      await writeFile(join(config, 'cloud-url'), origin);
      await writeFile(join(config, 'device-id'), device_id);
      const simulateLostReply = `
import sys
from pathlib import Path
sys.path.insert(0, str(Path(sys.argv[1]).parent))
import device_pairing as edge
original_post = edge.post
def lose_activation_reply(origin, endpoint, payload, token=None):
    result = original_post(origin, endpoint, payload, token)
    if endpoint.endswith("/activate"):
        raise TimeoutError("simulated lost reply")
    return result
config = Path(sys.argv[2])
edge.post = lose_activation_reply
try:
    edge.pair(config, sys.stdin.read().strip(), True)
except TimeoutError:
    assert (config / "device-token.pending").is_file()
else:
    raise AssertionError("expected lost activation reply")
edge.post = original_post
edge.pair(config, "", True)
assert edge.heartbeat(config, True)["edge_version"] is None
receipt = edge.heartbeat(config, True, edge_version="1.3.31")
assert receipt["edge_version"] == "1.3.31"
`;
      const child = spawn('python3', ['-B', '-c', simulateLostReply, fileURLToPath(edge), config], {
        stdio: ['pipe', 'ignore', 'inherit'],
      });
      child.stdin.end(code);
      assert.equal((await once(child, 'exit'))[0], 0);
      const tokenFile = join(config, 'device-token');
      assert.equal((await stat(tokenFile)).mode & 0o777, 0o600);
      await verifyReplacement((await readFile(tokenFile, 'utf8')).trim(), '1.3.31');
    } else {
      const next = (await (await redeem(code)).json()).device_token;
      assert.equal((await activate(next)).status, 200);
      await verifyReplacement(next);
    }

    async function verifyReplacement(next, initialVersion = null) {
      assert.equal((await heartbeat(old, { edge_version: '3.0.0' })).status, 401);
      assert.equal((await listedDevice()).edge_version, initialVersion);
      assert.equal((await heartbeat(next, { edge_version: '2.0.0' })).status, 200);
      assert.equal((await listedDevice()).edge_version, '2.0.0');
      const outstanding = (await (await issue()).json()).pairing_code;
      assert.equal((await call('/manage/devices/delete', { device_id }, cookie)).status, 200);
      assert.equal((await db.query('SELECT edge_version FROM devices WHERE id=$1', [device_id])).rows[0].edge_version, null);
      assert.equal((await heartbeat(next)).status, 401);
      assert.equal((await activate(next)).status, 401);
      assert.equal((await redeem(outstanding)).status, 401);
      assert.equal((await db.query('SELECT 1 FROM site_device_access WHERE device_id=$1', [device_id])).rowCount, 0);
      const rebuilt = (await (await issue()).json()).pairing_code;
      assert.equal((await db.query('SELECT 1 FROM site_device_access WHERE device_id=$1', [device_id])).rowCount, 0);
      const fresh = (await (await redeem(rebuilt)).json()).device_token;
      assert.equal((await activate(fresh)).status, 200);
      assert.equal((await heartbeat(fresh)).status, 200);
      assert.equal((await heartbeat(next)).status, 401);
    }

    const secondSite = await call('/manage/stations', { ...details, name: 'Second site', action: 'create' }, cookie);
    assert.equal(secondSite.status, 201);
    const destination = (await secondSite.json()).id;
    const memberCookie = async (id, site) => {
      const account = { id, password: randomBytes(16).toString('hex') };
      assert.equal((await call('/manage/users', {
        ...account, action: 'create', name: id, station_ids: [site],
      }, cookie)).status, 200);
      const login = await call('/auth/login', account);
      assert.equal(login.status, 200);
      return login.headers.get('set-cookie').split(';')[0];
    };
    const sourceMember = await memberCookie('sourceMember', station_id);
    const destinationMember = await memberCookie('targetMember', destination);
    const newDevice = 'edge-test-new-site';
    const rotation = await issue();
    assert.equal(rotation.status, 201);
    const sourceKey = (await (await redeem((await rotation.json()).pairing_code)).json()).device_token;
    assert.equal((await activate(sourceKey)).status, 200);
    const image = jpeg.encode({ data: Buffer.from([1, 2, 3, 255]), width: 1, height: 1 }).data;
    const upload = async (id, site, key, eventId = randomUUID(), user = 'admin', mode = 'online') => {
      const body = new FormData();
      body.append('metadata', JSON.stringify({
        schema_version: 2, event_id: eventId, device_id: id, station_id: site, user_id: user,
        scanned_at: '2026-12-06T00:00:00Z', weighed_at: '2026-12-06T00:00:01Z',
        photo_requested_at: '2026-12-06T00:00:00Z', photo_received_at: '2026-12-06T00:00:01Z',
        weight_g: 1234, photo_sha256: sha256(image), photo_size_bytes: image.length,
        identity_mode: mode, identity_revision: '1', calibration_revision: '1', config_revision: '1',
      }));
      body.append('image', new Blob([image], { type: 'image/jpeg' }), 'photo.jpg');
      return fetch(origin + '/api/v2/weighing-events', {
        method: 'POST', headers: { authorization: 'Bearer ' + key }, body,
      });
    };
    const oldEvent = randomUUID();
    const firstUpload = await upload(device_id, station_id, sourceKey, oldEvent, badge.id, 'offline');
    assert.equal(firstUpload.status, 201);
    const oldRecord = (await firstUpload.json()).record_id;
    const replay = await upload(device_id, station_id, sourceKey, oldEvent, badge.id, 'offline');
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).record_id, oldRecord);
    assert.equal((await call('/manage/devices/delete', { device_id }, cookie)).status, 200);
    assert.equal((await call('/manage/device-pairings', { ...registration, station_id: destination }, cookie)).status, 409);
    assert.equal((await heartbeat(sourceKey)).status, 401);
    assert.equal((await upload(device_id, station_id, sourceKey, oldEvent)).status, 401);

    const newPairing = await call('/manage/device-pairings', { ...registration, device_id: newDevice, station_id: destination }, cookie);
    assert.equal(newPairing.status, 201);
    const newExchange = await call('/api/v2/device/pair', { device_id: newDevice, pairing_code: (await newPairing.json()).pairing_code });
    assert.equal(newExchange.status, 200);
    const { device_token: destinationKey } = await newExchange.json();
    assert.equal((await call('/api/v2/device/pair/activate', { device_id: newDevice }, '', destinationKey)).status, 200);
    assert.equal((await heartbeat(destinationKey, { edge_version: '1.3.31' })).status, 200);
    assert.equal((await upload(device_id, station_id, destinationKey, oldEvent)).status, 403);
    const nextUpload = await upload(newDevice, destination, destinationKey);
    assert.equal(nextUpload.status, 201);
    const newRecord = (await nextUpload.json()).record_id;

    const get = (path, member) => fetch(origin + path, { headers: { cookie: member } });
    for (const [member, ownRecord, otherRecord, ownDevices] of [
      [sourceMember, oldRecord, newRecord, []],
      [destinationMember, newRecord, oldRecord, [newDevice]],
    ]) {
      const visible = (await (await get('/manage/devices', member)).json()).rows;
      assert.deepEqual(visible.map(row => row.id), ownDevices);
      assert.deepEqual(visible.map(row => row.edge_version), ownDevices.map(() => '1.3.31'));
      assert.deepEqual((await (await get('/preview/events', member)).json()).records.map(row => row.record_id), [ownRecord]);
      assert.equal((await get('/preview/events/' + ownRecord, member)).status, 200);
      assert.equal((await get('/preview/events/' + ownRecord + '/photo', member)).status, 200);
      assert.equal((await get('/preview/events/' + otherRecord, member)).status, 404);
      assert.equal((await get('/preview/events/' + otherRecord + '/photo', member)).status, 404);
    }

    await t.test('only an administrator can delete one weighing record and replay cannot restore it', async () => {
      const eventId = randomUUID();
      const send = mode => upload(newDevice, destination, destinationKey, eventId, 'admin', mode);
      const initial = await send('online');
      assert.equal(initial.status, 201);
      const original = await initial.json();
      const path = '/preview/events/' + original.record_id;
      const remove = member => call(path + '/delete', {}, member);
      const missing = async response => {
        assert.equal(response.status, 404);
        assert.deepEqual(await response.json(), { error: 'record_not_found' });
      };
      assert.equal((await remove()).status, 401);
      assert.equal((await remove(destinationMember)).status, 403);
      assert.equal((await remove(sourceMember)).status, 403);
      assert.equal((await call(path + '/delete', { ids: [newRecord] }, cookie)).status, 400);
      assert.equal((await get(path + '/delete', cookie)).status, 403);
      const crossOrigin = await fetch(origin + path + '/delete', {
        method: 'POST', headers: { cookie, origin: 'https://other.invalid', 'content-type': 'application/json' }, body: '{}',
      });
      assert.equal(crossOrigin.status, 403);
      await missing(await call('/preview/events/' + randomUUID() + '/delete', {}, cookie));
      assert.equal((await get(path + '/photo', destinationMember)).status, 200);

      const results = await Promise.all([remove(cookie), remove(cookie)]);
      results.sort((a, b) => a.status - b.status);
      assert.equal(results[0].status, 200);
      assert.deepEqual(await results[0].json(), { ok: true });
      await missing(results[1]);
      await missing(await remove(cookie));
      const { rows: [audit] } = await db.query(
        'SELECT deleted_at, deleted_by FROM weighing_events WHERE record_id=$1', [original.record_id],
      );
      assert.ok(audit.deleted_at);
      assert.equal(audit.deleted_by, 'admin');

      const retry = await send('online');
      assert.equal(retry.status, 200);
      assert.deepEqual(await retry.json(), original);
      assert.equal((await db.query('SELECT 1 FROM classification_jobs WHERE record_id=$1', [original.record_id])).rowCount, 0);
      assert.equal((await db.query('SELECT 1 FROM weighing_evidence WHERE record_id=$1', [original.record_id])).rowCount, 1);
      await assert.rejects(applyBinResult(db, original.record_id, sha256(image), '120L'), /Check record ID/);
      await assert.rejects(applyWasteResult(db, original.record_id, sha256(image), 'glass'), /Check record ID/);
      const conflict = await send('offline');
      assert.equal(conflict.status, 409);
      assert.deepEqual(await conflict.json(), { error: 'event_content_conflict' });
      const fresh = await upload(newDevice, destination, destinationKey);
      assert.equal(fresh.status, 201);
      const freshId = (await fresh.json()).record_id;
      const correction = { previousBin: null, previousWaste: null, bin: null, waste: 'glass' };
      assert.equal((await call('/preview/events/' + newRecord + '/correction', correction, destinationMember)).status, 200);
      for (const viewer of [cookie, destinationMember]) {
        const history = await (await get('/preview/events', viewer)).json();
        const expected = viewer === cookie ? [oldRecord, newRecord, freshId] : [newRecord, freshId];
        assert.deepEqual(history.records.map(row => row.record_id).sort(), expected.sort());
        await missing(await get(path, viewer));
        assert.equal((await get(path + '/photo', viewer)).status, 404);
        await missing(await call(path + '/correction', correction, viewer));
        assert.equal((await get('/preview/events/' + newRecord, viewer)).status, 200);
        assert.equal((await get('/preview/events/' + newRecord + '/photo', viewer)).status, 200);
      }
    });
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await db.end();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
    await rm(config, { recursive: true, force: true });
  }
});
