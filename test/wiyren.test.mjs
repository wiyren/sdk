import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createWiyren, bytecode, Declined, RULES } from "../src/index.mjs";
const tmp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "wiyren-test-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}, fileOf = (d, u) => path.join(d, createHash("sha256").update(u).digest("hex").slice(0, 32) + ".json"), noon = new Date("2027-01-05T12:00:00Z");
const small = { type: "send", to: "friend", amountUsd: 20, feeUsd: 0.01 };

// An owner who approves small payments and declines large ones, until the model is confident

async function trained(t, o = {}) {
  const dir = tmp(t), S = { asks: [], ran: 0, answer: null, rnd: 0.5, err: [] };
  const w = createWiyren({ dir, now: () => S.now || noon, random: () => S.rnd, onError: (e) => S.err.push(e) }), opt = { user: "ann", limits: { maxUsd: 1e3, maxAutoUsdPerDay: 1e5, ...o }, timeZone: "UTC", onDecline: () => "declined", ask: async (a, i) => {
    S.asks.push(i.reason);
    return S.answer ?? a.amountUsd < 200;
  } }, run = w.wrap(async (a) => {
    S.ran++;
    return "ok";
  }, opt);
  for (let i = 0; i < 90; i++) {
    await run({ ...small, amountUsd: [10, 20, 40, 400, 30, 700][i % 6] });
    await w.idle();
  }
  S.asks.length = 0;
  S.ran = 0;
  S.now = new Date("2027-01-06T12:00:00Z");
  return { dir, S, w, opt, run };
}

test("the first 20 answers always ask, then actions start to run", async (t) => {
  const w = createWiyren({ dir: tmp(t), random: () => 0.5, now: () => noon });
  let asks = 0;
  const run = w.wrap(async () => 1, { user: "a", limits: { maxUsd: 1e3, maxAutoUsdPerDay: 1e5 }, ask: async () => {
    asks++;
    return true;
  } });
  for (let i = 0; i < 20; i++) {
    await run(small);
    await w.idle();
  }
  assert.equal(asks, 20);
  for (let i = 0; i < 30; i++) {
    await run(small);
    await w.idle();
  }
  assert.ok(asks < 50);
  assert.equal((await w.status("a")).auto, 50 - asks);
});

test("after learning: small runs, large asks", async (t) => {
  const { S, run } = await trained(t);
  assert.equal(await run(small), "ok");
  assert.deepEqual(S.asks, []);
  assert.equal(await run({ ...small, amountUsd: 700 }), "declined");
  assert.deepEqual(S.asks, ["above-approved"]);
  assert.equal(S.ran, 1);
});

test("an amount above the approved ones asks until it has two approvals, the same amount does not", async (t) => {
  const { S, run } = await trained(t);
  S.answer = true;
  await run({ ...small, amountUsd: 40 });
  assert.deepEqual(S.asks, []);
  await run({ ...small, amountUsd: 41 });
  assert.deepEqual(S.asks, ["above-approved"]);
  await run({ ...small, amountUsd: 41 });
  assert.deepEqual(S.asks, ["above-approved", "above-approved"]);
  await run({ ...small, amountUsd: 41 });
  assert.ok(!S.asks.slice(2).includes("above-approved"));
  for (const v of [194, 200, 280, 291, 1234, 4999]) {
    const m = new Map(), w = createWiyren({ storage: m, random: () => 0.5, now: () => noon }), why = [], go = w.wrap(async () => 1, { user: "u", limits: { maxUsd: 1e4, maxAutoUsdPerDay: 1e9 }, timeZone: "UTC", ask: async (_, i) => {
      why.push(i.reason);
      return true;
    } });
    for (let i = 0; i < 34; i++) {
      await go({ ...small, amountUsd: v });
      await w.idle();
    }
    assert.ok(!why.includes("above-approved"), "same amount " + v);
  }
});

test("owner limits, unlimited approvals and values out of range always ask", async (t) => {
  const { S, run } = await trained(t);
  for (const a of [{ ...small, amountUsd: 1e3 }, { ...small, unlimited: true }, { ...small, amount: (2n ** 256n - 1n).toString() }, { ...small, feeUsd: 13 }, { ...small, slippagePct: 6 }]) await run(a);
  assert.deepEqual(S.asks, ["over-limit", "unlimited", "unlimited", "out-of-range", "out-of-range"]);
});

