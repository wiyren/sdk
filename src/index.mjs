// WIYREN: a personalized model that determines when an agent can act and when it requires confirmation.
// Experimental and unaudited. Needs Node 18 or newer. No packages, no network.
import { read, score, rng, learn, quant, compile } from "./model.mjs";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

// Fixed rules. The model cannot change any of these.
const RULES = Object.freeze({ firstAnswers: 20, confidence: 0.95, spotCheck: 0.05, trial: 10, typeApprovals: 3, types: 6, similar: 3, sameRiskApprovals: 2, answersHere: 6, earlyTrial: 6, clearApprovals: 3, clearPerDecline: 6, seesUsd: 5e3, seesFeeUsd: 12, seesSlippagePct: 5, keep: 400 });

class Declined extends Error {
  constructor(action) {
    super("The owner declined this action");
    this.name = "Declined";
    this.code = "WIYREN_DECLINED";
    this.action = action;
  }
}
const key = (v) => {
  const s = String(v).trim();
  return /^0x[0-9a-f]+$/i.test(s) ? s.toLowerCase() : s;
};
const blank = () => ({ v: 2, slots: [], paused: false, seq: 0, current: null, previous: null, challenger: null, recent: [], examples: [], shared: [], imported: null, answers: 0, trainedAt: 0, known: { to: {}, app: {}, token: {} }, types: {}, autos: [], spent: { day: "", usd: 0 }, stats: { asked: 0, auto: 0, declined: 0 }, log: [] });
const pGo = (model, x) => 1 / (1 + Math.exp(-Number(score(model.layers, x)) / 65536));
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// A private copy of plain data, so nothing can change it while the owner decides. Functions and class instances stay as they are.
const viewSlice = Object.getPrototypeOf(Uint8Array.prototype).slice;
const copy = (v, seen = new Map()) => {
  if (v === null || typeof v !== "object") return v;
  if (seen.has(v)) return seen.get(v);
  const keep = (o2) => {
    seen.set(v, o2);
    return o2;
  }, p = Object.getPrototypeOf(v);
  if (Array.isArray(v)) {
    const o2 = keep([]);
    for (let i = 0; i < v.length; i++) o2[i] = copy(v[i], seen);
    return o2;
  }
  if (v instanceof Date) return keep(new Date(v.getTime()));
  if (v instanceof ArrayBuffer) return keep(v.slice(0));
  if (ArrayBuffer.isView(v) && !(v instanceof DataView)) return keep(viewSlice.call(v));
  if (p === Map.prototype) {
    const o2 = keep(new Map());
    for (const [k, e] of v) o2.set(copy(k, seen), copy(e, seen));
    return o2;
  }
  if (p === Set.prototype) {
    const o2 = keep(new Set());
    for (const e of v) o2.add(copy(e, seen));
    return o2;
  }
  if (p !== null && Object.getPrototypeOf(p) !== null) return v;
  const o = keep(Object.create(p));
  for (const k of Object.keys(v)) Object.defineProperty(o, k, { value: copy(v[k], seen), writable: true, enumerable: true, configurable: true });
  return o;
};

// A model from outside: check every part and copy only what is known. Throws when anything is off
const LISTS = ["to", "app", "token"], between = (v, a, b) => typeof v === "number" && v >= a && v <= b;

