// The rules that decide when an action may run
// Each test starts from a saved state with a fixed model, so only the rules decide
import test from "node:test";
import assert from "node:assert/strict";
import { createWiyren } from "../src/index.mjs";
const zero = (h, w) => Array.from({ length: h }, () => Array(w).fill(0)), model = (b) => [{ W: zero(16, 14), b: Array(16).fill(0) }, { W: zero(1, 16), b: [b] }], SURE = 10, MAYBE = 0.5;
const size = (usd) => Math.round(Math.log(Math.max(usd, 5) / 5) / Math.log(1e3) * 1e4) / 1e4, ex = (usd, { y = 1, fresh = 0, fee = 0, t = "send" } = {}) => ({ x: [size(usd), fresh, 0, 0, 0, fee / 12, 0, 0, 1, 0, 0, 0, 0, 0], y, t }), many = (n, ...a) => Array.from({ length: n }, () => ex(...a));

function start({ examples = [], shared = [], b = SURE, answers = 30, yes = examples.filter((e) => e.y).length, current = true, random = 0.5, limits = { maxUsd: 1e3, maxAutoUsdPerDay: 1e5 } } = {}) {
  const S = { asks: [], answer: true, random, text: JSON.stringify({ v: 2, slots: ["send"], paused: false, seq: 1, current: current ? { id: 1, layers: model(b) } : null, previous: null, challenger: null, recent: [], examples, shared, imported: null, answers, trainedAt: 1e6, known: { to: { friend: 1 }, app: {}, token: {} }, types: { send: { yes, no: 0, hold: 0 } }, autos: [], spent: { day: "", usd: 0 }, stats: { asked: 0, auto: 0, declined: 0 }, log: [] }) };
  S.w = createWiyren({ storage: { get: () => S.text, set: (_, t) => {
    S.text = t;
  }, delete: () => {
  } }, now: () => new Date("2027-01-05T12:00:00Z"), random: () => S.random, onError: (e) => {
    throw e;
  } });
  const run = S.w.wrap(async () => 1, { user: "u", limits, timeZone: "UTC", onDecline: () => 0, ask: async (_, q) => {
    S.last = q.reason;
    return S.answer;
  } });

  // Returns the reason for asking, or null when the action ran by itself
  S.go = async (amountUsd, to = "friend", more = {}) => {
    S.last = null;
    await run({ type: "send", to, amountUsd, ...more });
    return S.last;
  };
  S.state = () => JSON.parse(S.text);
  return S;
}

test("a large amount to a new address asks, also when that amount is approved for known addresses", async () => {
  const S = start({ examples: [...many(10, 400), ...many(10, 20, { fresh: 1 })] });
  assert.equal(await S.go(400), null);
  assert.equal(await S.go(20, "new-1"), null);
  S.answer = false;
  assert.equal(await S.go(400, "new-2"), "above-approved");
});

test("two approvals of at least that amount are needed", async () => {
  const S = start({ examples: many(10, 40) });
  assert.equal(await S.go(40), null);
  assert.equal(await S.go(41), "above-approved");
  assert.equal(await S.go(41), "above-approved");
  assert.equal(await S.go(41), null);
  assert.equal(await S.go(42), "above-approved");
});

test("one wrong click does not open larger amounts or new addresses", async () => {
  const S = start({ examples: many(20, 40) });
  assert.equal(await S.go(900, "stranger"), "above-approved");
  S.answer = false;
  for (const [usd, to] of [[900, "stranger"], [900, "other"], [500, "friend"], [41, "friend"], [40, "other"]]) assert.equal(await S.go(usd, to), "above-approved", usd + " " + to);
});

test("the same amount again is not treated as higher, a slightly higher one is", async () => {
  for (const usd of [7, 20, 194, 280, 291, 999]) for (const [v, why] of [[usd, null], [usd * 1.002, "above-approved"]]) {
    const S = start({ examples: many(10, usd), limits: { maxUsd: 5e3, maxAutoUsdPerDay: 1e5 } });
    assert.equal(await S.go(v), why, usd + " then " + v);
  }
});

test("an approval that comes back with a model counts once", async () => {
  const S = start({ examples: [...many(20, 40), ex(900)], shared: [ex(900)] });
  S.answer = false;
  assert.equal(await S.go(900), "above-approved");
  const T = start({ examples: [...many(20, 40), ex(900)], shared: many(2, 900) });
  assert.equal(await T.go(900), null);
  const few = many(8, 40), L = start({ examples: few, shared: many(8, 40), answers: 8 });
  assert.equal(await L.go(40), "learning");
});

