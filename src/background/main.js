// SPDX-License-Identifier: GPL-2.0-only
import { compareVersions, getCatalog } from "./catalog.js";
import {
  clearEntries, getEntries, initDebug, isDebugEnabled, log, logError, logWarn, setDebugEnabled,
} from "./debug.js";
import { downloadPack, inflightFileIds } from "./downloads.js";
import { getEngine, invalidate, probeEngine } from "./engines.js";
import { directionsFor, languageName, normalizeLang, PIVOT } from "./languages.js";
import * as store from "./store.js";
import { checkNow, dismiss, findUpdates, getDismissed, lastCheck, startUpdateChecks } from "./updates.js";

// Waits a little after Thunderbird starts before converting old packs.

const DEFAULT_SETTINGS = {
  targetLang: normalizeLang(browser.i18n.getUILanguage()) || "en",
  offerBanner: true,
  autoTranslate: false,
  neverLangs: [],
  debug: false,
};

const startup = { registered: false, registerError: null, at: new Date().toISOString() };

self.addEventListener("error", (e) =>
  logError("background", "uncaught", { message: e.message, file: e.filename, line: e.lineno })
);
self.addEventListener("unhandledrejection", (e) => logError("background", "unhandled-rejection", { error: e.reason }));

async function getSettings() {
  const { settings } = await browser.storage.local.get("settings");
  return { ...DEFAULT_SETTINGS, ...settings };
}

// Changes are applied one at a time, each to the latest stored settings, so
// two changes made at once (settings page and an email) never undo each other.
let settingsQueue = Promise.resolve();

function setSettings(changes, { addNever = false } = {}) {
  const run = settingsQueue.then(async () => {
    const current = await getSettings();
    const next = { ...changes };
    // The message view only adds languages to the never-translate list.
    if (addNever && next.neverLangs) next.neverLangs = [...new Set([...(current.neverLangs || []), ...next.neverLangs])].slice(0, 200);
    const settings = { ...current, ...next };
    await browser.storage.local.set({ settings });
    if ("debug" in next) {
      setDebugEnabled(settings.debug);
      log("background", "debug-logging", { on: settings.debug }, "warn");
    }
    return settings;
  });
  settingsQueue = run.catch(() => {});
  return run;
}

// ---------- Language list (for the banner and the options page) ----------

async function listLanguages({ refresh = false } = {}) {
  const ui = browser.i18n.getUILanguage();
  const installed = new Map((await store.listPacks()).map((p) => [p.key, p]));
  let catalog = new Map();
  let catalogError = null;
  try {
    catalog = await getCatalog({ refresh });
  } catch (error) {
    catalogError = error.message;
  }

  const codes = new Set([PIVOT]);
  for (const p of [...catalog.values(), ...installed.values()]) {
    codes.add(p.from);
    codes.add(p.to);
  }

  const direction = (key) => {
    const avail = catalog.get(key);
    const have = installed.get(key);
    if (!avail && !have) return null;
    return {
      key,
      bytes: (have || avail).bytes,
      installed: !!have,
      version: have?.version || avail.version,
      updateAvailable: !!(have && avail && compareVersions(avail.version, have.version) > 0),
      availableVersion: avail?.version ?? null,
      // Space used on disk: packs are stored unpacked (bigger than the download).
      ...(have ? { diskBytes: have.files.reduce((n, f) => n + (f.decompressedSize || 0), 0) || have.bytes } : {}),
    };
  };

  const languages = [...codes]
    .map((code) => ({
      code,
      name: languageName(code, ui),
      toEnglish: code === PIVOT ? null : direction(`${code}-${PIVOT}`),
      fromEnglish: code === PIVOT ? null : direction(`${PIVOT}-${code}`),
    }))
    .sort((a, b) => a.name.localeCompare(b.name, ui));

  log("background", "languages.listed", {
    languages: languages.length, installedDirections: installed.size, catalogDirections: catalog.size, catalogError,
  });
  return { languages, catalogError, dismissedUpdates: await getDismissed(), lastUpdateCheck: await lastCheck() };
}

