// SPDX-License-Identifier: GPL-2.0-only
// Language codes as used by Mozilla's model catalog (e.g. "de", "zh-Hans").

export const PIVOT = "en";

/** Maps a browser/detector language tag to the catalog's code. */
export function normalizeLang(tag) {
  if (!tag) return null;
  const t = String(tag).replace("_", "-");
  const lower = t.toLowerCase();
  if (lower === "zh-tw" || lower === "zh-hk" || lower === "zh-mo" || lower.startsWith("zh-hant")) return "zh-Hant";
  if (lower.startsWith("zh")) return "zh-Hans";
  if (lower === "no" || lower.startsWith("nb")) return "nb";
  if (lower === "iw") return "he";
  if (lower === "fil") return "tl";
  if (lower === "in") return "id";
  return lower.split("-")[0];
}

export function languageName(code, uiLang) {
  try {
    const names = new Intl.DisplayNames([uiLang || "en"], { type: "language" });
    return names.of(code) || code;
  } catch {
    return code;
  }
}

/** The model directions needed to go from `from` to `to`. */
export function directionsFor(from, to) {
  if (from === to) return [];
  if (from === PIVOT || to === PIVOT) return [`${from}-${to}`];
  return [`${from}-${PIVOT}`, `${PIVOT}-${to}`];
}
