// A simulated agent. Nothing is sent. Run it with: npm run example
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWiyren } from '../src/index.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiyren-example-'));
let hour = 0; // each action is 3 hours after the last one
const wiyren = createWiyren({ dir, now: () => new Date(Date.UTC(2027, 0, 1, hour)) });
const agent = { run: async action => `done: ${action.type} ${action.amountUsd} USDG` };

let asked = 0;
const run = wiyren.wrap(agent.run, {
  user: 'demo-owner',
  limits: { maxUsd: 1000, maxAutoUsdPerDay: 1000 },
  onDecline: () => 'declined',
  // A real agent shows its own approve and decline buttons here. This owner says no from 300 USDG.
  ask: async action => { asked++; return action.amountUsd < 300; },
});

const amounts = [10, 25, 400, 60, 120, 700, 15, 200], block = 40;
for (let i = 1; i <= block * 5; i++) {
  hour += 3;
  await run({ type: 'send', to: 'friend' + (i % 5), amountUsd: amounts[Math.floor(Math.random() * amounts.length)], feeUsd: 0.01 });
  if (i % block === 0) { console.log(`actions ${i - block + 1}-${i}: asked ${asked} of ${block}`); asked = 0; }
}
await wiyren.idle();
const { log, ...status } = await wiyren.status('demo-owner');
console.log(status);
fs.rmSync(dir, { recursive: true, force: true });