// ---------- Encryption check ----------

// Light check: Thunderbird says whether the email is encrypted without
// decrypting it again (re-decrypting takes ~0.4 s and freezes Thunderbird's
// window). "none" = not encrypted, "skipped" = encrypted: Thunderbird only shows
// an encrypted email's text after decrypting it, visible encrypted text
// ("-----BEGIN PGP MESSAGE-----") is blocked by the message view, and an
// encrypted email with no readable text is reported as not decrypted.
// Anything else, including errors or an unknown answer, blocks translation.
const ALLOWED_DECRYPTION = new Set(["none", "skipped", "success"]);

// Thunderbird answers "which email is shown" only once the email has finished
// loading. An email with an empty <iframe> (no address, or about:blank) never
// finishes on Thunderbird 160, so every question the translation depends on has
// a time limit; no answer blocks translating (never a hang).
export const DISPLAY_ANSWER_MS = 10000;
const NO_ANSWER = Symbol("no answer");

/** Thunderbird's answer, or NO_ANSWER after the time limit. The timer is always cleared. */
function answerWithin(scope, call, details) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => {
      logWarn(scope, "no-answer", { ...details, ms: DISPLAY_ANSWER_MS });
      resolve(NO_ANSWER);
    }, DISPLAY_ANSWER_MS);
  });
  // Called inside a promise, so an error thrown at once (e.g. a tab just closed)
  // is a rejection too and still clears the timer.
  return Promise.race([Promise.resolve().then(call), late]).finally(() => clearTimeout(timer));
}

const displayedMessage = (tabId) =>
  answerWithin("display", () => messenger.messageDisplay.getDisplayedMessage(tabId), { tabId }).then((m) => (m === NO_ANSWER ? null : m));

/** Returns {status, messageId}. status: "none" | "skipped" | "success" | "fail" | "unknown". */
async function decryptionStatus(tabId) {
  const t0 = performance.now();
  try {
    const msg = await displayedMessage(tabId);
    if (!msg) {
      logWarn("decrypt-check", "no-displayed-message", { tabId });
      return { status: "unknown", messageId: null };
    }
    const full = await answerWithin("decrypt-check", () => messenger.messages.getFull(msg.id, { decrypt: false }), { tabId });
    const status = full !== NO_ANSWER && typeof full?.decryptionStatus === "string" ? full.decryptionStatus : "unknown";
    log("decrypt-check", "status", { tabId, status, ms: Math.round(performance.now() - t0) });
    return { status, messageId: msg.id };
  } catch (error) {
    logWarn("decrypt-check", "failed", { tabId, error });
    return { status: "unknown", messageId: null };
  }
}

const displayedMessageId = (tabId) =>
  displayedMessage(tabId).then((m) => m?.id ?? null, () => null);

/** A translation refused by the decryption check: tells the message view why. */
class Blocked extends Error {
  constructor(reason) {
    super(`blocked: ${reason}`);
    this.reason = reason; // "encrypted" | "unverified"
  }
}

const blockedReason = (status) => (status === "fail" ? "encrypted" : ALLOWED_DECRYPTION.has(status) ? null : "unverified");

// ---------- Translation session over a port ----------

// Limits for one translation request (the message view enforces smaller ones).
const MAX_UNITS = 5000;
const MAX_UNIT_CHARS = 60000;
const MAX_TOTAL_CHARS = 600000;
// Pieces per engine call: starts tiny (the top of the email shows almost at once), then grows.
const FIRST_CHUNK_UNITS = 1;
const FIRST_CHUNK_CHARS = 600;
const MAX_CHUNK_UNITS = 32;
const CHUNK_CHARS = 4000;
// Extra workers start only when this much text is left (about a second of work).
const HELPER_MIN_CHARS = 3000;
const LANG = /^[a-z]{2,3}(-[A-Z][a-z]{3})?$/;
// A language code: a string in that form (a regex alone would accept ["de"]).
const isLang = (v) => typeof v === "string" && LANG.test(v);

