// SPDX-License-Identifier: GPL-2.0-only
// Debug log. Errors are always recorded; step-by-step details only when
// "Debug logging" is on.
//
// The log is allowlist-only. It stores fixed step names, numbers, booleans,
// language codes and a small set of known messages. Any other text, including
// error messages that could carry email content, is replaced with
// "[redacted]". Email text, subjects, addresses, links and keys never reach it.

const MAX_ENTRIES = 1500;
const STORE_KEY = "debugLog";
// Logs saved by an older version (weaker filtering) are discarded, never re-used.
const FORMAT_KEY = "debugLogFormat";
const FORMAT = 3;

// Single words allowed as-is: our own codes ("bg:prepared", "worker.unpacked",
// "base-memory"), versions ("3.0") and language / direction codes ("zh-Hans-en").
const TOKENS = [
  /^[a-z][a-z0-9]*(?:[.:_-][a-z0-9]+)*$/,
  /^\d{1,5}(?:\.\d{1,5})*(?:a\d{1,3})?$/,
  /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:[->][a-z]{2,3}(?:-[A-Z][a-z]{3})?)*$/,
  /^(?:[A-Z][a-z]+)*Error$/, // error type names: "Error", "TypeError", "AbortError"
];
const HEXISH = /[0-9a-f]{8,}/i; // key IDs, fingerprints, hashes
const KEY = /^[A-Za-z][A-Za-z0-9]{0,30}$/;
// Fields that may carry error text: only known messages pass, never free words.
const MESSAGE_KEYS = new Set(["message", "error", "reason", "msg"]);

// Messages this add-on (or the engine) produces, allowed in the log as-is.
const KNOWN_TEXT = [
  /^Language pack [a-zA-Z-]+ is not installed\.$/,
  /^Language pack [a-zA-Z-]+ is damaged( \(missing [a-z]+\))?\. Please download it again\.$/,
  /^No (offline )?language pack (available|exists) for [a-zA-Z-]+\.$/,
  /^Translation (was stopped|timed out)\.$/,
  /^Translation engine (crashed|failed to start)( \([a-z-]+\))?\.$/,
  /^Engine is not ready\.$/,
  /^Download failed \(HTTP \d{3}\)\.$/,
  /^Download (was larger than expected|went to an unexpected address|was redirected)\.$/,
  /^Downloaded file [A-Za-z0-9._-]+ is corrupt \(checksum mismatch\)\.$/,
  /^File [A-Za-z0-9._-]+ did not unpack correctly\.$/,
  /^Language pack [A-Za-z0-9._-]+ is too large\.$/,
  /^Could not load the language list \(HTTP \d{3}\)\.$/,
  /^The language list (is too large|has an unexpected format)\.$/,
  /^Bundled engine file missing \(HTTP \d{3}\)\.$/,
  /^NetworkError when attempting to fetch resource\.$/,
  /^The translator stopped unexpectedly\. Try again\.$/,
  /^There is no text to translate in this message\.$/,
  /^Can't confirm this email was decrypted, so it won't be translated\.$/,
  /^This email changed while translating\. Try again\.$/,
  /^Please check the language first\.$/,
  /^Pick two different languages\.$/,
  /^Growing wasm buffer to \d+MB \(\d+ bytes\)\.$/,
  /^Using (fallback|optimized) gemm( implementation)?( \([a-zA-Z0-9]+\))?$/,
  /^No answer from the engine after \d+ s\.$/,
  /^This email is too large to translate\.$/,
  /^Download timed out\.$/,
  /^The translation engine returned too much text\.$/,
  /^output too large$/,
  /^This email couldn't be prepared for translation\.$/,
  /^This email is marked not to be translated\.$/,
  // Why the bar or auto-translate didn't start (message view).
  /^(offer and auto-translate are off|language not detected|already in target language|language is on the never-translate list|encrypted text visible|no pack exists for (detected|target) language|offer setting is off|language detection not confident|too little text)$/,
];

