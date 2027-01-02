import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createWiyren } from '../src/index.mjs';
import { createVault, agentAccess } from '../src/lock.mjs';
import { useSavedModel, askForModel } from '../src/saved.mjs';

// A stand-in for the storage. reply decides what each request gets
let server, storage, reply, seen;
before(async () => {
  server = http.createServer((req, res) => { seen = { path: req.url, token: req.headers.authorization }; const [status, value] = reply(req); res.writeHead(status); res.end(JSON.stringify(value)); });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  storage = 'http://127.0.0.1:' + server.address().port;
});
after(() => server.close());

const layers = [{ W: Array.from({ length: 16 }, () => Array(14).fill(0.1)), b: Array(16).fill(0) }, { W: [Array(16).fill(0.1)], b: [0] }];
const model = { slots: ['send'], layers, lists: { me: [{ x: [0.3, 0, 0, 0, 0, 0, 0, 0], y: 1, t: 'send' }] } };
const engine = () => createWiyren({ storage: new Map(), onError: e => { throw e; } });

test('a saved model is opened with the agent key and starts under test', async () => {
  const { vault } = await createVault({ model }), key = await vault.addAgent({ name: 'mine' }), file = await vault.save(), wiyren = engine(), use = () => useSavedModel(wiyren, { user: 'ann', key, storage });
  reply = () => [200, { version: 1, file }];
  assert.deepEqual(await use(), { state: 'updated', version: 1 });
  assert.equal(seen.path, '/agent/model');
  assert.equal(seen.token, 'Bearer ' + await agentAccess(key));
  assert.ok(!seen.token.includes(key.split('_').slice(3).join('_')), 'the secret of the key is never sent');
  assert.deepEqual((await wiyren.status('ann')).imported, { version: 1, result: 'testing' });
  assert.deepEqual(await use(), { state: 'current', version: 1 });
  const next = await vault.save();
  reply = () => [200, { version: 2, file: next }];
  assert.deepEqual(await use(), { state: 'updated', version: 2 });
  reply = () => [200, { version: 1, file }];
  await assert.rejects(use(), /older/);
});

test('a lost connection or a removed key never stops the agent', async () => {
  const { vault } = await createVault({ model }), key = await vault.addAgent({ name: 'mine' }), file = await vault.save(), wiyren = engine(), use = at => useSavedModel(wiyren, { user: 'ann', key, storage: at || storage });
  reply = () => [200, { version: 1, file }];
  await use();
  for (const [answer, state] of [[[500, {}], 'unreachable'], [[429, {}], 'unreachable'], [[403, {}], 'removed'], [[404, { code: 'NO_MODEL' }], 'removed'], [[200, { version: 1, file: null }], 'current']]) {
    reply = () => answer;
    assert.deepEqual(await use(), { state, version: 1 });
  }
  assert.equal((await use('http://127.0.0.1:1')).state, 'unreachable');
});

test('a file for someone else, a changed file and a wrong key are refused', async () => {
  const a = await createVault({ model }), b = await createVault({ model }), key = await a.vault.addAgent({ name: 'mine' }), other = await b.vault.save(), file = await a.vault.save();
  reply = () => [200, { version: 1, file: other }];
  await assert.rejects(useSavedModel(engine(), { user: 'ann', key, storage }), /not allowed/);
  reply = () => [200, { version: 1, file: file.replace('"wiyren":1,"body":"{', '"wiyren":1,"body":" {') }];
  await assert.rejects(useSavedModel(engine(), { user: 'ann', key, storage }), /changed/);
  await assert.rejects(useSavedModel(engine(), { user: 'ann', key: 'wrong', storage }), /not a WIYREN agent key/);
});

test('a project asks with a link and a code', async () => {
  reply = req => req.method === 'POST' ? [200, { expires: Date.now() + 6e5 }] : [200, { state: 'declined' }];
  const request = await askForModel({ projectKey: 'wiyren_project_' + 'a'.repeat(16) + '_' + 'b'.repeat(43), storage });
  assert.match(request.link, /^https:\/\/wiyren\.com\/app#allow=[0-9a-f]{32}$/);
  assert.match(request.code, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  assert.deepEqual(await request.wait(), { state: 'declined' });
});