async function packStatus(from, to) {
  const keys = directionsFor(from, to);
  const catalog = await getCatalog().catch(() => new Map());
  const missing = [];
  for (const key of keys) {
    if (await store.getPack(key)) continue;
    const pack = catalog.get(key);
    if (!pack) return { keys, unsupported: key };
    missing.push({ key, bytes: pack.bytes });
  }
  return { keys, missing };
}

let sessionCounter = 0;

function handlePort(port) {
  const sid = ++sessionCounter;
  let cancelled = false;
  // Settles when the message view goes away, so a translation waiting on the
  // check ends at once and lets its engine go.
  let onCancel;
  const whenCancelled = new Promise((resolve) => (onCancel = resolve));
  // Set by a successful "prepare"; "download" and "translate" require it.
  let approved = null; // {from, to, messageId, keys}
  // The engine starts while the message view gets the text ready ("warm-up").
  let warm = null; // {key, promise}
  const dropWarm = () => {
    warm?.promise.then((e) => e.release(), () => {});
    warm = null;
  };
  const tabId = port.sender?.tab?.id;
  log("session", "open", { sid, tabId });
  port.onDisconnect.addListener(() => {
    cancelled = true;
    onCancel();
    dropWarm();
    log("session", "closed", { sid });
  });
  const send = (msg) => {
    if (cancelled) return;
    try {
      port.postMessage(msg);
    } catch {
      cancelled = true; // the message view is gone
    }
  };

  // Only Thunderbird's message view (a tab with a content script) may connect.
  if (tabId == null || port.sender?.id !== browser.runtime.id) {
    logWarn("session", "rejected-sender", { sid });
    port.disconnect();
    return;
  }

  port.onMessage.addListener(async (msg) => {
    try {
      if (msg?.cmd === "prepare") {
        approved = null;
        dropWarm();
        if (!isLang(msg.from) || !isLang(msg.to)) throw new Error("Pick two different languages.");
        log("session", "prepare", { sid, from: msg.from, to: msg.to });
        // The decryption check (slow for encrypted mail) runs alongside everything else.
        const messageId = await displayedMessageId(tabId);
        if (messageId == null) throw new Blocked("unverified");
        const check = decryptionStatus(tabId);
        const ps = await packStatus(msg.from, msg.to);
        log("session", "packs", { sid, keys: ps.keys, missing: ps.missing?.map((m) => m.key), unsupported: ps.unsupported });
        if (ps.unsupported || ps.missing.length) {
          // Nothing is offered for download before the email is known to be decrypted.
          const r = await check;
          const reason = r.messageId !== messageId ? "unverified" : blockedReason(r.status);
          if (reason) throw new Blocked(reason);
        }
        if (!ps.unsupported) approved = { from: msg.from, to: msg.to, messageId, keys: ps.keys, check };
        send({ cmd: "prepared", encrypted: false, ...ps });
        // All packs installed: start the engine now, in parallel with the message view.
        if (approved && !ps.missing.length && !cancelled) {
          warm = { key: ps.keys.join(">"), promise: getEngine(ps.keys) };
          warm.promise.catch(() => {}); // reported when translating
        }
      } else if (msg?.cmd === "download") {
        if (!approved) throw new Error("Please check the language first.");
        const keys = (Array.isArray(msg.keys) ? msg.keys : []).filter((k) => approved.keys.includes(k));
        log("session", "download", { sid, keys });
        await downloadKeys(keys, (loaded, total) => send({ cmd: "progress", loaded, total }));
        send({ cmd: "downloaded" });
      } else if (msg?.cmd === "translate") {
        if (!approved || approved.from !== msg.from || approved.to !== msg.to) {
          throw new Error("Please check the language first.");
        }
        const units = msg.units;
        if (!Array.isArray(units) || units.length > MAX_UNITS || units.some((u) => typeof u !== "string" || u.length > MAX_UNIT_CHARS)) {
          throw new Error("There is no text to translate in this message.");
        }
        const chars = units.reduce((n, u) => n + u.length, 0);
        if (chars > MAX_TOTAL_CHARS) throw new Error("There is no text to translate in this message.");
        // Nothing is sent back before the decryption check has passed (it runs
        // while the engine works) and the email shown is still the same one.
        const checked = approved;
        const gate = (async () => {
          const r = await checked.check;
          const reason = r.messageId !== checked.messageId ? "unverified" : blockedReason(r.status);
          if (reason) throw new Blocked(reason);
          if ((await displayedMessageId(tabId)) !== checked.messageId) {
            throw new Error("This email changed while translating. Try again.");
          }
        })();
        gate.catch(() => {
          if (approved === checked) approved = null;
        });
        if (!units.length) {
          // Nothing to translate: the check still decides what the message view says.
          await gate;
          // An encrypted email without readable text wasn't decrypted. Text that is
          // there but left out (marked "don't translate", too large) was readable.
          if ((await checked.check).status === "skipped" && msg.excluded !== true) throw new Blocked("encrypted");
          // The message view knows why there's no text (none, too large, marked).
          log("session", "no-text", { sid });
          send({ cmd: "done" });
          return;
        }
        log("session", "translate", { sid, keys: approved.keys, units: units.length, chars });
        send({ cmd: "loading" });
        const t0 = performance.now();
        let engine;
        if (warm?.key === approved.keys.join(">")) {
          const w = warm;
          warm = null;
          engine = await w.promise;
        } else {
          engine = await getEngine(approved.keys);
        }
        log("session", "engine-ready", { sid, ms: Math.round(performance.now() - t0) });
        let finished;
        try {
          // Before each group is delivered: the check passed and the same email is still shown.
          const beforeDeliver = async () => {
            await gate;
            if ((await displayedMessageId(tabId)) !== checked.messageId) {
              throw new Error("This email changed while translating. Try again.");
            }
          };
          finished = await translateAll(engine, units, (i, html) => send({ cmd: "unit", i, html }), () => cancelled, beforeDeliver, whenCancelled);
        } finally {
          engine.release();
        }
        if (!finished) {
          log("session", "cancelled", { sid });
          return;
        }
        log("session", "done", { sid, ms: Math.round(performance.now() - t0) });
        send({ cmd: "done" });
      }
    } catch (error) {
      if (error instanceof Blocked) {
        approved = null;
        logWarn("session", error.reason === "encrypted" ? "blocked-not-decrypted" : "blocked-unverified", { sid, cmd: msg?.cmd });
        send({ cmd: "prepared", [error.reason]: true });
        return;
      }
      logError("session", "failed", { sid, cmd: msg?.cmd, error });
      send({ cmd: "error", message: error.message || String(error) });
    }
  });
}

