// SPDX-License-Identifier: GPL-2.0-only
// Runs translations in Web Workers. One worker holds one language direction
// (or one pivot chain like de->en->fr). Switching languages starts fresh workers,
// because one WASM instance with several large models can run out of memory.
//
// Speed: Thunderbird gives add-ons no fast native math for the engine, so a
// long email is shared between a few identical workers ("helpers") that run
// in parallel. Helpers start only for long emails and stop soon after.

import { log, logError, logWarn } from "./debug.js";
import * as store from "./store.js";

const IDLE_MS = 5 * 60 * 1000;
const HELPER_IDLE_MS = 60 * 1000;
// Workers in total for one email (main + helpers): a few CPU cores at most.
export const MAX_WORKERS = Math.max(1, Math.min(3, Math.floor((globalThis.navigator?.hardwareConcurrency || 2) / 2)));
// Loading the engine and a language pack takes a few seconds; give up after two minutes.
export const START_TIMEOUT_MS = 2 * 60 * 1000;
// Per-request deadline: generous base plus time per character. A stuck engine is stopped.
const translateTimeoutMs = (chars) => 30000 + chars * 5;
const WORKER_URL = () => browser.runtime.getURL("worker/translator-worker.js");

let current = null; // main engine: {key, worker, ready, pending: Map, idleTimer, isReady}
let helpers = []; // extra engines with the same key
let nextId = 1;
let wasmCache = null;

async function wasmBuffer() {
  if (!wasmCache) {
    const res = await fetch(browser.runtime.getURL("vendor/bergamot-translator.wasm"));
    if (!res.ok) throw new Error(`Bundled engine file missing (HTTP ${res.status}).`);
    wasmCache = await res.arrayBuffer();
    log("engine", "wasm.loaded", { bytes: wasmCache.byteLength });
  }
  return wasmCache.slice(0); // a copy, since it is transferred to the worker
}

const damaged = (key) => new Error(`Language pack ${key} is damaged. Please download it again.`);

/**
 * Reads the language pack files. Packs are stored unpacked; their SHA-256 is
 * checked in the worker before the engine loads them. A pack in any other form
 * (saved by a development build before 1.0) is reported as damaged, so it is
 * downloaded again.
 */
async function loadSteps(directionKeys) {
  const t0 = performance.now();
  const steps = [];
  for (const key of directionKeys) {
    const pack = await store.getPack(key);
    if (!pack) throw new Error(`Language pack ${key} is not installed.`);
    const files = {};
    for (const f of pack.files) {
      const data = await store.getFile(f.id);
      if (!data) throw new Error(`Language pack ${key} is damaged (missing ${f.fileType}). Please download it again.`);
      if (!f.raw || data.byteLength !== f.decompressedSize || !/^[0-9a-f]{64}$/.test(f.decompressedHash ?? "")) throw damaged(key);
      files[f.fileType] = { name: f.name, raw: data, expectedSize: f.decompressedSize, sha256: f.decompressedHash };
    }
    log("engine", "pack.read", { key, version: pack.version, files: pack.files.length, ms: Math.round(performance.now() - t0) });
    steps.push({ from: pack.from, to: pack.to, files });
  }
  return steps;
}

function forwardWorkerLog(data) {
  if (data.type === "log") {
    log("worker", data.event, data.details);
    return true;
  }
  return false;
}

const isLive = (engine) => engine === current || helpers.includes(engine);

function stopOne(engine, reason, error) {
  clearTimeout(engine.idleTimer);
  clearTimeout(engine.startTimer);
  engine.worker.terminate();
  // An engine stopped while still starting must fail its start, not hang.
  engine.abortStart(error);
  for (const { reject, timer } of engine.pending.values()) {
    clearTimeout(timer);
    reject(error);
  }
}

/** Stops the main engine and all helpers. */
function stop(reason = "stopped") {
  if (!current) return;
  log("engine", "stop", { key: current.key, reason, pending: current.pending.size, helpers: helpers.length });
  const error = new Error(
    reason === "timeout" ? "Translation timed out."
      : reason === "start-timeout" ? "Translation engine failed to start (timeout)."
        : reason === "crash" ? "Translation engine crashed." : "Translation was stopped."
  );
  const all = [current, ...helpers];
  current = null;
  helpers = [];
  for (const engine of all) stopOne(engine, reason, error);
}

/** Stops one idle helper; the main engine keeps running. */
function stopHelper(engine, reason) {
  if (!helpers.includes(engine)) return;
  log("engine", "helper-stop", { key: engine.key, reason });
  helpers = helpers.filter((h) => h !== engine);
  stopOne(engine, reason, new Error("Translation was stopped."));
}

