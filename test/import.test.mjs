import test from 'node:test';
import assert from 'node:assert/strict';
import { createWiyren } from '../src/index.mjs';

const limits = { maxUsd: 500, maxAutoUsdPerDay: 5000 };
const agent = () => { const saved = new Map(); return { saved, wiyren: createWiyren({ storage: saved, random: () => 0.5, now: () => new Date('2027-01-05T12:00:00Z') }) }; };

// A model that approves amounts below 200 USD, trained in one agent
async function trained() {
  const { wiyren } = agent(), run = wiyren.wrap(async () => 1, { user: 'ann', limits, timeZone: 'UTC', onDecline: () => 0, ask: async a => a.amountUsd < 200 });
  for (let i = 0; i < 90; i++) { await run({ type: 'send', to: 'maya', amountUsd: [10, 20, 40, 400, 30, 300][i % 6], feeUsd: 0.01 }); await wiyren.idle(); }
  const { layers } = await wiyren.exportModel('ann'), { examples, contacts } = await wiyren.exportAnswers('ann');
  return { id: 'model-1', version: 1, slots: ['send'], layers, examples, contacts };
}

test('an imported model is under test, and at least 6 answers come from this agent', async () => {
  const { wiyren } = agent(); let asked = 0; assert.equal(await wiyren.importModel('ann', await trained()), true);
  assert.deepEqual((await wiyren.status('ann')).imported, { version: 1, result: 'testing' });
  const run = wiyren.wrap(async () => 1, { user: 'ann', limits, timeZone: 'UTC', onDecline: () => 0, ask: async a => { asked++; return a.amountUsd < 200; } });
  for (let i = 0; i < 20; i++) { await run({ type: 'send', to: 'maya', amountUsd: i % 2 ? 20 : 400, feeUsd: 0.01 }); await wiyren.idle(); if (i === 4) assert.equal(asked, 5); }
  assert.ok(asked >= 6 && asked < 20, 'asked ' + asked); assert.equal((await wiyren.status('ann')).imported.result, 'passed');
});

test('contacts are known only when they are given, and limits are never imported', async () => {
  const model = await trained(), known = async m => { const { wiyren, saved } = agent(); await wiyren.importModel('ann', m); return JSON.parse(saved.get('ann')); };
  assert.deepEqual(Object.keys((await known(model)).known.to), ['maya']); const s = await known({ ...model, contacts: null, limits: { maxUsd: 1e9 }, answers: 500 });
  assert.deepEqual(s.known, { to: {}, app: {}, token: {} }); assert.equal(s.answers, 0); assert.ok(!JSON.stringify(s).includes('1000000000'));
});

test('older versions, other models and broken models are refused', async () => {
  const model = await trained(), { wiyren } = agent(); await wiyren.importModel('ann', { ...model, version: 2 });
  await assert.rejects(wiyren.importModel('ann', model), /older/); await assert.rejects(wiyren.importModel('ann', { ...model, id: 'other', version: 3 }), /another model/);
  for (const bad of [null, {}, { ...model, layers: [] }, { ...model, version: 0 }, { ...model, examples: [{ x: [NaN], y: 1, t: 'send' }] }]) assert.throws(() => wiyren.importModel('bob', bad), /cannot be imported/);
});