/** Splits pieces into groups: small at first (the top of the email shows quickly), then bigger. */
export function makeChunks(units) {
  const chunks = [];
  let cap = FIRST_CHUNK_UNITS;
  for (let i = 0; i < units.length; ) {
    let end = i;
    let size = 0;
    const maxChars = chunks.length ? CHUNK_CHARS : FIRST_CHUNK_CHARS;
    while (end < units.length && end - i < cap && (end === i || size + units[end].length <= maxChars)) {
      size += units[end].length;
      end++;
    }
    chunks.push({ start: i, end, size });
    i = end;
    cap = Math.min(cap * 2, MAX_CHUNK_UNITS);
  }
  return chunks;
}

/**
 * Translates all pieces. Groups go to the engine's workers in parallel (a long
 * email also starts helper workers); results are delivered in order, each group
 * only after `beforeDeliver` has passed. Returns false if cancelled.
 */
function translateAll(engine, units, deliver, isCancelled, beforeDeliver = async () => {}, whenCancelled = new Promise(() => {})) {
  const chunks = makeChunks(units);
  const results = new Map();
  let next = 0;
  let flushed = 0;
  let active = 0;
  let over = false;
  let helpersWanted = false;
  return new Promise((resolve, reject) => {
    const fail = (error) => {
      over = true;
      reject(error);
    };
    beforeDeliver().catch(fail); // a failed check stops everything early
    // Cancelled while groups wait for the check: stop now (the engine is released by the caller).
    whenCancelled.then(() => {
      if (over) return;
      over = true;
      resolve(false);
    });
    const pump = () => {
      if (over) return;
      if (isCancelled()) {
        over = true;
        return resolve(false);
      }
      // One group waiting per worker keeps every worker busy.
      while (next < chunks.length && active < engine.workers() + 1) {
        const index = next++;
        const c = chunks[index];
        active++;
        engine.translateMany(units.slice(c.start, c.end), true).then(async (out) => {
          await beforeDeliver();
          active--;
          results.set(index, out);
          if (helpersWanted) {
            helpersWanted = false;
            engine.addHelpers(pump);
          }
          while (!over && results.has(flushed)) {
            if (isCancelled()) break;
            const done = results.get(flushed);
            results.delete(flushed);
            done.forEach((html, k) => deliver(chunks[flushed].start + k, html));
            flushed++;
          }
          if (!over && flushed === chunks.length) {
            over = true;
            return resolve(true);
          }
          pump();
        }).catch(fail);
      }
    };
    // Helpers for a long email start once the first text is shown, so they
    // don't slow down the first result.
    const rest = units.reduce((n, u) => n + u.length, 0) - (chunks[0]?.size || 0);
    helpersWanted = rest > HELPER_MIN_CHARS;
    pump();
  });
}