function touch(engine) {
  clearTimeout(engine.idleTimer);
  engine.idleTimer = setTimeout(() => {
    if (engine.pending.size) return;
    if (engine === current) stop("idle");
    else stopHelper(engine, "idle");
  }, engine.helper ? HELPER_IDLE_MS : IDLE_MS);
}

function start(directionKeys, { helper = false } = {}) {
  const key = directionKeys.join(">");
  log("engine", helper ? "helper-start" : "start", { key });
  const worker = new Worker(WORKER_URL());
  const engine = { key, worker, pending: new Map(), idleTimer: null, helper, isReady: false, leases: 0, onFree: [] };
  const aborted = new Promise((_, reject) => (engine.abortStart = reject));
  engine.startTimer = setTimeout(() => {
    logError("engine", "start-timeout", { key });
    if (isLive(engine)) stop("start-timeout");
    else engine.abortStart(new Error("Translation engine failed to start (timeout)."));
  }, START_TIMEOUT_MS);

  const starting = (async () => {
    const [wasm, steps] = await Promise.all([wasmBuffer(), loadSteps(directionKeys)]);
    const transfer = [wasm, ...steps.flatMap((s) => Object.values(s.files).map((f) => f.raw))];
    const message = {
      type: "init",
      wasm,
      steps: steps.map((s) => ({
        from: s.from,
        to: s.to,
        files: Object.fromEntries(Object.entries(s.files).map(([t, f]) => [t, { name: f.name, raw: f.raw, expectedSize: f.expectedSize, sha256: f.sha256 }])),
      })),
    };
    return new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => {
        if (forwardWorkerLog(data)) return;
        if (data.type === "ready") {
          log("engine", "ready", { key, ms: data.ms, helper });
          worker.onmessage = onResult;
          // A crash after start-up stops the engine and fails every waiting piece.
          worker.onerror = (e) => {
            e.preventDefault?.();
            logError("engine", "worker-crash", { key, phase: "translate", line: e.lineno });
            if (isLive(engine)) stop("crash");
          };
          worker.onmessageerror = () => {
            logError("engine", "worker-message-error", { key });
            if (isLive(engine)) stop("crash");
          };
          engine.isReady = true;
          resolve();
        } else if (data.type === "init-error") {
          logError("engine", "init-error", { key, stage: data.stage, message: data.message });
          reject(data.stage === "verify" ? damaged(directionKeys.join(" + "))
            : new Error(`Translation engine failed to start (${data.stage}).`));
        }
      };
      worker.onerror = (e) => {
        e.preventDefault?.();
        logError("engine", "worker-crash", { key, phase: "start", line: e.lineno });
        reject(new Error("Translation engine crashed."));
      };
      worker.postMessage(message, transfer);
    });
  })();
  engine.ready = Promise.race([starting, aborted]);
  engine.ready.then(() => clearTimeout(engine.startTimer), () => clearTimeout(engine.startTimer));
  starting.catch(() => {}); // its error is reported through engine.ready

  function onResult({ data }) {
    if (forwardWorkerLog(data)) return;
    const p = engine.pending.get(data.id);
    if (!p) return;
    clearTimeout(p.timer);
    engine.pending.delete(data.id);
    const wellFormed = data.type === "result" && Array.isArray(data.texts) && data.texts.length === p.count && data.texts.every((x) => typeof x === "string");
    if (wellFormed && data.texts.some((x, i) => x.length > maxOutputChars(p.inLens[i]))) {
      logError("engine", "translate-error", { id: data.id, message: "output too large" });
      p.reject(new Error("The translation engine returned too much text."));
    } else if (wellFormed) {
      log("engine", "translated", { id: data.id, pieces: p.count, outChars: data.texts.reduce((n, x) => n + x.length, 0), ms: data.ms });
      p.resolve(data.texts);
    } else {
      logError("engine", "translate-error", { id: data.id, message: data.type === "result" ? "bad result" : data.message });
      p.reject(new Error("Translation engine crashed."));
    }
    touch(engine);
  }

  engine.ready.catch((error) => {
    logError("engine", "start-failed", { key, error, helper });
    if (engine === current) stop("start-failed");
    // A helper that fails to start is simply dropped; the main engine carries on.
    else stopHelper(engine, "start-failed");
  });
  return engine;
}

/**
 * The most characters a translation of `chars` characters may have. Real
 * translations stay far below it; more means a broken engine.
 */