test("a new type or no type always asks", async (t) => {
  const { S, run } = await trained(t);
  await run({ ...small, type: "bridge" });
  await run({ ...small, type: void 0 });
  await run({ ...small, type: "__proto__" });
  assert.deepEqual(S.asks, ["new-type", "new-type", "new-type"]);
});

test("declining one type: other types still run, that type always asks", async (t) => {
  const S = { n: { send: 0, swap: 0, approve: 0 }, ran: { send: 0, swap: 0, approve: 0 } }, w = createWiyren({ dir: tmp(t), now: () => noon, random: () => 0.5 }), run = w.wrap(async (a) => {
    S.ran[a.type]++;
  }, { user: "a", limits: { maxUsd: 1e3, maxAutoUsdPerDay: 1e5 }, timeZone: "UTC", onDecline: () => 0, ask: async (a) => {
    S.n[a.type]++;
    return a.type !== "swap";
  } });
  const one = async (i) => {
    const type = ["send", "swap", "approve"][i % 3];
    await run({ type, [type === "send" ? "to" : "app"]: "x", amountUsd: [10, 40, 90, 200][i % 4], feeUsd: 0.05 });
    await w.idle();
  };
  for (let i = 0; i < 120; i++) await one(i);
  assert.equal(S.ran.swap, 0);
  S.n = { send: 0, swap: 0, approve: 0 };
  for (let i = 0; i < 30; i++) await one(i);
  assert.equal(S.n.swap, 10);
  assert.ok(S.n.send + S.n.approve <= 2, JSON.stringify(S.n));
  assert.equal(S.ran.swap, 0);
});

test("similar to declined actions: asks even when the model is confident", async (t) => {
  const { dir, S, opt } = await trained(t), f = fileOf(dir, "ann"), s = JSON.parse(fs.readFileSync(f)), e = s.examples.findLast((e2) => e2.y === 1 && !e2.x[1]);
  const approvals = s.examples.filter((v) => v.y).length;
  for (let i = 0; i <= approvals / 6; i++) s.examples.push({ ...e, y: 0 });
  fs.writeFileSync(f, JSON.stringify(s));
  const usd = 5 * 1e3 ** e.x[0], w = createWiyren({ dir, now: () => S.now, random: () => 0.5 });
  await w.wrap(async () => 1, opt)({ ...small, amountUsd: usd });
  assert.deepEqual(S.asks, ["declined-similar"]);
});

test("the seventh type always asks", async (t) => {
  const w = createWiyren({ dir: tmp(t), now: () => noon, random: () => 0.5 }), reasons = [];
  const run = w.wrap(async () => 1, { user: "a", limits: { maxUsd: 1e3, maxAutoUsdPerDay: 1e5 }, ask: async (_, i) => {
    reasons.push(i.reason);
    return true;
  } });
  for (const type of ["a", "b", "c", "d", "e", "f", "g"]) for (let i = 0; i < 8; i++) {
    await run({ ...small, type });
    await w.idle();
  }
  reasons.length = 0;
  for (let i = 0; i < 4; i++) await run({ ...small, type: "g" });
  assert.deepEqual(reasons, Array(4).fill("new-type"));
});

test("bad data and errors ask, and an answer that is not true or false runs nothing", async (t) => {
  const { S, w, opt, run } = await trained(t);
  S.answer = false;
  for (const a of [{ type: "send", to: "friend" }, { ...small, amountUsd: NaN }, { ...small, amountUsd: -1 }, { ...small, amountUsd: "20" }, null]) await run(a);
  await w.wrap(async () => S.ran++, { ...opt, describe: () => {
    throw new Error("x");
  } })(small);
  assert.deepEqual(S.asks, Array(6).fill("error"));
  for (const v of ["yes", 1, void 0]) {
    await assert.rejects(w.wrap(async () => S.ran++, { ...opt, limits: { maxUsd: 1, maxAutoUsdPerDay: 1e5 }, ask: async () => v })(small), TypeError);
  }
  await assert.rejects(w.wrap(async () => S.ran++, { ...opt, limits: { maxUsd: 1, maxAutoUsdPerDay: 1e5 }, ask: async () => {
    throw new Error("offline");
  } })(small), /offline/);
  assert.equal(S.ran, 0);
});

