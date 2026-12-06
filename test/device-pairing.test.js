import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { migrate } from '../src/migrate.js';
import { makeServer } from '../src/server.js';

test('device pairing activates a single key and deletion requires fresh pairing', async () => {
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
    const registration = { device_id, station_id: 'station', user_id: 'admin', max_weight_g: 50000 };
    const issue = () => call('/manage/device-pairings', registration, cookie);
    const redeem = code => call('/api/v2/device/pair', { device_id, pairing_code: code });
    const activate = token => call('/api/v2/device/pair/activate', { device_id }, '', token);
    const heartbeat = token => call('/api/v2/device/heartbeat', {}, '', token);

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
    assert.equal((await heartbeat(old)).status, 200);
    assert.equal((await db.query('SELECT user_id FROM user_devices WHERE device_id=$1', [device_id])).rows[0].user_id, 'admin');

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
`;
      const child = spawn('python3', ['-B', '-c', simulateLostReply, fileURLToPath(edge), config], {
        stdio: ['pipe', 'ignore', 'inherit'],
      });
      child.stdin.end(code);
      assert.equal((await once(child, 'exit'))[0], 0);
      const tokenFile = join(config, 'device-token');
      assert.equal((await stat(tokenFile)).mode & 0o777, 0o600);
      await verifyReplacement((await readFile(tokenFile, 'utf8')).trim());
    } else {
      const next = (await (await redeem(code)).json()).device_token;
      assert.equal((await activate(next)).status, 200);
      await verifyReplacement(next);
    }

    async function verifyReplacement(next) {
      assert.equal((await heartbeat(old)).status, 401);
      assert.equal((await heartbeat(next)).status, 200);
      const outstanding = (await (await issue()).json()).pairing_code;
      assert.equal((await call('/manage/devices/delete', { device_id }, cookie)).status, 200);
      assert.equal((await heartbeat(next)).status, 401);
      assert.equal((await activate(next)).status, 401);
      assert.equal((await redeem(outstanding)).status, 401);
      assert.equal((await db.query('SELECT 1 FROM user_devices WHERE device_id=$1', [device_id])).rowCount, 0);
      const rebuilt = (await (await issue()).json()).pairing_code;
      const fresh = (await (await redeem(rebuilt)).json()).device_token;
      assert.equal((await activate(fresh)).status, 200);
      assert.equal((await heartbeat(fresh)).status, 200);
      assert.equal((await heartbeat(next)).status, 401);
    }
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await db.end();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
    await rm(config, { recursive: true, force: true });
  }
});