async function downloadKeys(keys, onProgress) {
  const catalog = await getCatalog();
  const packs = keys.map((k) => {
    const p = catalog.get(k);
    if (!p) throw new Error(`No language pack available for ${k}.`);
    return p;
  });
  const total = packs.reduce((n, p) => n + p.bytes, 0);
  const done = new Map();
  await Promise.all(
    packs.map((p) =>
      downloadPack(p, (loaded) => {
        done.set(p.key, loaded);
        onProgress([...done.values()].reduce((a, b) => a + b, 0), total);
      })
    )
  );
  keys.forEach(invalidate);
}

// ---------- Self-test (options page) ----------

async function selfTest() {
  const results = [];
  const step = async (name, fn) => {
    const t0 = performance.now();
    try {
      const detail = await fn();
      results.push({ name, ok: true, detail: detail ?? "", ms: Math.round(performance.now() - t0) });
    } catch (error) {
      results.push({ name, ok: false, detail: error.message || String(error), ms: Math.round(performance.now() - t0) });
    }
  };

  await step("Thunderbird version", async () => {
    const info = await browser.runtime.getBrowserInfo();
    return `${info.name} ${info.version}`;
  });
  await step("Mail APIs available", async () => {
    const missing = [
      ["messageDisplayScripts.register", messenger.messageDisplayScripts?.register],
      ["messageDisplay.getDisplayedMessage", messenger.messageDisplay?.getDisplayedMessage],
      ["messages.getFull", messenger.messages?.getFull],
      ["messageDisplayAction", messenger.messageDisplayAction?.onClicked],
    ].filter(([, f]) => !f).map(([n]) => n);
    if (missing.length) throw new Error(`missing: ${missing.join(", ")}`);
    return "all present";
  });
  await step("Message view script registered", async () => {
    if (!startup.registered) throw new Error(startup.registerError || "not registered");
    return "yes";
  });
  await step("Add-on storage (IndexedDB)", async () => {
    const id = "__selftest__";
    await store.putFile(id, new Uint8Array([1, 2, 3]).buffer);
    const back = await store.getFile(id);
    await store.deleteOrphanFiles(inflightFileIds());
    if (!back || back.byteLength !== 3) throw new Error("read back failed");
    return "read/write ok";
  });
  await step("Mozilla language list", async () => {
    const catalog = await getCatalog({ refresh: true });
    return `${catalog.size} directions available`;
  });
  await step("Translation engine (WASM)", async () => {
    const r = await probeEngine();
    return `started in ${r.ms} ms`;
  });
  await step("No remote code", async () => {
    const manifest = browser.runtime.getManifest();
    const csp = String(manifest.content_security_policy || "");
    const scriptSrc = (csp.match(/script-src([^;]*)/) || [])[1] || "";
    const allowed = scriptSrc.trim().split(/\s+/).every((t) => t === "'self'" || t === "'wasm-unsafe-eval'");
    if (!allowed) throw new Error("script policy allows more than the add-on's own files");
    for (const file of ["vendor/bergamot-translator.js", "vendor/bergamot-translator.wasm", "vendor/fzstd.js", "worker/engine-core.js"]) {
      const res = await fetch(browser.runtime.getURL(file));
      if (!res.ok) throw new Error(`bundled file missing: ${file}`);
    }
    return "engine is bundled; scripts can only come from the add-on; language packs are data only";
  });
  await step("Installed language packs", async () => {
    const packs = await store.listPacks();
    return packs.length ? packs.map((p) => `${p.key} v${p.version}`).join(", ") : "none yet";
  });
  await step("Test translation", async () => {
    const packs = await store.listPacks();
    const pack = packs.find((p) => p.from === PIVOT) || packs[0];
    if (!pack) return "skipped (no language pack installed)";
    const engine = await getEngine([pack.key]);
    const sample = pack.from === PIVOT ? "Good morning, the meeting starts at ten." : "OK 123";
    const out = await engine.translate(sample, false).finally(engine.release);
    if (!out) throw new Error("empty result");
    return pack.from === PIVOT ? `${pack.key}: "${out}"` : `${pack.key}: engine answered`;
  });
  await step("Open message view reachable", async () => {
    const tabs = await browser.tabs.query({});
    const replies = [];
    for (const tab of tabs) {
      if (!["mail", "messageDisplay"].includes(tab.type)) continue;
      const msg = await displayedMessage(tab.id).catch(() => null);
      if (!msg) continue;
      const r = await browser.tabs.sendMessage(tab.id, { cmd: "ping" }).catch((e) => ({ error: e.message }));
      replies.push(r?.error ? `tab ${tab.id}: no answer (${r.error})` : `tab ${tab.id}: ok, language ${r?.detected || "unknown"}, state ${r?.state}`);
    }
    if (!replies.length) return "no message open; open an email and run again";
    if (replies.every((r) => r.includes("no answer"))) throw new Error(replies.join("; "));
    return replies.join("; ");
  });

  log("selftest", "finished", { results: results.map((r) => ({ name: r.name, ok: r.ok })) }, "warn");
  return results;
}

