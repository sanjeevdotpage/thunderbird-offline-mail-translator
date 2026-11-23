// SPDX-License-Identifier: GPL-2.0-only
// Downloads language packs from Mozilla's CDN, verifies them, and saves them.
//
// Safety: only Mozilla's attachment host, no redirects, the download is cut off
// as soon as it exceeds the size Mozilla's catalog declares, the SHA-256 of the
// packed file must match, and unpacking (in a worker, size-bounded) must give
// the declared unpacked size and SHA-256. Language packs are data for the
// engine, never code: nothing downloaded is ever run as a script.

import { ATTACHMENTS_BASE, LIMITS } from "./catalog.js";
import { log, logError, logWarn } from "./debug.js";
import * as store from "./store.js";

const inflight = new Map(); // pack key -> {promise, listeners, loaded, total, fileIds}
const ATTACHMENTS_HOST = new URL(ATTACHMENTS_BASE).host;

async function sha256hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function attachmentUrl(location) {
  const url = new URL(location, ATTACHMENTS_BASE);
  if (url.protocol !== "https:" || url.host !== ATTACHMENTS_HOST || !url.pathname.startsWith("/main-workspace/")) {
    throw new Error("Download went to an unexpected address.");
  }
  return url.href;
}

// A file download is stopped if no data arrives for a minute, or after 15 minutes.
export const STALL_MS = 60 * 1000;
export const FILE_DEADLINE_MS = 15 * 60 * 1000;

