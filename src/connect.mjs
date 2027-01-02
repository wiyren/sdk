// WIYREN: a developer's agent asks a user for access to their model. Experimental and unaudited. Browser, or Node 20 and newer.
// The agent makes its own key pair and shows a short code. The user sees the project name and the same code, then allows or refuses.

// Allow gives the agent its own key, locked so that only this agent can open it. The server and the developer key cannot.
const S = globalThis.crypto.subtle, random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)), bytes = (t) => new TextEncoder().encode(t);
const b64 = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = (t) => Uint8Array.from(atob(t.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)), hex = (b) => [...b].map((v) => v.toString(16).padStart(2, "0")).join("");
const CURVE = { name: "ECDH", namedCurve: "P-256" }, ABC = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

async function call(storage, method, path, { token, body } = {}) {
  const res = await fetch(storage + path, { method, headers: { ...token && { authorization: "Bearer " + token } }, body: typeof body === "object" ? JSON.stringify(body) : body });
  const value = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(value.error || "This did not work. Please try again."), { code: value.code, status: res.status });
  return value;
}

// Both sides calculate the code themselves, so a swapped key or project shows a different one

async function requestCode({ id, publicKey, project }) {
  const h = new Uint8Array(await S.digest("SHA-256", bytes(["wiyren/ask", id, publicKey, project].join("|"))));
  let n = 0n;
  for (const v of h.slice(0, 5)) n = n << 8n | BigInt(v);
  let t = "";
  for (let i = 0; i < 8; i++) {
    t = ABC[Number(n & 31n)] + t;
    n >>= 5n;
  }
  return t.slice(0, 4) + "-" + t.slice(4);
}

async function lockKey(shared, salt, use) {
  return S.deriveKey({ name: "HKDF", hash: "SHA-256", salt: bytes(salt), info: bytes("wiyren/ask/key") }, await S.importKey("raw", shared, "HKDF", false, ["deriveKey"]), { name: "AES-GCM", length: 256 }, false, [use]);
}

async function sealFor({ id, publicKey }, text) {
  const once = await S.generateKey(CURVE, false, ["deriveBits"]), from = b64(await S.exportKey("spki", once.publicKey)), iv = random(12);
  const key = await lockKey(await S.deriveBits({ name: "ECDH", public: await S.importKey("spki", unb64(publicKey), CURVE, false, []) }, once.privateKey, 256), id, "encrypt");
  return [from, b64(iv), b64(await S.encrypt({ name: "AES-GCM", iv, additionalData: bytes(id + "|" + publicKey) }, key, bytes(text)))].join(".");
}

async function openSealed({ id, publicKey, privateKey }, text) {
  const [from, iv, data] = text.split(".").map(unb64);
  const key = await lockKey(await S.deriveBits({ name: "ECDH", public: await S.importKey("spki", from, CURVE, false, []) }, privateKey, 256), id, "decrypt");
  return new TextDecoder().decode(await S.decrypt({ name: "AES-GCM", iv, additionalData: bytes(id + "|" + publicKey) }, key, data));
}

// ---- Developer project. The key is made here and shown once. The server gets only its hash ----

async function newProjectKey(id = hex(random(8))) {
  const secret = random(32);
  return { id, key: `wiyren_project_${id}_${b64(secret)}`, pass: b64(await S.digest("SHA-256", secret)) };
}
const projectToken = (key) => {
  const m = /^wiyren_project_([0-9a-f]{16})_([\w-]{43})$/.exec(String(key).trim());
  if (!m) throw new Error("This is not a WIYREN developer key.");
  return { id: m[1], token: m[1] + "." + m[2] };
};

// ---- In the developer's agent ----
// Give the link and the code to the user, then wait. The result is { state: 'allowed', agentKey }, 'declined', 'expired', or 'stopped' after signal

async function askForModel({ storage, projectKey, site }) {
  const project = projectToken(projectKey), pair = await S.generateKey(CURVE, false, ["deriveBits"]), id = hex(random(16)), publicKey = b64(await S.exportKey("spki", pair.publicKey));
  const { expires } = await call(storage, "POST", "/ask", { token: project.token, body: { id, publicKey } });
  const result = async () => {
    const r = await call(storage, "GET", "/ask/result?id=" + id, { token: project.token });
    return r.state === "allowed" ? { state: "allowed", agentKey: await openSealed({ id, publicKey, privateKey: pair.privateKey }, r.sealed) } : { state: r.state };
  };
  return {
    link: `${site}#allow=${id}`,
    code: await requestCode({ id, publicKey, project: project.id }),
    expires,
    result,

    // A busy or unreachable storage does not end the wait. It tries again, more slowly each time, until the request is over
    async wait(every = 3e3, signal) {
      for (let pause = every; ; ) {
        if (signal?.aborted) return { state: "stopped" };
        try {
          const r = await result();
          if (r.state !== "open") return r;
          pause = every;
        } catch (e) {
          if (!(e.status === 429 || e.status >= 500 || e instanceof TypeError) || Date.now() > expires + 12e4) throw e;
          pause = Math.min(pause * 2, 3e4);
        }
        await new Promise((done) => {
          const t = setTimeout(end, pause * (0.8 + Math.random() * 0.4));
          function end() {
            clearTimeout(t);
            signal?.removeEventListener("abort", end);
            done();
          }
          signal?.addEventListener("abort", end);
        });
      }
    }
  };
}

// ---- In the user's browser ----

async function readRequest({ storage, token, id }) {
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("This link is not complete.");
  const r = await call(storage, "GET", "/ask?id=" + id, { token });
  return { id, publicKey: r.publicKey, project: r.project, name: r.name, expires: r.expires, code: await requestCode({ id, publicKey: r.publicKey, project: r.project }) };
}

// Saves a new version that this agent can open, then hands over its key. If the last step fails, the agent is taken out again
// saveModel replaces the normal save, for an app that asks the user something first

async function allow({ storage, token, request, vault, contacts = false, saveModel }) {
  const names = vault.agents().map((a) => a.name.toLowerCase());
  let name = request.name;
  for (let i = 2; names.includes(name.toLowerCase()); i++) name = request.name + " " + i;
  const key = await vault.addAgent({ name, contacts, guest: true }), agent = key.split("_")[2], save = saveModel || (async () => call(storage, "PUT", "/model", { token, body: await vault.save() }));
  try {
    await save();
  } catch (e) {
    vault.removeAgent(agent);
    throw e;
  }
  try {
    await call(storage, "POST", "/ask/answer", { token, body: { id: request.id, allow: true, agent, sealed: await sealFor(request, key) } });
  } catch (e) {
    vault.removeAgent(agent);
    await save();
    throw e;
  }
  return { agent, name };
}
const notNow = ({ storage, token, request }) => call(storage, "POST", "/ask/answer", { token, body: { id: request.id, allow: false } });
export {
  allow,
  askForModel,
  newProjectKey,
  notNow,
  readRequest,
  requestCode
};