function checkModel(m) {
  const bad = (w) => {
    throw new Error("This model cannot be imported: " + w);
  }, name = (t) => typeof t === "string" && t.length > 0 && t.length <= 40, row = (r, n) => Array.isArray(r) && r.length === n && r.every((v) => between(v, -1e3, 1e3)), layer = (l, h, w) => l && Array.isArray(l.W) && l.W.length === h && l.W.every((r) => row(r, w)) && row(l.b, h);
  if (!m || typeof m !== "object") bad("not an object");
  if (typeof m.id !== "string" || !m.id || m.id.length > 80) bad("id");
  if (!Number.isSafeInteger(m.version) || m.version < 1) bad("version");
  if (!Array.isArray(m.slots) || m.slots.length > RULES.types || !m.slots.every(name) || new Set(m.slots).size !== m.slots.length) bad("slots");
  if (!Array.isArray(m.layers) || m.layers.length !== 2 || !layer(m.layers[0], 16, 8 + RULES.types) || !layer(m.layers[1], 1, 16)) bad("layers");
  const ex = m.examples ?? [];
  if (!Array.isArray(ex) || ex.length > 5e3 || !ex.every((e) => e && Array.isArray(e.x) && e.x.length >= 8 && e.x.slice(0, 8).every((v) => between(v, 0, 1)) && (e.y === 0 || e.y === 1) && (e.t === null || name(e.t)))) bad("examples");
  const contacts = m.contacts == null ? null : Object.fromEntries(LISTS.map((k) => {
    const l = m.contacts[k] ?? [];
    if (!Array.isArray(l) || l.length > 5e3 || !l.every((v) => typeof v === "string" && v.length > 0 && v.length <= 200)) bad("contacts");
    return [k, [...l]];
  }));
  return { id: m.id, version: m.version, slots: [...m.slots], layers: structuredClone(m.layers).map(({ W, b }) => ({ W, b })), examples: ex.slice(-RULES.keep).map((e) => ({ x: e.x.slice(0, 8), y: e.y, t: e.t })), contacts };
}

// Which kind of action it is: one input per type, in the order this owner first approved them
const kind = (state, type) => {
  const i = state.slots.indexOf(type);
  return Array.from({ length: RULES.types }, (_, j) => +(i === j));
};

// The smallest "no limit" value in common use: some tokens store allowances in 96 bits, Permit2 in 160
const MAX96 = (1n << 96n) - 1n;

// Turn a raw action into 14 inputs: 8 about the action, 6 for its type. "New" comes from what this owner approved before.

function inspect(state, action, when, timeZone) {
  if (!action || typeof action !== "object") throw new Error("The action must be an object");
  const huge = (v) => {
    if (v === Infinity || typeof v === "string" && /^(max|unlimited|infinite|infinity)$/i.test(v.trim())) return true;
    try {
      return v != null && v !== "" && BigInt(v) >= MAX96;
    } catch {
      return false;
    }
  }, unlimited = action.unlimited === true || huge(action.amount);
  for (const k of ["amountUsd", "feeUsd", "slippagePct", "tokenAgeDays"]) if (action[k] != null && !(typeof action[k] === "number" && Number.isFinite(action[k]) && action[k] >= 0)) throw new Error(k + " must be a number of 0 or more");
  if (!unlimited && action.amountUsd == null) throw new Error("amountUsd is missing");
  const isNew = (kind2, v) => v != null && !own(state.known[kind2], key(v)), hour = +new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone }).format(when);
  let age = action.tokenAgeDays;
  if (age == null && action.token != null && isNew("token", action.token)) age = 0;
  return { unlimited, x: read({ amountUsd: action.amountUsd, unlimited, newAddress: isNew("to", action.to), newApp: isNew("app", action.app), tokenAgeDays: age, feeUsd: action.feeUsd, slippagePct: action.slippagePct, hour }).concat(kind(state, action.type)) };
}

// Where models are kept: one file per owner. Pass your own { get, set, delete } to use a database.

function files(dir = "./wiyren-data") {
  const root = path.resolve(dir), file = (user) => path.join(root, createHash("sha256").update(user).digest("hex").slice(0, 32) + ".json");
  return {
    get: (user) => {
      try {
        return fs.readFileSync(file(user), "utf8");
      } catch (e) {
        if (e.code === "ENOENT") return null;
        throw e;
      }
    },
    set: (user, text) => {
      fs.mkdirSync(root, { recursive: true, mode: 448 });
      const f = file(user), t = f + "." + process.pid + ".tmp";
      fs.writeFileSync(t, text, { mode: 384 });
      fs.renameSync(t, f);
    },
    delete: (user) => fs.rmSync(file(user), { force: true })
  };
}