async function fetchBounded(url, expectedBytes, onBytes) {
  const abort = new AbortController();
  let reader = null;
  let timedOut = false;
  // Resolves when a timer fires, so a read that never returns is abandoned.
  let wake;
  const timeout = new Promise((resolve) => (wake = resolve));
  const stop = () => {
    timedOut = true;
    abort.abort();
    reader?.cancel().catch(() => {});
    wake({ timedOut: true });
  };
  const deadline = setTimeout(stop, FILE_DEADLINE_MS);
  let stall = setTimeout(stop, STALL_MS);
  const alive = () => {
    clearTimeout(stall);
    stall = setTimeout(stop, STALL_MS);
  };
  let complete = false;
  try {
    const res = await Promise.race([
      fetch(url, { credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", signal: abort.signal }),
      timeout,
    ]);
    if (timedOut || res.timedOut) throw new Error("Download timed out.");
    if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}).`);
    reader = res.body.getReader();
    const out = new Uint8Array(expectedBytes);
    let length = 0;
    for (;;) {
      const chunk = await Promise.race([reader.read(), timeout]);
      if (timedOut || chunk.timedOut) throw new Error("Download timed out.");
      const { done, value } = chunk;
      if (done) break;
      alive();
      if (length + value.byteLength > expectedBytes) {
        reader.cancel().catch(() => {});
        throw new Error("Download was larger than expected.");
      }
      out.set(value, length);
      length += value.byteLength;
      onBytes(value.byteLength);
    }
    if (length !== expectedBytes) throw new Error("Download failed (HTTP 206).");
    complete = true;
    return out.buffer;
  } catch (error) {
    if (timedOut) throw new Error("Download timed out.");
    throw error;
  } finally {
    clearTimeout(deadline);
    clearTimeout(stall);
    // On any failure the network request is stopped too, not left running.
    if (!complete) {
      abort.abort();
      reader?.cancel().catch(() => {});
    }
  }
}

/** Unpacks in a short-lived worker (bounded) and returns the unpacked SHA-256. */
function verifyInWorker(zst, expectedSize) {
  const worker = new Worker(browser.runtime.getURL("worker/translator-worker.js"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("No answer from the engine after 120 s.")), 120000);
    worker.onmessage = ({ data }) => {
      if (data.type === "log") return;
      clearTimeout(timer);
      if (data.type === "verified") resolve(data);
      else reject(new Error(data.message || "verify failed"));
    };
    worker.onerror = () => {
      clearTimeout(timer);
      reject(new Error("Translation engine crashed."));
    };
    worker.postMessage({ type: "verify", zst, expectedSize }, [zst]);
  }).finally(() => worker.terminate());
}

const isSize = (n, max) => Number.isInteger(n) && n > 0 && n <= max;

async function downloadFile(file, onBytes) {
  // Checked again here, right before memory is reserved for it.
  if (!isSize(file.size, LIMITS.fileBytes) || !isSize(file.decompressedSize, LIMITS.unpackedBytes)) {
    throw new Error(`Language pack ${file.name} is too large.`);
  }
  const t0 = performance.now();
  log("download", "file.start", { fileType: file.fileType, bytes: file.size });
  const data = await fetchBounded(attachmentUrl(file.location), file.size, onBytes);
  log("download", "file.fetched", { fileType: file.fileType, ms: Math.round(performance.now() - t0) });
  if ((await sha256hex(data)) !== file.hash) {
    throw new Error(`Downloaded file ${file.name} is corrupt (checksum mismatch).`);
  }
  // The worker unpacks it (bounded) and checks the result.
  let verified;
  try {
    verified = await verifyInWorker(data, file.decompressedSize);
  } catch {
    throw new Error(`File ${file.name} did not unpack correctly.`);
  }
  if (verified.hash !== file.decompressedHash || verified.bytes !== file.decompressedSize ||
    !(verified.raw instanceof ArrayBuffer) || verified.raw.byteLength !== file.decompressedSize) {
    throw new Error(`File ${file.name} did not unpack correctly.`);
  }
  // Saved unpacked: the engine then starts without unpacking (much faster).
  await store.putFile(file.id, verified.raw);
  log("download", "file.saved", { fileType: file.fileType, ms: Math.round(performance.now() - t0) });
}

async function doDownload(pack, entry) {
  // The total is added up from the files themselves, not taken from the pack.
  const total = Array.isArray(pack.files) ? pack.files.reduce((n, f) => n + (Number.isInteger(f?.size) ? f.size : Infinity), 0) : Infinity;
  if (!(total <= LIMITS.packBytes) || pack.bytes !== total) throw new Error(`Language pack ${pack.key} is too large.`);
  for (const file of pack.files) {
    await downloadFile(file, (n) => {
      entry.loaded += n;
      // One listener failing (e.g. a closed page) never stops the shared download.
    for (const l of entry.listeners) {
      try {
        l(entry.loaded, entry.total);
      } catch (error) {
        logWarn("download", "progress-listener-failed", { error });
      }
    }
    });
  }
  await store.putPack({
    key: pack.key,
    from: pack.from,
    to: pack.to,
    version: pack.version,
    architecture: pack.architecture,
    files: pack.files.map(({ id, fileType, name, size, hash, decompressedSize, decompressedHash }) => ({
      id, fileType, name, size, hash, decompressedSize, decompressedHash, raw: true,
    })),
    bytes: pack.bytes,
    installedAt: Date.now(),
  });
  // Drops files of an older version of this pack, or of an interrupted download,
  // but never files that another download is still writing.
  await store.deleteOrphanFiles(inflightFileIds());
}

export function inflightFileIds() {
  return new Set([...inflight.values()].flatMap((e) => e.fileIds));
}

/** Downloads one direction (e.g. "de-en"). Concurrent calls share one download. */
export function downloadPack(pack, onProgress = () => {}) {
  let entry = inflight.get(pack.key);
  if (!entry) {
    entry = { listeners: new Set(), loaded: 0, total: pack.bytes, fileIds: pack.files.map((f) => f.id) };
    log("download", "pack.start", { key: pack.key, version: pack.version, bytes: pack.bytes });
    entry.promise = doDownload(pack, entry)
      .then(
        () => log("download", "pack.done", { key: pack.key }),
        (error) => {
          logError("download", "pack.failed", { key: pack.key, error });
          throw error;
        }
      )
      .finally(() => inflight.delete(pack.key));
    inflight.set(pack.key, entry);
  }
  entry.listeners.add(onProgress);
  return entry.promise.finally(() => entry.listeners.delete(onProgress));
}

export function isDownloading(key) {
  return inflight.has(key);
}
