// SPDX-License-Identifier: GPL-2.0-only
// Reads Mozilla's official list of translation models (the same Remote Settings
// collection Firefox uses) and picks the right files for each direction.

const RS_BASE = "https://firefox.settings.services.mozilla.com/v1/buckets/main/collections";
export const MODELS_URL = `${RS_BASE}/translations-models-v2/records`;
export const ATTACHMENTS_BASE = "https://firefox-settings-attachments.cdn.mozilla.net/";

import { log, logWarn } from "./debug.js";

// Model major version supported by the bundled engine (Bergamot WASM 4.x).
const MODEL_MAJOR = 3;
const CACHE_KEY = "catalogCache";
// Bump when the cached format or the validation rules change: older caches are ignored.
export const CACHE_VERSION = 3;

// Safety limits. Mozilla's largest file today: ~45 MB packed, ~60 MB unpacked;
// the largest direction is ~50 MB. The limits leave plenty of headroom.
export const LIMITS = {
  fileBytes: 150 * 1024 * 1024,
  unpackedBytes: 200 * 1024 * 1024,
  packBytes: 400 * 1024 * 1024,
  catalogBytes: 10 * 1024 * 1024,
};

const LANG = /^[a-z]{2,3}(-[A-Z][a-z]{3})?$/;
const FILE_TYPES = new Set(["model", "lex", "vocab", "srcvocab", "trgvocab"]);
const SHA256 = /^[0-9a-f]{64}$/;
const LOCATION = /^main-workspace\/translations-models-v2\/[A-Za-z0-9._-]+$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const isSize = (n, max) => Number.isInteger(n) && n > 0 && n <= max;
// Strings checked as strings: a regex alone would also accept ["de"].
const matches = (re, v) => typeof v === "string" && re.test(v);

/** Only records with exactly the expected shape and sane sizes are used. */
export function validRecord(r) {
  const a = r?.attachment;
  return !!(
    r && a &&
    typeof r.id === "string" && NAME.test(r.id) &&
    matches(LANG, r.sourceLanguage) && matches(LANG, r.targetLanguage) &&
    FILE_TYPES.has(r.fileType) &&
    typeof r.version === "string" && /^\d+\.\d+(a\d+)?$/.test(r.version) &&
    typeof r.name === "string" && NAME.test(r.name) &&
    matches(SHA256, a.hash) && matches(SHA256, r.decompressedHash) &&
    typeof a.location === "string" && LOCATION.test(a.location) &&
    isSize(a.size, LIMITS.fileBytes) && isSize(r.decompressedSize, LIMITS.unpackedBytes)
  );
}
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** A pack as selectModels makes it, checked again when read back from storage. */
function validPack(entry) {
  if (!Array.isArray(entry) || entry.length !== 2) return false;
  const [key, p] = entry;
  return !!(
    p && typeof p === "object" && key === p.key && p.key === `${p.from}-${p.to}` &&
    matches(LANG, p.from) && matches(LANG, p.to) &&
    typeof p.version === "string" && /^\d+\.\d+$/.test(p.version) &&
    Array.isArray(p.files) && p.files.length > 0 && p.files.length <= 10 &&
    p.files.every((f) =>
      f && FILE_TYPES.has(f.fileType) && matches(NAME, f.id) && matches(NAME, f.name) &&
      matches(SHA256, f.hash) && matches(SHA256, f.decompressedHash) && matches(LOCATION, f.location) &&
      isSize(f.size, LIMITS.fileBytes) && isSize(f.decompressedSize, LIMITS.unpackedBytes)) &&
    isSize(p.bytes, LIMITS.packBytes) && p.bytes === p.files.reduce((n, f) => n + f.size, 0)
  );
}

/** Mirrors Firefox's Remote Settings filters for a desktop, release-channel build. */
function usableOnDesktopRelease(record) {
  const filter = record.filter_expression || "";
  if (/nightly|beta|'default'/.test(filter)) return false;
  if (/OS\s*==\s*'Android'/.test(filter)) return false;
  if (!/^\d+\.\d+$/.test(record.version)) return false; // skip pre-releases like 3.0a1
  return parseInt(record.version, 10) === MODEL_MAJOR;
}

export function compareVersions(a, b) {
  const [a1, a2] = a.split(".").map(Number);
  const [b1, b2] = b.split(".").map(Number);
  return a1 - b1 || a2 - b2;
}