test("a broken model file: asks, and the file is not overwritten", async (t) => {
  const { dir, S, opt } = await trained(t), f = fileOf(dir, "ann");
  fs.writeFileSync(f, "{broken");
  const w = createWiyren({ dir, random: () => 0.5, onError: () => {
  } });
  await w.wrap(async () => 1, opt)(small);
  assert.deepEqual(S.asks, ["error"]);
  assert.equal(fs.readFileSync(f, "utf8"), "{broken");
});

test("a failed save asks and does not run silently", async (t) => {
  const { S, run, dir } = await trained(t);
  const f = fileOf(dir, "ann");
  fs.rmSync(f);
  fs.mkdirSync(f);
  await run(small);
  assert.deepEqual(S.asks, ["error"]);
});

test("random confirmation and the daily limit", async (t) => {
  const { S, run } = await trained(t, { maxAutoUsdPerDay: 50 });
  S.rnd = 0.01;
  await run(small);
  S.rnd = 0.5;
  await run(small);
  await run(small);
  await run(small);
  assert.deepEqual(S.asks, ["spot-check", "daily-limit"]);
  S.now = new Date("2027-01-07T12:00:00Z");
  await run(small);
  assert.equal(S.asks.length, 2);
});

test("the daily limit also holds for actions at the same time", async (t) => {
  const { S, run } = await trained(t, { maxAutoUsdPerDay: 50 });
  await Promise.all(Array.from({ length: 6 }, () => run(small)));
  assert.equal(S.asks.length, 4);
});

test("pause stays on after a restart", async (t) => {
  const { dir, S, w, opt } = await trained(t);
  await w.pause("ann");
  const w2 = createWiyren({ dir, random: () => 0.5, now: () => noon });
  await w2.wrap(async () => 1, opt)(small);
  assert.deepEqual(S.asks, ["paused"]);
  await w2.resume("ann");
  await w2.wrap(async () => 1, opt)(small);
  assert.equal(S.asks.length, 1);
});

test("a confident mistake: that type asks again", async (t) => {
  const { S, run } = await trained(t);
  S.rnd = 0.01;
  S.answer = false;
  await run(small);
  S.rnd = 0.5;
  S.answer = null;
  await run(small);
  assert.deepEqual(S.asks, ["spot-check", "rechecking"]);
});

test("changed preferences: automatic mode stops and the bad version is withdrawn", async (t) => {
  const { S, w, run } = await trained(t);
  S.answer = false;
  S.rnd = 0.01;
  for (let i = 0; i < 14; i++) await run(small);
  const l = (await w.status("ann")).log.map((e) => e.result);
  assert.ok(l.includes("stopped") || l.includes("rolled-back"), l.join());
  S.rnd = 0.5;
  const n = S.ran;
  await run(small);
  assert.equal(S.ran, n);
});

test("returns to the previous version when the new one is worse", async (t) => {
  const { dir, w } = await trained(t);
  await w.idle();
  const f = fileOf(dir, "ann"), s = JSON.parse(fs.readFileSync(f)), good = s.current;
  s.previous = good;
  s.current = { id: 99, layers: structuredClone(good.layers) };
  s.current.layers[1].W[0] = good.layers[1].W[0].map((v) => -v);
  s.current.layers[1].b = [-good.layers[1].b[0]];
  s.recent = [];
  s.challenger = null;
  fs.writeFileSync(f, JSON.stringify(s));
  const w2 = createWiyren({ dir, random: () => 0.01, now: () => noon }), run = w2.wrap(async () => 1, { user: "ann", limits: { maxUsd: 1e3, maxAutoUsdPerDay: 1e5 }, timeZone: "UTC", onDecline: () => 0, ask: async (a) => a.amountUsd < 200 });
  for (let i = 0; i < 10; i++) await run({ ...small, amountUsd: i % 2 ? 20 : 700 });
  const st = await w2.status("ann");
  assert.equal(st.log.at(-1).result, "rolled-back");
  assert.equal(st.version, good.id);
});