export const maxOutputChars = (chars) => chars * 4 + 2000;

function send(engine, texts, html) {
  const id = nextId++;
  const chars = texts.reduce((n, x) => n + x.length, 0);
  log("engine", "translate", { id, pieces: texts.length, inChars: chars, html, helper: engine.helper });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      logError("engine", "translate-timeout", { id, inChars: chars });
      if (isLive(engine)) stop("timeout");
    }, translateTimeoutMs(chars));
    engine.pending.set(id, { resolve, reject, timer, count: texts.length, inLens: texts.map((t) => t.length) });
    clearTimeout(engine.idleTimer);
    engine.worker.postMessage({ type: "translate", id, texts, html });
  });
}

/** Returns an engine for these directions, e.g. ["de-en"] or ["de-en", "en-fr"]. */
// Another language waits this long at most for a running translation to finish.
export const SWITCH_WAIT_MS = 2 * 60 * 1000;

/** Waits until nobody uses this engine; resolves false if `ms` passed first. */
function whenFree(engine, ms = SWITCH_WAIT_MS) {
  if (!engine.leases) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => done(false), ms);
    function done(free = true) {
      clearTimeout(timer);
      engine.onFree = engine.onFree.filter((f) => f !== done);
      resolve(free);
    }
    engine.onFree.push(done);
  });
}

/**
 * Returns an engine for these directions, e.g. ["de-en"] or ["de-en", "en-fr"].
 * Call release() when done: an engine for other languages waits until then,
 * so one translation never stops another.
 */
export async function getEngine(directionKeys) {
  const key = directionKeys.join(">");
  // Waits while another language is in use, also when a third email took the
  // engine first (checked again after every wake-up), up to SWITCH_WAIT_MS in all.
  const until = Date.now() + SWITCH_WAIT_MS;
  while (current && current.key !== key && current.leases && Date.now() < until) {
    log("engine", "switch-waits", { key, busy: current.key });
    if (!(await whenFree(current, until - Date.now()))) break; // waited long enough
  }
  if (!current || current.key !== key) {
    stop("switch");
    current = start(directionKeys);
  } else {
    log("engine", "reuse", { key, helpers: helpers.length });
  }
  const main = current;
  main.leases++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    main.leases--;
    if (!main.leases) for (const f of [...main.onFree]) f();
  };
  try {
    await main.ready;
  } catch (error) {
    release();
    throw error;
  }
  touch(main);
  const team = () => (current === main ? [main, ...helpers.filter((h) => h.isReady)] : []);

  /** Many pieces in one request (much faster than one by one), on the least busy worker. */
  const translateMany = (texts, html) => {
    const ready = team();
    if (!ready.length) return Promise.reject(new Error("Translation was stopped."));
    const engine = ready.reduce((a, b) => (b.pending.size < a.pending.size ? b : a));
    return send(engine, texts, html);
  };
  return {
    release,
    translateMany,
    translate: (text, html) => translateMany([text], html).then((r) => r[0]),
    /** Workers ready to translate right now. */
    workers: () => team().length,
    /** Starts helpers (in the background) for a long email, up to MAX_WORKERS in total. */
    addHelpers(onReady = () => {}) {
      if (current !== main) return;
      while (1 + helpers.length < MAX_WORKERS) {
        const h = start(directionKeys, { helper: true });
        helpers.push(h);
        h.ready.then(() => {
          touch(h);
          onReady();
        }, () => {});
      }
      // Helpers already running (from an earlier email) are used at once.
      if (helpers.some((h) => h.isReady)) queueMicrotask(onReady);
    },
  };
}

/** Self-test: starts a throwaway worker and loads only the WASM engine. */
export async function probeEngine() {
  const wasm = await wasmBuffer();
  const worker = new Worker(WORKER_URL());
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("No answer from the engine after 30 s.")), 30000);
      worker.onmessage = ({ data }) => {
        if (forwardWorkerLog(data)) return;
        clearTimeout(timer);
        if (data.type === "probe-ok") resolve({ ms: data.ms });
        else reject(new Error(`Translation engine failed to start (${data.stage}).`));
      };
      worker.onerror = (e) => {
        clearTimeout(timer);
        reject(new Error("Translation engine crashed."));
      };
      worker.postMessage({ type: "probe", wasm }, [wasm]);
    });
  } finally {
    worker.terminate();
  }
}

/** Called after a pack is deleted or updated. */
export function invalidate(packKey) {
  if (current && current.key.split(">").includes(packKey)) stop("pack-changed");
}
