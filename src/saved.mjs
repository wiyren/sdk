// WIYREN: use a saved model in an agent. Experimental and unaudited. Node 20 and newer. This part contacts storage.wiyren.com.
// The storage holds locked files only. The agent key opens the file here, on this machine.
import { openAsAgent, agentAccess } from "./lock.mjs";
import { askForModel as ask } from "./connect.mjs";
const STORAGE = "https://storage.wiyren.com", SITE = "https://wiyren.com/app";

// Call it once at the start, and again when a newer version should be used. It never throws because of the connection:
// 'updated' a version was imported and is under test, 'current' nothing newer, 'removed' the owner removed this agent,

// 'unreachable' the storage did not answer. In every case the agent goes on with what it already has

async function useSavedModel(wiyren, { user, key, storage = STORAGE } = {}) {
  const token = await agentAccess(key), have = (await wiyren.status(user)).imported?.version ?? null;
  let res, saved;
  try {
    res = await fetch(storage + "/agent/model", { headers: { authorization: "Bearer " + token }, signal: AbortSignal.timeout(15e3) });
    saved = await res.json();
  } catch {
    return { state: "unreachable", version: have };
  }
  if (res.status === 429 || res.status >= 500) return { state: "unreachable", version: have };
  if (res.status === 403 || res.status === 404 && saved.code === "NO_MODEL") return { state: "removed", version: have };
  if (!res.ok) throw new Error(saved.error || "The saved model could not be read.");
  if (!saved.file) return { state: "current", version: have };
  const { id, version, model, contacts } = await openAsAgent(saved.file, key);
  const isNew = await wiyren.importModel(user, { id, version, slots: model.slots, layers: model.layers, examples: model.lists.me, contacts });
  return { state: isNew ? "updated" : "current", version };
}

// For an agent that other people use. Show the link and the code to the user, then wait for the answer
const askForModel = ({ projectKey, storage = STORAGE, site = SITE }) => ask({ projectKey, storage, site });
export {
  SITE,
  STORAGE,
  askForModel,
  useSavedModel
};