// ---------- Wiring ----------

// ---------- Trusted state on the toolbar button ----------

const STATES = new Set(["original", "translating", "partial", "translated", "encrypted", "unverified"]);

async function showStateOnToolbar(tabId, msg) {
  if (tabId == null || !STATES.has(msg?.state)) return false;
  const ui = browser.i18n.getUILanguage();
  const from = isLang(msg.from) ? languageName(msg.from, ui) : null;
  const to = isLang(msg.to) ? languageName(msg.to, ui) : null;
  const pair = from && to ? ` from ${from} to ${to}` : "";
  const view = {
    original: ["", "Translate this message"],
    translating: ["…", `Translating${pair}…`],
    partial: ["½", `Partly translated${pair} on this computer. Click to show the original.`],
    translated: ["✓", `Translated${pair} on this computer. Click to show the original.`],
    encrypted: ["!", "Not translated: this email is encrypted and not decrypted."],
    unverified: ["!", "Not translated: can't confirm this email was decrypted."],
  }[msg.state];
  try {
    await messenger.messageDisplayAction.setBadgeText({ tabId, text: view[0] });
    await messenger.messageDisplayAction.setTitle({ tabId, title: view[1] });
  } catch (error) {
    logWarn("action", "badge-failed", { error });
  }
  return true;
}