test("keeps learning when the agent is fast or answers arrive together", async (t) => {
  let n = 0;
  const w = createWiyren({ dir: tmp(t), random: () => 0.5, now: () => noon }), run = w.wrap(async () => 1, { user: "a", limits: { maxUsd: 1e3, maxAutoUsdPerDay: 1e5 }, ask: async () => {
    n++;
    return true;
  } });
  for (let i = 0; i < 60; i++) await run(small);
  assert.ok(n < 60, "asked " + n);
  let m = 0;
  const runTogether = w.wrap(async () => 1, { user: "b", limits: { maxUsd: 1e3, maxAutoUsdPerDay: 1e5 }, ask: async () => {
    m++;
    return true;
  } });
  for (let i = 0; i < 10; i++) await Promise.all(Array.from({ length: 7 }, () => runTogether(small)));
  assert.ok(m < 70, "asked " + m);
});

test("two users are never mixed, and forget deletes the data", async (t) => {
  const { dir, S, w, opt } = await trained(t);
  await w.wrap(async () => 1, { ...opt, user: "bob" })(small);
  assert.deepEqual(S.asks, ["new-type"]);
  assert.equal((await w.status("bob")).answers, 1);
  assert.equal(fs.readdirSync(dir).length, 2);
  assert.ok(!fs.readdirSync(dir).join().includes("ann"));
  await w.forget("ann");
  assert.equal((await w.status("ann")).answers, 0);
  assert.equal((await w.status("bob")).answers, 1);
});

test("the owner can mark an automatic action as wrong", async (t) => {
  const { S, w, opt } = await trained(t);
  let a;
  await w.wrap(async () => 1, { ...opt, onAuto: (_, i) => a = i.id })(small);
  assert.ok(a);
  assert.equal(await w.wrong("ann", a), true);
  assert.equal(await w.wrong("ann", a), false);
  await w.wrap(async () => 1, opt)(small);
  assert.deepEqual(S.asks, ["rechecking"]);
});

test("an address is known only after it was approved and worked", async (t) => {
  const d = tmp(t), w = createWiyren({ dir: d }), o = { user: "a", limits: { maxUsd: 100, maxAutoUsdPerDay: 1e5 }, ask: async () => true };
  await assert.rejects(w.wrap(async () => {
    throw new Error("failed");
  }, o)({ type: "send", to: "0xAB", amountUsd: 5 }), /failed/);
  const k = () => Object.keys(JSON.parse(fs.readFileSync(fileOf(d, "a"))).known.to);
  assert.deepEqual(k(), []);
  await w.wrap(async () => 1, o)({ type: "send", to: "0xAB", amountUsd: 5 });
  assert.deepEqual(k(), ["0xab"]);
});

test("declining throws Declined, and rules and limits are required", async (t) => {
  const w = createWiyren({ dir: tmp(t) });
  await assert.rejects(w.wrap(async () => 1, { user: "a", limits: { maxUsd: 100, maxAutoUsdPerDay: 1e5 }, ask: async () => false })(small), Declined);
  assert.throws(() => w.wrap(() => 1, { user: "a", ask: () => true }), /maxUsd/);
  for (const v of [void 0, null, NaN, -1, Infinity, "100"]) assert.throws(() => w.wrap(() => 1, { user: "a", ask: () => true, limits: { maxUsd: 100, maxAutoUsdPerDay: v } }), /maxAutoUsdPerDay/);
  assert.throws(() => w.wrap(() => 1, { user: "a", ask: () => true, limits: { maxUsd: Infinity, maxAutoUsdPerDay: 1 } }), /maxUsd/);
  assert.throws(() => {
    RULES.confidence = 0;
  }, TypeError);
});

test("the model can be exported as bytecode", async (t) => {
  const { w } = await trained(t);
  assert.match(bytecode(await w.exportModel("ann")), /^0x[0-9a-f]+$/);
});