let enabled = false;
let entries = [];
let saveTimer = null;
let loaded = null;

const isKnownText = (s) => s.length <= 200 && KNOWN_TEXT.some((re) => re.test(s));

function safeString(value, knownOnly = false) {
  const s = String(value);
  if (isKnownText(s)) return s;
  if (knownOnly) return "[redacted]";
  if (s.length <= 40 && TOKENS.some((re) => re.test(s)) && !HEXISH.test(s) && !/\d{6,}/.test(s)) return s;
  return "[redacted]";
}

/** Source locations of our own scripts only, e.g. "message.js:120". */
function safeStack(stack) {
  const frames = String(stack || "").slice(0, 4000).match(/[a-z-]+\.(?:js|mjs):\d+/g) || [];
  return [...new Set(frames)].slice(0, 4).join(" ");
}

function safeValue(value, depth = 0) {
  if (value == null || typeof value === "boolean") return value ?? null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") return safeString(value);
  if (value instanceof Error || (typeof value === "object" && "message" in value && "stack" in value)) {
    return { name: safeString(value.name || "Error"), message: safeString(value.message, true), at: safeStack(value.stack) };
  }
  if (depth > 2) return "[…]";
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => safeValue(v, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 30)) {
      if (!KEY.test(k)) continue;
      out[k] = MESSAGE_KEYS.has(k) && typeof v === "string" ? safeString(v, true) : safeValue(v, depth + 1);
    }
    return out;
  }
  return null;
}

/** Exposed for tests. */
export const sanitizeForLog = safeValue;

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    browser.storage.local.set({ [STORE_KEY]: entries, [FORMAT_KEY]: FORMAT }).catch(() => {});
  }, 1000);
}

function cleanStoredEntry(e) {
  const level = ["info", "warn", "error"].includes(e?.level) ? e.level : "info";
  const t = typeof e?.t === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(e.t) ? e.t : "";
  const d = e?.details;
  return {
    t,
    level,
    scope: safeString(e?.scope ?? ""),
    event: safeString(e?.event ?? ""),
    details: d && typeof d === "object" && !Array.isArray(d) ? safeValue(d) : {},
  };
}

export async function initDebug() {
  if (!loaded) {
    loaded = (async () => {
      const data = await browser.storage.local.get([STORE_KEY, FORMAT_KEY, "settings"]);
      if (data[FORMAT_KEY] !== FORMAT) data[STORE_KEY] = [];
      // Entries saved by older versions are filtered again with today's rules.
      const stored = (Array.isArray(data[STORE_KEY]) ? data[STORE_KEY] : []).map(cleanStoredEntry);
      entries = [...stored, ...entries].slice(-MAX_ENTRIES);
      scheduleSave();
      enabled = !!data.settings?.debug;
    })();
  }
  return loaded;
}

export function setDebugEnabled(on) {
  enabled = !!on;
}

export function isDebugEnabled() {
  return enabled;
}

/** level: "info" | "warn" | "error" */
export function log(scope, event, details = {}, level = "info") {
  if (!["info", "warn", "error"].includes(level)) level = "info";
  if (level === "info" && !enabled) return;
  const entry = {
    t: new Date().toISOString(),
    level,
    scope: safeString(scope),
    event: safeString(event),
    details: details && typeof details === "object" && !Array.isArray(details) ? safeValue(details) : {},
  };
  entries.push(entry);
  if (entries.length > MAX_ENTRIES) entries = entries.slice(-MAX_ENTRIES);
  const line = `[OMT] ${entry.scope} ${entry.event} ${JSON.stringify(entry.details)}`;
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
  scheduleSave();
}

export const logError = (scope, event, details) => log(scope, event, details, "error");
export const logWarn = (scope, event, details) => log(scope, event, details, "warn");

export function getEntries() {
  return entries;
}

export function clearEntries() {
  entries = [];
  return browser.storage.local.set({ [STORE_KEY]: [], [FORMAT_KEY]: FORMAT });
}