test("imported answers count, but six answers and one approval must come from this agent", async () => {
  const shared = many(15, 40);
  assert.equal(await start({ examples: many(5, 40), shared, answers: 5 }).go(40), "learning");
  assert.equal(await start({ examples: many(6, 41), shared, answers: 6 }).go(40), null);
  assert.equal(await start({ examples: many(6, 40, { t: "buy" }), shared, answers: 6, yes: 0 }).go(40), "new-type");
  assert.equal(await start({ examples: many(13, 40), answers: 13 }).go(40), "learning", "without imported answers the first 20 stay");
});

test("an unsure model runs only what is not riskier than approved actions", async () => {
  assert.equal(await start({ examples: many(5, 100), b: MAYBE }).go(50), null);
  assert.equal(await start({ examples: many(2, 100), b: MAYBE, yes: 5 }).go(50), "unsure");
  assert.equal(await start({ examples: many(5, 100), b: -MAYBE }).go(50), "unsure");
  assert.equal(await start({ examples: many(5, 100), b: MAYBE }).go(50, "friend", { feeUsd: 5 }), "unsure");
});

test("a new address never runs on approvals of other new addresses alone", async () => {
  const S = start({ examples: many(8, 100, { fresh: 1 }), b: MAYBE });
  S.answer = false;
  assert.equal(await S.go(40, "stranger"), "unsure");
  const T = start({ examples: [...many(8, 100, { fresh: 1 }), ex(40, { fresh: 1, y: 0 })] });
  T.answer = false;
  assert.equal(await T.go(40, "stranger"), "declined-similar");
});

test("declined actions that were as safe keep it asking", async () => {
  assert.equal(await start({ examples: [...many(5, 100), ex(50, { y: 0 })] }).go(50), "declined-similar");
  assert.equal(await start({ examples: [...many(5, 100), ex(50, { y: 0 })], b: MAYBE }).go(50), "unsure");
  assert.equal(await start({ examples: [...many(6, 100), ex(50, { y: 0 })] }).go(50), null);
});

test("a mistake that would have run turns on rechecking, for sure and unsure models", async () => {
  for (const b of [SURE, MAYBE]) {
    const S2 = start({ examples: many(30, 100), b });
    S2.random = 0.01;
    S2.answer = false;
    assert.equal(await S2.go(50), "spot-check");
    assert.equal(S2.state().types.send.hold, 5);
    S2.random = 0.5;
    assert.equal(await S2.go(50), "rechecking");
  }
  const S = start({ examples: many(30, 100) });
  S.answer = false;
  assert.equal(await S.go(400), "above-approved");
  assert.equal(S.state().types.send.hold, 0);
});

test("limits, unlimited approvals, pause, daily total and random confirmation always ask", async () => {
  const S = start({ examples: many(50, 999), limits: { maxUsd: 500, maxAutoUsdPerDay: 100 } });
  assert.equal(await S.go(500), "over-limit");
  assert.equal(await S.go(50, "friend", { unlimited: true }), "unlimited");
  assert.equal(await S.go(50, "friend", { feeUsd: 13 }), "out-of-range");
  assert.equal(await S.go(60), null);
  assert.equal(await S.go(60), "daily-limit");
  S.random = 0.049;
  assert.equal(await S.go(10), "spot-check");
  await S.w.pause("u");
  assert.equal(await S.go(10), "paused");
});

test("a first version passes with 6 of 6, or 8 of 10, and not with less", async () => {
  const trial = async (wrong) => {
    const S = start({ current: false, examples: many(10, 40) }), s = S.state();
    s.challenger = { id: 2, layers: model(SURE), n: 0, hits: 0, old: 0 };
    S.text = JSON.stringify(s);
    let n = 0;
    while (S.state().challenger && n < 12) {
      S.answer = !wrong.includes(n++);
      await S.go(40);
    }
    return [n, S.state().log.at(-1).result];
  };
  assert.deepEqual(await trial([]), [6, "promoted"]);
  assert.deepEqual(await trial([5]), [10, "promoted"]);
  assert.deepEqual(await trial([0, 1]), [10, "promoted"]);
  assert.deepEqual(await trial([0, 1, 2]), [10, "rejected"]);
});