const fromOwnPage = (sender) =>
  sender?.id === browser.runtime.id && typeof sender.url === "string" && sender.url.startsWith(browser.runtime.getURL(""));
const fromOwnExtension = (sender) => sender?.id === browser.runtime.id;

// The message view may only change these settings.
const CONTENT_SETTINGS = new Set(["targetLang", "neverLangs"]);

function cleanSettingsChanges(changes, fromPage) {
  const out = {};
  for (const [k, v] of Object.entries(changes || {})) {
    if (!fromPage && !CONTENT_SETTINGS.has(k)) continue;
    if (k === "targetLang" && isLang(v)) out[k] = v;
    else if (k === "neverLangs" && Array.isArray(v)) out[k] = [...new Set(v.filter(isLang))].slice(0, 200);
    else if (["offerBanner", "autoTranslate", "debug"].includes(k) && typeof v === "boolean") out[k] = v;
  }
  return out;
}

/** Updates available for the given keys (installed, newer version at Mozilla). */
async function pendingUpdates(keys) {
  const wanted = new Set((Array.isArray(keys) ? keys : []).filter((k) => typeof k === "string").slice(0, 20));
  return (await findUpdates(await getCatalog())).filter((u) => wanted.has(u.key));
}

browser.runtime.onConnect.addListener((port) => {
  if (!fromOwnExtension(port.sender)) {
    port.disconnect();
    return;
  }
  if (port.name === "omt-session") handlePort(port);
  else if (port.name === "omt-download" && fromOwnPage(port.sender)) {
    // The settings page may close while downloading: the download goes on
    // (an email may be waiting for the same pack), it just isn't told anymore.
    let closed = false;
    port.onDisconnect.addListener(() => (closed = true));
    const reply = (m) => {
      if (closed) return;
      try {
        port.postMessage(m);
      } catch {
        closed = true;
      }
    };
    port.onMessage.addListener(async (msg) => {
      const keys = (Array.isArray(msg?.keys) ? msg.keys : []).filter((k) => typeof k === "string").slice(0, 10);
      try {
        log("options", "download", { keys });
        await downloadKeys(keys, (loaded, total) => reply({ cmd: "progress", loaded, total }));
        reply({ cmd: "downloaded" });
      } catch (error) {
        logError("options", "download-failed", { keys, error });
        reply({ cmd: "error", message: error.message });
      }
    });
  } else {
    port.disconnect();
  }
});

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!fromOwnExtension(sender)) return undefined;
  const page = fromOwnPage(sender);
  switch (msg?.cmd) {
    case "getSettings":
      return getSettings();
    case "setSettings":
      return setSettings(cleanSettingsChanges(msg.changes, page), { addNever: !page });
    case "listLanguages":
      return listLanguages({ refresh: page && !!msg.refresh });
    case "openOptions":
      return browser.runtime.openOptionsPage();
    case "state":
      return showStateOnToolbar(sender?.tab?.id, msg);
    case "updatePacks":
      // Only installed packs that have a newer version at Mozilla.
      return (async () => {
        const updates = await pendingUpdates(msg.keys);
        log("updates", "update", { keys: updates.map((u) => u.key), from: page ? "settings" : "message-view" });
        await downloadKeys(updates.map((u) => u.key), () => {});
        return { updated: updates.map((u) => u.key) };
      })();
    case "dismissUpdates":
      return pendingUpdates(msg.keys).then(async (updates) => {
        await dismiss(updates);
        log("updates", "later", { keys: updates.map((u) => u.key) });
        return true;
      });
    case "log":
      // From the message view script: codes, counts and known messages only.
      log("message-view", msg.event, { tabId: sender?.tab?.id ?? null, ...(msg.details || {}) },
        msg.level === "error" || msg.level === "warn" ? msg.level : "info");
      return Promise.resolve(true);
  }
  if (!page) return undefined; // the rest only from the add-on's own pages
  switch (msg?.cmd) {
    case "deletePacks":
      return (async () => {
        for (const key of (Array.isArray(msg.keys) ? msg.keys : []).filter((k) => typeof k === "string")) {
          invalidate(key);
          await store.deletePack(key);
          log("options", "pack-deleted", { key });
        }
        return true;
      })();
    case "getLog":
      return Promise.resolve({ entries: getEntries(), debug: isDebugEnabled(), startup });
    case "clearLog":
      return clearEntries().then(() => true);
    case "selfTest":
      return selfTest();
    case "checkUpdates":
      return checkNow().then((updates) => ({ updates }), (error) => ({ error: error.message }));
  }
  return undefined;
});

