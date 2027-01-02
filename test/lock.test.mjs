import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { createVault, openVault, openAsAgent, lockAnswers, combine, steadySignature, walletMessage, LOCK } from "../src/lock.mjs";
const wallet = (n) => "0x" + createHmac("sha512", "wallet " + n).update(walletMessage("example.test")).digest("hex") + "1b", is = (code) => (e) => e.code === code || assert.fail(e.code + " " + e.message);
const model = () => ({ slots: ["buy"], layers: [1], lists: { me: [{ x: [0.5], y: 1, t: "buy" }] } }), contacts = () => ({ to: ["maya-secret-name"], token: ["ETH"] });
const start = async () => {
  const { vault, recoveryCode } = await createVault({ model: model(), contacts: contacts(), signature: wallet(1) }), key = await vault.addAgent({ name: "Trading" }), full = await vault.addAgent({ name: "Paying", contacts: true });
  return { vault, recoveryCode, key, full, text: await vault.save() };
};
const edit = (text, fn) => {
  const f = JSON.parse(text), b = JSON.parse(f.body);
  fn(b, f);
  f.body = JSON.stringify(b);
  return JSON.stringify(f);
};

test("the wallet and the recovery code open the same model", async () => {
  const s = await start();
  for (const o of [{ signature: wallet(1) }, { recoveryCode: s.recoveryCode }, { recoveryCode: s.recoveryCode.toLowerCase().replaceAll("-", " ").replaceAll("0", "o").replaceAll("1", "l") }]) {
    const v = await openVault(s.text, o);
    assert.deepEqual(v.data.model, model());
    assert.deepEqual(v.data.contacts.to, ["maya-secret-name"]);
    assert.equal(v.version, 1);
    assert.equal(v.agents().length, 2);
  }
});

test("the last signature byte may differ between wallets", async () => {
  const s = await start();
  assert.equal((await openVault(s.text, { signature: wallet(1).slice(0, -2) + "00" })).version, 1);
});

test("a wrong wallet is refused", async () => {
  const s = await start();
  await assert.rejects(openVault(s.text, { signature: wallet(2) }), is("WRONG_KEY"));
  for (const signature of ["0x12", "", null, void 0]) await assert.rejects(openVault(s.text, { signature }), is("BAD_SIGNATURE"));
});

test("a wrong recovery code is refused", async () => {
  const s = await start(), other = await createVault({ model: model() });
  await assert.rejects(openVault(s.text, { recoveryCode: other.recoveryCode }), is("WRONG_KEY"));
  let typo = 0;
  for (let i = 0; i < s.recoveryCode.length; i++) {
    if (s.recoveryCode[i] === "-") continue;
    const c = s.recoveryCode[i] === "7" ? "8" : "7";
    await assert.rejects(openVault(s.text, { recoveryCode: s.recoveryCode.slice(0, i) + c + s.recoveryCode.slice(i + 1) }), (e) => ["WRONG_CODE", "WRONG_KEY"].includes(e.code) && ++typo > 0);
  }
  assert.equal(typo, 28);
  await assert.rejects(openVault(s.text, { recoveryCode: "" }), is("WRONG_CODE"));
});

test("any changed part of the file is refused", async () => {
  const s = await start(), flip = (t) => {
    const i = Math.floor(t.length / 2);
    return t.slice(0, i) + (t[i] === "A" ? "B" : "A") + t.slice(i + 1);
  }, all = [(b) => b.version = 9, (b) => b.id = "0".repeat(32), (b) => b.model = flip(b.model), (b) => b.contacts = flip(b.contacts), (b) => b.private = flip(b.private), (b) => b.owner = flip(b.owner), (b) => b.openers[0].wrap = flip(b.openers[0].wrap), (b) => b.openers.pop(), (b) => [b.model, b.contacts] = [b.contacts, b.model], (b, f) => f.sig = flip(f.sig)];
  for (const fn of all) {
    const t = edit(s.text, fn);
    await assert.rejects(openVault(t, { signature: wallet(1) }), is("CHANGED"));
    await assert.rejects(openAsAgent(t, s.key), is("CHANGED"));
  }
  for (const t of ["", "{}", "null", "[]", '{"wiyren":1,"body":"{}","sig":""}']) await assert.rejects(openVault(t, { signature: wallet(1) }), is("UNREADABLE"));
});

