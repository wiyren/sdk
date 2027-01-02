// WIYREN model lock. Experimental and unaudited. Browser, or Node 20 and newer. Built-in WebCrypto only, no packages, no network.
// A locked file holds a model and a contact list, each under its own random key (AES-256-GCM).

// Every save makes new keys, so an agent that was removed cannot open later versions.
// The keys are wrapped once for each opener: the wallet, the recovery code and each allowed agent.

// The whole file is signed by the owner (ECDSA P-256), so a change or a swapped part is noticed.
const LOCK = Object.freeze({ agents: 5, guests: 20, answers: 100, bytes: 384 * 1024 });

class LockError extends Error {
  constructor(code, text) {
    super(text);
    this.name = "LockError";
    this.code = code;
  }
}
const fail = (code, text) => {
  throw new LockError(code, text);
};
const S = globalThis.crypto.subtle, random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)), bytes = (t) => new TextEncoder().encode(t);
const b64 = (b) => {
  let s = "";
  for (const v of new Uint8Array(b)) s += String.fromCharCode(v);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const unb64 = (t) => Uint8Array.from(atob(t.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

// Five decimals are enough for a model input and keep the file small
const short = (l) => l.map((e) => ({ ...e, x: e.x.map((v) => Math.round(v * 1e5) / 1e5) }));
const hex = (b) => [...b].map((v) => v.toString(16).padStart(2, "0")).join("");
const SIGN = { name: "ECDSA", namedCurve: "P-256" }, HASH = { name: "ECDSA", hash: "SHA-256" };

// The label ties each sealed part to its file, version and place, so parts cannot be moved around
const aes = (k) => S.importKey("raw", k, "AES-GCM", false, ["encrypt", "decrypt"]);

async function seal(key, value, label2) {
  const iv = random(12);
  return b64(iv) + "." + b64(await S.encrypt({ name: "AES-GCM", iv, additionalData: bytes(label2) }, await aes(key), bytes(JSON.stringify(value))));
}

async function unseal(key, text, label2) {
  const [iv, data] = text.split(".").map(unb64);
  return JSON.parse(new TextDecoder().decode(await S.decrypt({ name: "AES-GCM", iv, additionalData: bytes(label2) }, await aes(key), data)));
}
const derive = async (secret, id, use) => new Uint8Array(await S.deriveBits({ name: "HKDF", hash: "SHA-256", salt: bytes(id), info: bytes("wiyren/1/" + use) }, await S.importKey("raw", secret, "HKDF", false, ["deriveBits"]), 256));

// ---- Wallet ----
const walletMessage = (site) => `WIYREN: open my model

Site: ${site}
Sign this only on the site above. This is not a transaction and has no fee.`;

// The last byte of a 65-byte signature is written differently by different wallets, so only the first 64 are used
const walletSecret = (sig) => {
  const h = String(sig).replace(/^0x/i, "").toLowerCase();
  if (!/^([0-9a-f]{2}){64,}$/.test(h)) fail("BAD_SIGNATURE", "The wallet did not return a usable signature.");
  const b = Uint8Array.from(h.match(/../g), (v) => parseInt(v, 16));
  return b.length === 65 ? b.slice(0, 64) : b;
};

// Some wallets sign differently each time. They cannot open a model, so the recovery code is used instead

async function steadySignature(sign) {
  const a = await sign(), b = await sign();
  return b64(walletSecret(a)) === b64(walletSecret(b)) ? a : null;
}

// ---- Recovery code: 128 random bits and a check, in letters that are hard to confuse ----
const ABC = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const check = async (raw) => new Uint8Array(await S.digest("SHA-256", raw))[0];

async function newCode() {
  const raw = random(16), all = [...raw, await check(raw)];
  let n = 0n;
  for (const v of all) n = n << 8n | BigInt(v);
  n <<= 4n;
  let t = "";
  for (let i = 0; i < 28; i++) {
    t = ABC[Number(n & 31n)] + t;
    n >>= 5n;
  }
  return t.match(/.{4}/g).join("-");
}

async function codeSecret(text) {
  const t = String(text).toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  if (t.length !== 28 || [...t].some((c) => !ABC.includes(c))) fail("WRONG_CODE", "This is not a complete recovery code.");
  let n = 0n;
  for (const c of t) n = n << 5n | BigInt(ABC.indexOf(c));
  if (n & 15n) fail("WRONG_CODE", "This recovery code has a typing mistake.");
  n >>= 4n;
  const all = new Uint8Array(17);
  for (let i = 16; i >= 0; i--) {
    all[i] = Number(n & 255n);
    n >>= 8n;
  }
  if (n) fail("WRONG_CODE", "This recovery code has a typing mistake.");
  const raw = all.slice(0, 16);
  if (await check(raw) !== all[16]) fail("WRONG_CODE", "This recovery code has a typing mistake.");
  return raw;
}

// ---- Agent key: shown once. The secret half is never stored in clear text ----
const agentKeys = async (key, id) => ({ open: await derive(key, id, "agent"), answers: await derive(key, id, "answers") });

// A third key only tells a server which agent is asking. The server and the file hold its hash, and it opens nothing
const accessKey = (secret) => derive(secret, "wiyren", "access"), hash = async (b) => b64(await S.digest("SHA-256", b));

async function agentAccess(agentKey) {
  const { agent, secret } = readAgentKey(agentKey);
  return agent + "." + b64(await accessKey(secret));
}
const readAgentKey = (t) => {
  const m = /^wiyren_agent_([0-9a-f]{16})_([\w-]{43})$/.exec(String(t).trim());
  if (!m) fail("WRONG_KEY", "This is not a WIYREN agent key.");
  return { agent: m[1], secret: unb64(m[2]) };
};

// ---- The file ----

async function readFile(text, least = 0) {
  let file, body;
  try {
    if (text.length > LOCK.bytes * 2) throw 0;
    file = JSON.parse(text);
    body = JSON.parse(file.body);
    if (file.wiyren !== 1 || typeof file.sig !== "string" || typeof body.id !== "string" || !Number.isSafeInteger(body.version) || !Array.isArray(body.openers)) throw 0;
  } catch {
    fail("UNREADABLE", "This is not a WIYREN model file.");
  }
  let ok = false;
  try {
    ok = await S.verify(HASH, await S.importKey("spki", unb64(body.owner), SIGN, false, ["verify"]), unb64(file.sig), bytes(file.body));
  } catch {
  }
  if (!ok) fail("CHANGED", "This file was changed after it was saved.");
  if (body.version < least) fail("OLD_VERSION", `This is version ${body.version}, but version ${least} was already seen.`);
  return body;
}
const label = (b, part2) => [b.id, b.version, part2].join("|");

async function unwrap(body, opener, key) {
  let w;
  try {
    w = await unseal(key, opener.wrap, label(body, "opener " + opener.id));
  } catch {
    fail("WRONG_KEY", "This key does not open this file.");
  }

  // The owner's public key is also inside the wrap. A file signed by someone else stops here
  if (w.owner !== body.owner) fail("CHANGED", "This file was not saved by its owner.");
  return w;
}
const part = async (body, name, key) => {
  try {
    return await unseal(unb64(key), body[name], label(body, name));
  } catch {
    fail("CHANGED", "This file was changed after it was saved.");
  }
};

function vault(s) {
  const agent = (id) => s.agents.find((a) => a.id === id) || fail("NOT_ALLOWED", "This agent is not on the list.");
  const makeKey = async (a) => {
    const secret = random(32);
    a.id = hex(random(8));
    a.seen = 0;
    const k = await agentKeys(secret, s.id);
    a.open = b64(k.open);
    a.answers = b64(k.answers);
    a.pass = await hash(await accessKey(secret));
    return `wiyren_agent_${a.id}_${b64(secret)}`;
  };
  return {
    // Changes below take effect with the next save
    data: s.data,
    get id() {
      return s.id;
    },
    get version() {
      return s.version;
    },
    get hasWallet() {
      return !!s.wallet;
    },
    agents: () => s.agents.map(({ id, name, contacts, guest }) => ({ id, name, contacts, guest: guest === true })),

    // A guest came through a developer project. It has its own limit, and its answers stay with it
    async addAgent({ name, contacts = false, guest = false, limit = LOCK.agents }) {
      name = String(name || "").trim();
      if (!name) fail("NO_NAME", "Enter an agent name.");
      if (!guest && s.agents.filter((a2) => !a2.guest).length >= limit) fail("TOO_MANY", `This wallet can use its model in up to ${limit} agents. Remove one to add another.`);
      if (guest && s.agents.filter((a2) => a2.guest).length >= LOCK.guests) fail("TOO_MANY", `A model can be shared with up to ${LOCK.guests} developer projects. Remove one to add another.`);
      if (s.agents.some((a2) => a2.name.toLowerCase() === name.toLowerCase())) fail("SAME_NAME", "An agent with this name already exists. Choose another name.");
      const a = { name, contacts: contacts === true, ...guest ? { guest: true } : {} }, key = await makeKey(a);
      s.agents.push(a);
      return key;
    },

    // What a removed agent taught stays in one shared list, unless the owner drops it
    removeAgent(id, { keepAnswers = true } = {}) {
      s.agents.splice(s.agents.indexOf(agent(id)), 1);
      const l = s.data.model.lists, old = l?.[id];
      if (old) {
        delete l[id];
        if (keepAnswers) l.earlier = [...l.earlier || [], ...old].slice(-LOCK.answers);
      }
    },
    setContacts(id, on) {
      agent(id).contacts = on === true;
    },

    // The answers already received keep their place under the new id
    async replaceKey(id) {
      const a = agent(id), old = a.id, key = await makeKey(a);
      if (s.data.model.lists?.[old]) {
        s.data.model.lists[a.id] = s.data.model.lists[old];
        delete s.data.model.lists[old];
      }
      return key;
    },
    async replaceCode() {
      const code = await newCode();
      s.recovery = b64(await derive(await codeSecret(code), s.id, "recovery"));
      return code;
    },
    async setWallet(signature) {
      s.wallet = signature ? b64(await derive(walletSecret(signature), s.id, "wallet")) : null;
    },

    // Each agent has its own list. A list replaces only the older list of the same agent
    async receive(text) {
      let f;
      try {
        f = JSON.parse(text);
        if (f.wiyren !== 1 || f.id !== s.id || !Number.isSafeInteger(f.count)) throw 0;
      } catch {
        fail("UNREADABLE", "These answers do not belong to this model.");
      }
      const a = agent(f.agent);
      if (a.guest) return false;
      let v;
      try {
        v = await unseal(unb64(a.answers), f.data, [f.id, f.agent, f.count].join("|"));
      } catch {
        fail("CHANGED", "These answers were changed, or came from another key.");
      }
      if (f.count <= a.seen) return false;
      a.seen = f.count;
      (s.data.model.lists ??= {})[a.id] = short(v.examples.slice(-LOCK.answers));
      for (const k of ["to", "app", "token"]) for (const n of v.contacts?.[k] || []) if (!(s.data.contacts[k] ??= []).includes(n)) s.data.contacts[k].push(n);
      return true;
    },
    dropAnswers(id) {
      delete s.data.model.lists?.[id];
    },
    async save() {
      const model = random(32), contacts = random(32), owner = unb64(s.key), b = { id: s.id, version: s.version + 1, owner: s.pub };
      const opener = async (id, kind, key, w, pass, guest) => ({ id, kind, pass, guest, wrap: await seal(unb64(key), { ...w, owner: s.pub }, label(b, "opener " + id)) }), all = { model: b64(model), contacts: b64(contacts), key: s.key };
      const body = JSON.stringify({
        ...b,
        openers: [...s.wallet ? [await opener("wallet", "wallet", s.wallet, all)] : [], await opener("recovery", "recovery", s.recovery, all), ...await Promise.all(s.agents.map((a) => opener(a.id, "agent", a.open, { model: all.model, ...a.contacts ? { contacts: all.contacts } : {} }, a.pass, a.guest)))],
        model: await seal(model, s.data.model, label(b, "model")),
        contacts: await seal(contacts, s.data.contacts, label(b, "contacts")),
        private: await seal(owner, { sign: s.sign, wallet: s.wallet, recovery: s.recovery, agents: s.agents }, label(b, "private"))
      });
      const text = JSON.stringify({ wiyren: 1, body, sig: b64(await S.sign(HASH, await S.importKey("pkcs8", unb64(s.sign), SIGN, false, ["sign"]), bytes(body))) });
      if (bytes(text).length > LOCK.bytes) fail("TOO_LARGE", "This model is too large to save.");
      s.version++;
      return text;
    }
  };
}

// Lock a model for the first time. The recovery code is returned once and is not kept

async function createVault({ model, contacts = {}, signature = null }) {
  const pair = await S.generateKey(SIGN, true, ["sign", "verify"]), s = { id: hex(random(16)), version: 0, key: b64(random(32)), pub: b64(await S.exportKey("spki", pair.publicKey)), sign: b64(await S.exportKey("pkcs8", pair.privateKey)), wallet: null, recovery: null, agents: [], data: { model: structuredClone(model), contacts: { to: [], app: [], token: [], ...structuredClone(contacts) } } }, v = vault(s);
  if (signature) await v.setWallet(signature);
  const recoveryCode = await v.replaceCode();
  return { vault: v, recoveryCode };
}

// Open as the owner, with the wallet signature or the recovery code. `least` is the newest version seen on this device

async function openVault(text, { signature, recoveryCode, least } = {}) {
  const b = await readFile(text, least), kind = recoveryCode != null ? "recovery" : "wallet", o = b.openers.find((o2) => o2.kind === kind);
  if (!o) fail("NOT_ALLOWED", "This file has no lock for this wallet. Use the recovery code.");
  const w = await unwrap(b, o, await derive(kind === "recovery" ? await codeSecret(recoveryCode) : walletSecret(signature), b.id, kind)), p = await part(b, "private", w.key);
  return vault({ id: b.id, version: b.version, key: w.key, pub: b.owner, ...p, data: { model: await part(b, "model", w.model), contacts: await part(b, "contacts", w.contacts) } });
}

// Open as an agent. contacts is null unless the owner allowed it

async function openAsAgent(text, agentKey, { least } = {}) {
  const { agent, secret } = readAgentKey(agentKey), b = await readFile(text, least), o = b.openers.find((o2) => o2.kind === "agent" && o2.id === agent);
  if (!o) fail("NOT_ALLOWED", "This agent is not allowed to open this version.");
  const w = await unwrap(b, o, (await agentKeys(secret, b.id)).open);
  return { id: b.id, version: b.version, agent, model: await part(b, "model", w.model), contacts: w.contacts ? await part(b, "contacts", w.contacts) : null };
}

// Lock an agent's own answers for the owner. count must grow with each new list

async function lockAnswers(id, agentKey, { count, examples, contacts }) {
  const { agent, secret } = readAgentKey(agentKey);
  return JSON.stringify({ wiyren: 1, id, agent, count, data: await seal((await agentKeys(secret, id)).answers, { examples: short(examples.slice(-LOCK.answers)), contacts }, [id, agent, count].join("|")) });
}

// All answers in one list for training, in a fixed order, without the agent's own
const combine = (model, without) => Object.keys(model.lists || {}).filter((k) => k !== without).sort().flatMap((k) => model.lists[k]);
export {
  LOCK,
  LockError,
  agentAccess,
  combine,
  createVault,
  lockAnswers,
  openAsAgent,
  openVault,
  readFile,
  steadySignature,
  walletMessage
};