function createWiyren({ dir, storage = files(dir), now = () => new Date(), random = Math.random, onError = () => {
} } = {}) {
  const cache = new Map(), queues = new Map(), training = new Map();
  const id = (user) => {
    if (typeof user !== "string" || !user) throw new Error("user must be a non-empty string");
    return user;
  };

  // One change at a time per owner. The queue is never held while waiting for the owner.
  const queue = (user, fn) => {
    const p = (queues.get(user) || Promise.resolve()).then(fn), q = p.catch(() => {
    });
    queues.set(user, q);
    q.then(() => {
      if (queues.get(user) === q) queues.delete(user);
    });
    return p;
  };
  const load = async (user) => {
    if (cache.has(user)) return cache.get(user);
    const t = await storage.get(user);
    let s;
    if (t != null) {
      s = JSON.parse(t);
      if (s.v !== 2 || !Array.isArray(s.slots) || !Array.isArray(s.examples) || !s.known || !s.types) throw new Error("This model file cannot be read");
    } else s = blank();
    s.shared ??= [];
    s.imported ??= null;
    cache.set(user, s);
    return s;
  };
  const store = async (user, s) => {
    await storage.set(user, JSON.stringify(s));
    cache.set(user, s);
  };

  // Change a copy, save it, then use it. A failed save leaves the old state in place.
  const change = (user, fn) => queue(user, async () => {
    const s = structuredClone(await load(user)), r = fn(s);
    await store(user, s);
    return r;
  });

  // Ask when one of the most similar past actions of the same type was declined. The newest answers count first
  const nearNo = (s, g) => [...s.shared, ...s.examples].filter((e) => e.t === g.type).reverse().map((e) => [e.x.reduce((d, v, i) => d + Math.abs(v - g.x[i]), 0), e.y]).sort((a, b) => a[0] - b[0]).slice(0, RULES.similar).some((e) => !e[1]);

  // Imported answers, without approvals that this agent already has itself. An approval that comes back with a model counts once
  const mark = (e) => e.t + "|" + e.x.slice(0, 8);
  const brought = (s) => {
    const mine = new Map();
    for (const e of s.examples) if (e.y) mine.set(mark(e), (mine.get(mark(e)) || 0) + 1);
    return s.shared.filter((e) => {
      const k = mark(e), n = e.y && mine.get(k);
      if (n) mine.set(k, n - 1);
      return !n;
    });
  };

  // Approved actions of this type that were at least as large and as unfamiliar: address, app and token age. Automatic actions do not count.
  // Stored amounts are rounded by up to 0.035%, so the same amount again is not treated as higher
  const sameRisk = (all, g) => all.filter((e) => e.y && e.t === g.type && !e.x[4] && g.usd <= 5 * 1e3 ** e.x[0] * 1.0004 && [1, 2, 3].every((i) => g.x[i] <= e.x[i] + 5e-4)).length;

  // True when enough approved actions were as risky or riskier in every input, and almost no declined action was as safe or safer
  const SLACK = [5e-4, 0, 0, 5e-4, 0, 0.05, 0.12, 0], covers = (a, b) => b.x.slice(0, 8).every((v, i) => v <= a.x[i] + SLACK[i]);

  // Never for a new address, a new app or a token younger than about 18 days: first payments to people the owner knows would open it for strangers
  const clear = (all, g) => {
    if (g.x[1] || g.x[2] || g.x[3] >= 0.5) return false;
    let yes = 0, no = 0;
    for (const e of all) if (e.t === g.type) e.y ? yes += covers(e, g) : no += covers(g, e);
    return yes >= RULES.clearApprovals && no * RULES.clearPerDecline <= yes;
  };
  function judge(s, action, limits, when, timeZone) {
    const { x, unlimited } = inspect(s, action, when, timeZone), usd = action.amountUsd || 0, type = typeof action.type === "string" && action.type ? action.type : null, T = type && own(s.types, type) ? s.types[type] : null, taught = brought(s), all = [...taught, ...s.examples];
    const guess = (b) => b ? pGo(b, x) : null, p = guess(s.current), day = when.toISOString().slice(0, 10), spent = s.spent.day === day ? s.spent.usd : 0;
    const g = { x, type, p, sure: p !== null && p >= RULES.confidence, by: s.current?.id ?? null, usd, q: guess(s.challenger), cid: s.challenger?.id ?? null, o: guess(s.previous), pid: s.previous?.id ?? null, day };
    const safe = clear(all, g);
    g.reason = s.paused ? "paused" : unlimited ? "unlimited" : usd >= limits.maxUsd ? "over-limit" : usd > RULES.seesUsd || (action.feeUsd || 0) > RULES.seesFeeUsd || (action.slippagePct || 0) > RULES.seesSlippagePct ? "out-of-range" : !T || T.yes < 1 || T.yes + taught.filter((e) => e.y && e.t === type).length < RULES.typeApprovals || !s.slots.includes(type) ? "new-type" : s.answers < RULES.answersHere || s.answers + taught.length < RULES.firstAnswers || !s.current ? "learning" : sameRisk(all, g) < RULES.sameRiskApprovals ? "above-approved" : !g.sure && !(p >= 0.5 && safe) ? "unsure" : T.hold > 0 ? "rechecking" : nearNo(s, g) && !safe ? "declined-similar" : spent + usd > limits.maxAutoUsdPerDay ? "daily-limit" : random() < RULES.spotCheck ? "spot-check" : null;
    return g;
  }
  const right = (p, go) => p > 0.5 === go;
  function learnFrom(s, g, go) {
    s.answers++;

    // A type gets its own input with its first approval. Earlier answers of that type are updated too
    let x = g.x;
    if (go && g.type && !s.slots.includes(g.type) && s.slots.length < RULES.types) {
      s.slots.push(g.type);
      const k = kind(s, g.type), put = (v) => [...v.slice(0, 8), ...k];
      x = put(x);
      for (const e of [...s.shared, ...s.examples]) if (e.t === g.type) e.x = put(e.x);
    }
    s.examples.push({ x, y: go ? 1 : 0, t: g.type });
    if (s.examples.length > RULES.keep) s.examples.shift();

    // Trust per type: a mistake that would have run turns automatic mode off for that type until 5 correct answers in a row
    if (g.type) {
      if (!own(s.types, g.type)) s.types[g.type] = { yes: 0, no: 0, hold: 0 };
      const T = s.types[g.type];
      go ? T.yes++ : T.no++;
      if (!go && g.by === s.current?.id && (g.reason === "spot-check" || g.reason === "daily-limit")) T.hold = 5;
      else if (T.hold > 0 && g.p !== null) T.hold = right(g.p, go) ? T.hold - 1 : 5;
    }

    // Both versions guessed before the owner answered
    if (s.current && g.by === s.current.id) {
      s.recent.push([+right(g.p, go), g.pid !== null && g.pid === s.previous?.id ? +right(g.o, go) : null]);
      if (s.recent.length > RULES.trial) s.recent.shift();
    }
    const c = s.challenger;
    if (c && g.cid === c.id) {
      c.n++;
      c.hits += right(g.q, go);
      if (g.p !== null && g.by === s.current?.id) c.old += right(g.p, go);

      // A first version may pass early, when every answer so far was correct
      if (c.n >= RULES.trial || !s.current && c.n >= RULES.earlyTrial && c.hits === c.n) {
        const win = s.current ? c.hits >= c.old + 1 : c.hits >= Math.min(8, c.n);
        s.log.push({ id: c.id, hits: c.hits, old: s.current ? c.old : null, result: win ? "promoted" : "rejected" });
        if (s.imported?.testing === c.id) s.imported = { ...s.imported, testing: null, result: win ? "passed" : "failed" };
        s.challenger = null;
        if (win) {
          s.previous = s.current;
          s.current = { id: c.id, layers: c.layers };
          s.recent = [];
        }
      }
    }

    // Go back when the last 10 answers are clearly worse
    if (s.current && s.recent.length >= RULES.trial) {
      const a = s.recent.reduce((t, r) => t + r[0], 0), both = s.recent.every((r) => r[1] !== null), b = both ? s.recent.reduce((t, r) => t + r[1], 0) : null, back = both && b >= a + 2;
      if (back || a <= 5) {
        s.log.push({ id: s.current.id, hits: a, old: b, result: back ? "rolled-back" : "stopped" });
        s.current = back ? s.previous : null;
        s.previous = null;
        s.challenger = null;
        s.recent = [];
      }
    }
    if (s.log.length > 100) s.log.splice(0, s.log.length - 100);
  }

  // Train after the answer is saved, so the agent never waits for it
  function train(user) {
    if (training.has(user)) return;
    const job = new Promise((r) => setImmediate(r)).then(() => queue(user, async () => {
      const s = await load(user);
      if (s.challenger || s.answers < RULES.firstAnswers || s.answers < s.trainedAt + 5) return;
      const n = s.seq + 1, r = rng(n * 7919 + s.answers), start = [{ W: [...Array(16)].map(() => [...Array(8 + RULES.types)].map(() => (r() - 0.5) * 1.2)), b: Array(16).fill(0) }, { W: [[...Array(16)].map(() => r() - 0.5)], b: [0] }];
      const all = [...s.shared, ...s.examples], layers = learn(start, all, n, Math.min(120, Math.ceil(9e3 / all.length))), next = structuredClone(s);
      next.seq = n;
      next.trainedAt = s.answers;
      next.challenger = { id: n, layers, n: 0, hits: 0, old: 0 };
      await store(user, next);
    })).catch(onError).finally(() => training.delete(user));
    training.set(user, job);
  }
  function wrap(fn, { user, ask, limits, describe = (a) => a, timeZone, onDecline, onAuto = () => {
  } } = {}) {
    if (typeof fn !== "function" || typeof ask !== "function") throw new Error("wrap needs a function to run and an ask function");
    const L = Object.freeze({ maxUsd: limits?.maxUsd, maxAutoUsdPerDay: limits?.maxAutoUsdPerDay });
    if (!(Number.isFinite(L.maxUsd) && L.maxUsd > 0)) throw new Error("limits.maxUsd is required, as a number above 0. Actions at or above it always ask");
    if (!(Number.isFinite(L.maxAutoUsdPerDay) && L.maxAutoUsdPerDay >= 0)) throw new Error("limits.maxAutoUsdPerDay is required, as a number of 0 or more. It caps the total that runs without asking per UTC day");
    new Intl.DateTimeFormat("en-GB", { timeZone });
    return async function(...given) {
      // What the owner sees and what runs both come from this copy
      const args = copy(given), who = id(typeof user === "function" ? await user(...copy(args)) : user);
      let action, g = null, auto = null;

      // Any error before the decision means: ask
      try {
        action = structuredClone(await describe(...copy(args)));
        auto = await change(who, (s) => {
          g = judge(s, action, L, now(), timeZone);
          if (g.reason) return null;
          const e = { id: randomUUID(), x: g.x, type: g.type, at: now().toISOString() };
          s.autos.push(e);
          if (s.autos.length > 50) s.autos.shift();
          s.stats.auto++;
          s.spent = s.spent.day === g.day ? { day: g.day, usd: s.spent.usd + g.usd } : { day: g.day, usd: g.usd };
          return e.id;
        });
      } catch (e) {
        onError(e);
        auto = null;
        if (g && !g.reason) g.reason = "error";
      }
      if (auto) {
        try {
          onAuto(structuredClone(action), { id: auto, user: who });
        } catch (e) {
          onError(e);
        }
        return fn.apply(this, args);
      }
      const go = await ask(copy(action ?? args[0]), { user: who, reason: g?.reason ?? "error" });
      if (typeof go !== "boolean") throw new TypeError("ask must return true or false. The action did not run");
      if (g) {
        try {
          await change(who, (s) => {
            learnFrom(s, g, go);
            s.stats.asked++;
            if (!go) s.stats.declined++;
          });
          train(who);
          await new Promise((r) => setImmediate(r));
        } catch (e) {
          onError(e);
        }
      }
      if (!go) {
        if (onDecline) return onDecline(copy(action ?? args[0]));
        throw new Declined(copy(action ?? args[0]));
      }
      const out = await fn.apply(this, args);

      // An address, app or token is known only after the owner approved it and it worked
      if (g) try {
        await change(who, (s) => {
          for (const k of ["to", "app", "token"]) if (action[k] != null) s.known[k][key(action[k])] = 1;
        });
      } catch (e) {
        onError(e);
      }
      return out;
    };
  }
  return {
    wrap,

    // The owner's off switch. While paused, every action asks.
    pause: (user) => change(id(user), (s) => {
      s.paused = true;
    }),
    resume: (user) => change(id(user), (s) => {
      s.paused = false;
    }),

    // The owner says an automatic action should have asked
    wrong: (user, autoId) => change(id(user), (s) => {
      const i = s.autos.findIndex((a2) => a2.id === autoId);
      if (i < 0) return false;
      const [a] = s.autos.splice(i, 1);
      s.answers++;
      s.examples.push({ x: a.x, y: 0, t: a.type });
      if (s.examples.length > RULES.keep) s.examples.shift();
      if (a.type && own(s.types, a.type)) s.types[a.type].hold = 5;
      return true;
    }),
    status: (user) => queue(id(user), async () => {
      const s = await load(user);
      return { version: s.current?.id ?? null, paused: s.paused, answers: s.answers, testing: s.challenger?.id ?? null, trial: s.challenger && { answers: s.challenger.n, correct: s.challenger.hits, of: RULES.trial }, imported: s.imported && { version: s.imported.version, result: s.imported.result ?? (s.challenger && s.challenger.id === s.imported.testing ? "testing" : "stopped") }, ...s.stats, log: structuredClone(s.log) };
    }),

    // Bring in a model this owner trained elsewhere. It starts as a version under test: its answers count toward the first 20 and the approvals
    // per type, but at least 6 answers and 1 approval per type must come from this agent. The trial and the limits of this agent still apply. Contacts are used only when they are given.
    importModel: (user, model) => {
      const m = checkModel(model);
      return change(id(user), (s) => {
        const was = s.imported;
        if (was && was.id !== m.id) throw new Error("This user already has another model here. Call forget first");
        if (was && m.version < was.version) throw new Error(`Version ${m.version} is older than version ${was.version}, which is already here`);
        for (const t of m.slots) if (!s.slots.includes(t) && s.slots.length < RULES.types) {
          s.slots.push(t);
          const k = kind(s, t);
          for (const e of [...s.shared, ...s.examples]) if (e.t === t) e.x = [...e.x.slice(0, 8), ...k];
        }
        s.shared = m.examples.map((e) => ({ ...e, x: [...e.x, ...kind(s, e.t)] }));
        if (m.contacts) for (const k of LISTS) for (const v of m.contacts[k]) s.known[k][key(v)] = 1;
        if (was && was.version === m.version) return false;

        // The type inputs may be in another order here
        const from = s.slots.map((t) => m.slots.indexOf(t)), [a, b] = m.layers;
        a.W = a.W.map((r) => [...r.slice(0, 8), ...Array.from({ length: RULES.types }, (_, j) => from[j] >= 0 ? r[8 + from[j]] : 0)]);
        const n = ++s.seq;
        s.challenger = { id: n, layers: [a, b], n: 0, hits: 0, old: 0 };
        s.imported = { id: m.id, version: m.version, testing: n, result: null };
        return true;
      });
    },

    // This agent's own answers and approved contacts, for the owner's model. Answers that came from elsewhere are left out
    exportAnswers: (user) => queue(id(user), async () => {
      const s = await load(user);
      return { count: s.answers, examples: s.examples.map((e) => ({ x: e.x.slice(0, 8), y: e.y, t: e.t })), contacts: Object.fromEntries(LISTS.map((k) => [k, Object.keys(s.known[k])])) };
    }),
    exportModel: (user) => queue(id(user), async () => {
      const s = await load(user);
      return s.current ? { version: s.current.id, layers: structuredClone(s.current.layers) } : null;
    }),
    forget: (user) => queue(id(user), async () => {
      await storage.delete(user);
      cache.delete(user);
    }),

    // Wait for background training, for tests and clean shutdown
    idle: async () => {
      while (training.size || queues.size) await Promise.all([...training.values(), ...queues.values()]);
    }
  };
}
const bytecode = (model) => compile(quant(model.layers));
export {
  Declined,
  RULES,
  bytecode,
  createWiyren,
  files,
  inspect
};