test("a file signed by someone else is refused, even when it reuses real parts", async () => {
  const s = await start(), thief = await createVault({ model: model() }), theirs = JSON.parse(await thief.vault.save()), k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]), b = JSON.parse(JSON.parse(s.text).body);
  b.owner = Buffer.from(await crypto.subtle.exportKey("spki", k.publicKey)).toString("base64url");
  const body = JSON.stringify(b), sig = Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, k.privateKey, Buffer.from(body))).toString("base64url"), t = JSON.stringify({ wiyren: 1, body, sig });
  await assert.rejects(openVault(t, { signature: wallet(1) }), is("CHANGED"));
  await assert.rejects(openAsAgent(t, s.key), is("CHANGED"));
  await assert.rejects(openAsAgent(JSON.stringify(theirs), s.key), is("NOT_ALLOWED"));
});

test("an old version is refused once a newer one was seen", async () => {
  const s = await start(), two = await s.vault.save();
  assert.equal((await openAsAgent(two, s.key, { least: 1 })).version, 2);
  await assert.rejects(openAsAgent(s.text, s.key, { least: 2 }), is("OLD_VERSION"));
  await assert.rejects(openVault(s.text, { signature: wallet(1), least: 2 }), is("OLD_VERSION"));
});

test("contacts have a second lock and are off by default", async () => {
  const s = await start(), a = await openAsAgent(s.text, s.key), b = await openAsAgent(s.text, s.full);
  assert.equal(a.contacts, null);
  assert.deepEqual(a.model, model());
  assert.deepEqual(b.contacts.to, ["maya-secret-name"]);
  const id = s.vault.agents()[1].id;
  s.vault.setContacts(id, false);
  assert.equal((await openAsAgent(await s.vault.save(), s.full)).contacts, null);
});

test("the file shows no names, and no agent can read the owner part", async () => {
  const s = await start();
  for (const w of ["maya", "ETH", "Trading", "Paying", "lists"]) assert.ok(!s.text.includes(w), w);
  const a = await openAsAgent(s.text, s.full);
  assert.deepEqual(Object.keys(a).sort(), ["agent", "contacts", "id", "model", "version"]);
});

test("a removed or replaced agent key cannot open later versions, others can", async () => {
  const s = await start(), [a, b] = s.vault.agents();
  s.vault.removeAgent(a.id);
  const two = await s.vault.save();
  await assert.rejects(openAsAgent(two, s.key), is("NOT_ALLOWED"));
  assert.equal((await openAsAgent(two, s.full)).version, 2);
  assert.equal((await openAsAgent(s.text, s.key)).version, 1, "the old copy stays readable");
  const fresh = await s.vault.replaceKey(b.id), three = await s.vault.save();
  await assert.rejects(openAsAgent(three, s.full), is("NOT_ALLOWED"));
  assert.equal((await openAsAgent(three, fresh)).contacts.to.length, 1);
});

test("a replaced recovery code stops working, the wallet continues", async () => {
  const s = await start(), code = await s.vault.replaceCode(), two = await s.vault.save();
  await assert.rejects(openVault(two, { recoveryCode: s.recoveryCode }), is("WRONG_KEY"));
  assert.equal((await openVault(two, { recoveryCode: code })).version, 2);
  assert.equal((await openVault(two, { signature: wallet(1) })).version, 2);
});

test("at most 5 agents, no empty or equal names", async () => {
  const { vault } = await createVault({ model: model() });
  for (let i = 0; i < 5; i++) await vault.addAgent({ name: "A" + i });
  await assert.rejects(vault.addAgent({ name: "B" }), is("TOO_MANY"));
  assert.equal(vault.agents().length, 5);
  vault.removeAgent(vault.agents()[0].id);
  await assert.rejects(vault.addAgent({ name: " a1 " }), is("SAME_NAME"));
  await assert.rejects(vault.addAgent({ name: " " }), is("NO_NAME"));
});