function isComplete(fileTypes) {
  return fileTypes.has("model") && (fileTypes.has("vocab") || (fileTypes.has("srcvocab") && fileTypes.has("trgvocab")));
}

/** records -> Map("de-en" -> {key, from, to, version, architecture, files, bytes}) */
export function selectModels(records) {
  const groups = new Map();
  for (const r of records) {
    if (!validRecord(r) || !usableOnDesktopRelease(r)) continue;
    const gk = `${r.sourceLanguage}|${r.targetLanguage}|${r.version}|${r.architecture}`;
    if (!groups.has(gk)) groups.set(gk, []);
    groups.get(gk).push(r);
  }

  const best = new Map();
  for (const group of groups.values()) {
    const r0 = group[0];
    if (!isComplete(new Set(group.map((r) => r.fileType)))) continue;
    const key = `${r0.sourceLanguage}-${r0.targetLanguage}`;
    const candidate = {
      key,
      from: r0.sourceLanguage,
      to: r0.targetLanguage,
      version: r0.version,
      architecture: r0.architecture,
      files: group.map((r) => ({
        id: r.id,
        fileType: r.fileType,
        name: r.name,
        size: r.attachment.size,
        hash: r.attachment.hash,
        location: r.attachment.location,
        decompressedHash: r.decompressedHash,
        decompressedSize: r.decompressedSize,
      })),
    };
    candidate.bytes = candidate.files.reduce((n, f) => n + f.size, 0);
    if (candidate.bytes > LIMITS.packBytes) continue;
    const current = best.get(key);
    if (!current || compareVersions(candidate.version, current.version) > 0 ||
        (candidate.version === current.version && candidate.bytes > current.bytes)) {
      best.set(key, candidate);
    }
  }
  return best;
}

const CATALOG_TIMEOUT_MS = 30000;

/** Reads at most `max` bytes; stops the download as soon as it is exceeded. */
async function readBounded(res, max) {
  const reader = res.body.getReader();
  const chunks = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > max) {
      reader.cancel().catch(() => {});
      throw new Error("The language list is too large.");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(length);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(out);
}

async function fetchRecords() {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), CATALOG_TIMEOUT_MS);
  let text;
  try {
    const res = await fetch(MODELS_URL, {
      cache: "no-cache", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", signal: abort.signal,
    });
    if (!res.ok) throw new Error(`Could not load the language list (HTTP ${res.status}).`);
    const declared = Number(res.headers.get("content-length") || 0);
    if (declared > LIMITS.catalogBytes) throw new Error("The language list is too large.");
    text = await readBounded(res, LIMITS.catalogBytes);
  } finally {
    clearTimeout(timer);
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("The language list has an unexpected format.");
  }
  if (!Array.isArray(json?.data)) throw new Error("The language list has an unexpected format.");
  return json.data;
}

/**
 * Returns the catalog as a Map. Uses the cached copy when it is fresh, or when
 * the computer is offline (strict: fail instead of using an old copy).
 */
export async function getCatalog({ refresh = false, strict = false } = {}) {
  const { [CACHE_KEY]: stored } = await browser.storage.local.get(CACHE_KEY);
  // A stored copy is used only if every entry is still well-formed; otherwise it's fetched again.
  const cache = stored?.version === CACHE_VERSION && Array.isArray(stored.models) && Number.isFinite(stored.fetchedAt) &&
    stored.models.length <= 1000 && stored.models.every(validPack) ? stored : null;
  if (stored && !cache) logWarn("catalog", "cache-invalid", {});
  const fresh = cache && Date.now() - cache.fetchedAt < MAX_AGE_MS;
  if (cache && fresh && !refresh) return new Map(cache.models);

  try {
    const records = await fetchRecords();
    const models = selectModels(records);
    log("catalog", "fetched", {
      records: records.length, invalid: records.filter((r) => !validRecord(r)).length, directions: models.size,
    });
    await browser.storage.local.set({ [CACHE_KEY]: { version: CACHE_VERSION, fetchedAt: Date.now(), models: [...models] } });
    return models;
  } catch (error) {
    logWarn("catalog", "fetch-failed", { error, usingCache: !!cache });
    if (cache && !strict) return new Map(cache.models);
    throw error;
  }
}
