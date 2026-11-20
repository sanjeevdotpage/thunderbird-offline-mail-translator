// SPDX-License-Identifier: GPL-2.0-only
/* Translation worker: one worker = one language direction (or one pivot chain).
 * Messages in:
 *   {type: "init", wasm: ArrayBuffer, steps: [{from, to, files: {fileType: {name, raw: ArrayBuffer, expectedSize, sha256}}}]}
 *   {type: "probe", wasm}       (self-test: only starts the engine, no models)
 *   {type: "verify", zst, expectedSize}  (checks a download: bounded unpack + SHA-256)
 *   {type: "translate", id, texts: [string], html}
 * Messages out:
 *   {type: "ready", ms, unpacked: [{step, fileType, buffer}]} | {type: "init-error", message, stage}
 *   {type: "probe-ok", ms} | {type: "result", id, texts, ms} | {type: "error", id, message}
 *   {type: "verified", hash, bytes, raw} | {type: "verify-error", message}
 *   {type: "log", event, details}   (engine status only, never message text)
 */
"use strict";

const workerLog = (event, details = {}) => postMessage({ type: "log", event, details });

try {
  importScripts("../vendor/bergamot-translator.js", "../vendor/fzstd.js", "engine-core.js");
  workerLog("worker.scripts-loaded");
} catch (error) {
  postMessage({ type: "init-error", stage: "importScripts", message: error?.message || String(error) });
}

let engine = null;
let bergamotRef = null;

function errorMessage(error) {
  if (typeof error === "number" && bergamotRef?.getExceptionMessage) {
    try {
      return `engine exception: ${bergamotRef.getExceptionMessage(error)}`;
    } catch {}
  }
  return error?.message || String(error);
}

// Bergamot prints only engine status (memory growth, gemm choice), never text.
const engineLog = (msg) => workerLog("bergamot", { msg: String(msg).slice(0, 200) });

async function sha256hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

self.onmessage = async ({ data }) => {
  if (data.type === "probe") {
    const t0 = performance.now();
    try {
      await self.OMTEngine.initializeWasm(loadBergamot, data.wasm, engineLog);
      postMessage({ type: "probe-ok", ms: Math.round(performance.now() - t0) });
    } catch (error) {
      postMessage({ type: "init-error", stage: "wasm", message: errorMessage(error) });
    }
    return;
  }

  if (data.type === "verify") {
    // Unpacks a downloaded file (bounded) and returns the SHA-256 of the result.
    try {
      const raw = self.OMTEngine.unzstd(data.zst, data.expectedSize);
      const hex = await sha256hex(raw);
      postMessage({ type: "verified", hash: hex, bytes: raw.byteLength, raw }, [raw]);
    } catch (error) {
      postMessage({ type: "verify-error", message: errorMessage(error) });
    }
    return;
  }

  if (data.type === "init") {
    let stage = "wasm";
    const t0 = performance.now();
    // SHA-256 of the stored (unpacked) files, computed while the engine starts.
    // A file that doesn't match is never loaded.
    const checks = [];
    for (const step of data.steps) {
      for (const file of Object.values(step.files)) {
        checks.push(file.raw instanceof ArrayBuffer ? sha256hex(file.raw).then((h) => h === file.sha256) : Promise.resolve(false));
      }
    }
    try {
      bergamotRef = await self.OMTEngine.initializeWasm(loadBergamot, data.wasm, engineLog);
      workerLog("worker.wasm-ready", { ms: Math.round(performance.now() - t0) });
      stage = "models";
      // Files arrive unpacked; anything else was rejected by the background.
      const steps = data.steps.map((step) => {
        const files = {};
        for (const [fileType, file] of Object.entries(step.files)) {
          if (!(file.raw instanceof ArrayBuffer) || file.raw.byteLength !== file.expectedSize) throw new Error("unpacked size mismatch");
          const buffer = file.raw;
          files[fileType] = { name: file.name, buffer };
          workerLog("worker.unpacked", { direction: `${step.from}-${step.to}`, fileType, bytes: buffer.byteLength, ms: Math.round(performance.now() - t0) });
        }
        return { from: step.from, to: step.to, files };
      });
      // The hashes were computed while the WASM engine started; the models are
      // only given to the engine once every file matches.
      stage = "verify";
      if (!(await Promise.all(checks)).every(Boolean)) throw new Error("stored file does not match its SHA-256");
      stage = "load-models";
      engine = new self.OMTEngine.Engine(bergamotRef, steps);
      postMessage({ type: "ready", ms: Math.round(performance.now() - t0) });
    } catch (error) {
      postMessage({ type: "init-error", stage, message: errorMessage(error) });
    }
    return;
  }

  if (data.type === "translate") {
    const t0 = performance.now();
    try {
      if (!engine) throw new Error("Engine is not ready.");
      if (!Array.isArray(data.texts) || data.texts.some((x) => typeof x !== "string")) throw new Error("bad request");
      const texts = engine.translateMany(data.texts, data.html);
      // Same limit as the background (engines.js maxOutputChars): more means a broken engine.
      if (texts.some((x, i) => typeof x !== "string" || x.length > data.texts[i].length * 4 + 2000)) throw new Error("output too large");
      postMessage({ type: "result", id: data.id, texts, ms: Math.round(performance.now() - t0) });
    } catch (error) {
      postMessage({ type: "error", id: data.id, message: errorMessage(error) });
    }
  }
};