/**
 * Thunderbird adds a registered message-view script only to emails displayed
 * after registering. An email already shown (e.g. restored when Thunderbird
 * starts) gets it here. Only single emails: the thread summary view has no
 * displayed message and is left alone. The script itself refuses to run twice.
 */
async function injectIfMissing(tabId) {
  const msg = await displayedMessage(tabId).catch(() => null);
  if (!msg) return false;
  const answers = await browser.tabs.sendMessage(tabId, { cmd: "ping" }).then(() => true, () => false);
  if (answers) return false;
  await browser.tabs.executeScript(tabId, { file: "/content/message.js" });
  return true;
}

async function injectIntoOpenMessages() {
  let count = 0;
  for (const tab of await browser.tabs.query({}).catch(() => [])) {
    try {
      if (await injectIfMissing(tab.id)) count++;
    } catch (error) {
      logError("background", "message-view-script-inject-failed", { tabId: tab.id, error });
    }
  }
  if (count) logWarn("background", "message-view-script-injected", { count });
}

messenger.messageDisplayAction.onClicked.addListener(async (tab) => {
  log("action", "clicked", { tabId: tab.id, tabType: tab.type });
  try {
    await browser.tabs.sendMessage(tab.id, { cmd: "toggle" });
    log("action", "toggle-delivered", { tabId: tab.id });
  } catch (error) {
    // The email may have been shown before the script was registered.
    if (await injectIfMissing(tab.id).catch(() => false)) {
      try {
        await browser.tabs.sendMessage(tab.id, { cmd: "toggle" });
        log("action", "toggle-delivered", { tabId: tab.id, injected: true });
        return;
      } catch (retryError) {
        error = retryError;
      }
    }
    logError("action", "toggle-not-delivered", { tabId: tab.id, error });
  }
});

(async () => {
  await initDebug();
  const settings = await getSettings();
  setDebugEnabled(settings.debug);
  const info = await browser.runtime.getBrowserInfo().catch(() => ({}));
  log("background", "started", {
    version: browser.runtime.getManifest().version, app: info.name, appVersion: info.version, debug: settings.debug,
  }, "warn");
  // Thunderbird requires the "messagesModify" permission for any script in the
  // message view (it is not used to change or delete anything).
  try {
    await messenger.messageDisplayScripts.register({ js: [{ file: "/content/message.js" }] });
    startup.registered = true;
    log("background", "message-view-script-registered", {});
    await injectIntoOpenMessages();
  } catch (error) {
    startup.registerError = error.message;
    logError("background", "message-view-script-register-failed", { error });
  }
  // Packs saved by development builds before 1.0 are removed (downloaded again
  // when needed); then files no pack uses are cleaned up.
  store.deleteOldPacks()
    .then((removed) => removed.length && logWarn("store", "old-packs-removed", { count: removed.length }))
    .catch((error) => logError("store", "old-packs-failed", { error }))
    .then(() => store.deleteOrphanFiles(inflightFileIds()))
    .catch((error) => logError("store", "cleanup-failed", { error }));
  startUpdateChecks();
})();