test("two agents never overwrite each other, in any order", async () => {
  const s = await start(), { id } = s.vault, ex = (n) => ({ x: [n], y: 1, t: "buy" }), A = (c) => lockAnswers(id, s.key, { count: c, examples: Array(c).fill(ex(0.1)), contacts: { to: ["ann"] } }), B = (c) => lockAnswers(id, s.full, { count: c, examples: Array(c).fill(ex(0.2)), contacts: { to: ["bob"] } }), lists = [await A(3), await B(4), await A(6)];
  const run = async (order) => {
    const v2 = await openVault(s.text, { signature: wallet(1) });
    for (const i of order) await v2.receive(lists[i]);
    return combine(v2.data.model);
  }, want = await run([0, 1, 2]);
  assert.equal(want.length, 1 + 4 + 6);
  for (const o of [[2, 1, 0], [1, 2, 0], [2, 0, 1], [0, 2, 1, 1, 0]]) assert.deepEqual(await run(o), want);
  const v = await openVault(s.text, { signature: wallet(1) });
  await v.receive(lists[2]);
  await v.receive(lists[1]);
  assert.deepEqual(v.data.contacts.to.sort(), ["ann", "bob", "maya-secret-name"]);
  v.dropAnswers(v.agents()[1].id);
  assert.equal(combine(v.data.model).length, 7);
  assert.equal(combine(v.data.model, v.agents()[0].id).length, 1);
  const again = await openVault(await v.save(), { signature: wallet(1) });
  assert.equal(await again.receive(lists[0]), false, "an old list is ignored after reopening");
});

test("answers that were changed or sent by another agent are refused", async () => {
  const s = await start(), t = JSON.parse(await lockAnswers(s.vault.id, s.key, { count: 1, examples: [], contacts: {} })), [, b] = s.vault.agents();
  for (const c of [{ count: 5 }, { agent: b.id }, { data: t.data.slice(0, -3) + "AAA" }]) await assert.rejects(s.vault.receive(JSON.stringify({ ...t, ...c })), is("CHANGED"));
  await assert.rejects(s.vault.receive(JSON.stringify({ ...t, id: "x" })), is("UNREADABLE"));
  s.vault.removeAgent(t.agent);
  await assert.rejects(s.vault.receive(JSON.stringify(t)), is("NOT_ALLOWED"));
});

test("answers of removed agents do not pile up, and can be dropped", async () => {
  const { vault } = await createVault({ model: model() });
  for (let i = 0; i < 4; i++) {
    const key = await vault.addAgent({ name: "A" }), [{ id }] = vault.agents();
    await vault.receive(await lockAnswers(vault.id, key, { count: 80, examples: Array(80).fill({ x: [i], y: 1, t: "buy" }), contacts: {} }));
    vault.removeAgent(id, { keepAnswers: i < 3 });
  }
  assert.deepEqual(Object.keys(vault.data.model.lists).sort(), ["earlier", "me"]);
  assert.equal(vault.data.model.lists.earlier.length, 100);
  assert.equal(vault.data.model.lists.earlier.at(-1).x[0], 2);
});

test("a wallet that signs differently each time is noticed", async () => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" }), odd = async () => "0x" + sign("sha256", Buffer.from("m"), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("hex") + "1b";
  assert.equal(await steadySignature(odd), null);
  assert.equal(await steadySignature(async () => wallet(1)), wallet(1));
  const { vault, recoveryCode } = await createVault({ model: model() }), t = await vault.save();
  await assert.rejects(openVault(t, { signature: wallet(1) }), is("NOT_ALLOWED"));
  assert.equal((await openVault(t, { recoveryCode })).version, 1);
});

test("a full model fits, and one that is too large is refused", async () => {
  const ex = () => Array.from({ length: LOCK.answers }, () => ({ x: Array.from({ length: 8 }, () => +Math.random().toFixed(4)), y: 1, t: "transfer" })), lists = Object.fromEntries(["me", "earlier", "a", "b", "c", "d", "e"].map((k) => [k, ex()])), { vault } = await createVault({ model: { ...model(), lists }, contacts: contacts(), signature: wallet(1) });
  for (let i = 0; i < 5; i++) await vault.addAgent({ name: "A" + i });
  const size = (await vault.save()).length;
  console.log("largest normal file", size);
  assert.ok(size < LOCK.bytes);
  vault.data.contacts.to = Array.from({ length: 9e3 }, (_, i) => "0x" + String(i).padStart(40, "0"));
  await assert.rejects(vault.save(), is("TOO_LARGE"));
  assert.equal(vault.version, 1);
});