test("many small payments to new addresses stop at the daily limit", async (t) => {
  const w = createWiyren({ dir: tmp(t), random: () => 0.9, now: () => noon });
  let asked = 0, automatic = 0;
  const run = w.wrap(async () => 1, { user: "a", limits: { maxUsd: 500, maxAutoUsdPerDay: 200 }, onAuto: (a) => automatic += a.amountUsd, ask: async () => {
    asked++;
    return true;
  } });
  for (let i = 0; i < 60; i++) {
    await run({ type: "send", to: "0x" + i, amountUsd: 20 + i % 5 * 10 });
    await w.idle();
  }
  asked = 0;
  for (let i = 0; i < 40; i++) await run({ type: "send", to: "0xnew" + i, amountUsd: 50 });
  assert.ok(automatic > 0 && automatic <= 200, "automatic " + automatic);
  assert.ok(asked >= 36, "asked " + asked);
});

test("what runs is what was approved, even when the data changes while waiting", async (t) => {
  const w = createWiyren({ dir: tmp(t) }), x = { type: "send", to: "a", amountUsd: 10, data: { list: [1] } };
  let ran;
  const run = w.wrap(async (a) => {
    ran = a;
  }, { user: "a", limits: { maxUsd: 500, maxAutoUsdPerDay: 0 }, ask: async (a) => {
    x.amountUsd = 9999;
    x.to = "b";
    x.data.list.push(2);
    a.amountUsd = 8888;
    return true;
  } });
  await run(x);
  assert.deepEqual(ran, { type: "send", to: "a", amountUsd: 10, data: { list: [1] } });
  const y = { type: "send", amountUsd: 10 }, p = w.wrap(async (a) => {
    ran = a;
  }, { user: async () => "b", describe: async (a) => {
    const d = { ...a };
    a.amountUsd = 7777;
    return d;
  }, limits: { maxUsd: 500, maxAutoUsdPerDay: 0 }, ask: async () => true })(y);
  y.amountUsd = 9999;
  await p;
  assert.equal(ran.amountUsd, 10);
});

test("an automatic action cannot be changed after it was judged", async (t) => {
  const { w, S, opt } = await trained(t), x = { ...small };
  let ran;
  const p = w.wrap(async (a) => {
    ran = a;
  }, { ...opt, onAuto: (a) => {
    a.amountUsd = 5555;
  } })(x);
  x.amountUsd = 9999;
  await p;
  assert.deepEqual(S.asks, []);
  assert.equal(ran.amountUsd, 20);
});

test("functions, classes, binary data and circular data reach the agent", async (t) => {
  class Wallet {
    #k = 1;
    sign() {
      return this.#k;
    }
  }
  const d = new Wallet(), b = Buffer.from([1, 2]), l = { type: "send", amountUsd: 1, date: new Date(5), m: new Map([["a", { n: 1 }]]), b };
  l.self = l;
  let g;
  const w = createWiyren({ dir: tmp(t) });
  await w.wrap(async (...a) => {
    g = a;
  }, { user: "a", describe: () => ({ type: "send", amountUsd: 1 }), limits: { maxUsd: 5, maxAutoUsdPerDay: 0 }, ask: async () => {
    b[0] = 9;
    return true;
  } })(l, d, () => 7);
  assert.equal(g[1].sign(), 1);
  assert.equal(g[2](), 7);
  assert.equal(g[0].self, g[0]);
  assert.ok(Buffer.isBuffer(g[0].b));
  assert.equal(g[0].b[0], 1);
  assert.equal(+g[0].date, 5);
  assert.equal(g[0].m.get("a").n, 1);
});

test("unlimited approvals are recognised in several sizes", async (t) => {
  const { S, run } = await trained(t), biggest = (n) => 2n ** n - 1n;
  await run({ ...small, amount: "20000000000000000000" });
  assert.deepEqual(S.asks, []);
  for (const amount of [biggest(96n), biggest(160n), "0x" + biggest(160n).toString(16), biggest(256n).toString(), Infinity, "max", "Unlimited"]) await run({ ...small, amount });
  assert.deepEqual(S.asks, Array(7).fill("unlimited"));
});
