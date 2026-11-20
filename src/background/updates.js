// SPDX-License-Identifier: GPL-2.0-only
// Language pack updates. Once a day the add-on asks Mozilla for its language
// list (the same public list Firefox uses; nothing about the user is sent) and
// compares it with the installed packs. The user is asked before anything is
// downloaded: in the message view after translating, and on the settings page.

import { compareVersions, getCatalog } from "./catalog.js";
import { log, logWarn } from "./debug.js";
import * as store from "./store.js";

export const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
// One check about a minute after Thunderbird starts, then every 24 hours. Due
// checks are looked for every hour (timers don't run while the computer
// sleeps, so one long timer could be missed).
export const FIRST_CHECK_MS = 60 * 1000;
const LOOK_EVERY_MS = 60 * 60 * 1000;
const STATE_KEY = "updateCheck"; // {lastCheck: ms}
const DISMISSED_KEY = "dismissedUpdates"; // {"de-en": "3.1"}: "Later" for that version

/** Installed packs that have a newer version in the catalog. */
export async function findUpdates(catalog) {
  const updates = [];
  for (const pack of await store.listPacks()) {
    const avail = catalog.get(pack.key);
    if (avail && typeof pack.version === "string" && compareVersions(avail.version, pack.version) > 0) {
      updates.push({ key: pack.key, installed: pack.version, available: avail.version, bytes: avail.bytes });
    }
  }
  return updates;
}

export async function lastCheck() {
  const { [STATE_KEY]: state } = await browser.storage.local.get(STATE_KEY);
  return Number(state?.lastCheck) || 0;
}

let running = null;

/** Checks Mozilla's list now. Throws when Mozilla can't be reached. */
export function checkNow() {
  running ??= (async () => {
    try {
      const packs = await store.listPacks();
      // Nothing installed: nothing to update, and no need to contact Mozilla.
      const updates = packs.length ? await findUpdates(await getCatalog({ refresh: true, strict: true })) : [];
      await browser.storage.local.set({ [STATE_KEY]: { lastCheck: Date.now() } });
      log("updates", "checked", { installed: packs.length, updates: updates.map((u) => u.key) });
      return updates;
    } finally {
      running = null;
    }
  })();
  return running;
}

/** Runs a check if the last one was 24 hours ago or more. Failures retry within the hour. */
export async function checkIfDue(now = Date.now()) {
  const last = await lastCheck();
  if (last <= now && now - last < CHECK_EVERY_MS) return null;
  try {
    return await checkNow();
  } catch (error) {
    logWarn("updates", "check-failed", { error });
    return null;
  }
}

export function startUpdateChecks() {
  setTimeout(() => checkNow().catch((error) => logWarn("updates", "check-failed", { error })), FIRST_CHECK_MS);
  setInterval(() => checkIfDue(), LOOK_EVERY_MS);
}

export async function getDismissed() {
  const { [DISMISSED_KEY]: d } = await browser.storage.local.get(DISMISSED_KEY);
  return d && typeof d === "object" ? d : {};
}

/** "Later": don't ask again about these versions (the settings page still shows them). */
export async function dismiss(updates) {
  const d = await getDismissed();
  for (const u of updates) d[u.key] = u.available;
  await browser.storage.local.set({ [DISMISSED_KEY]: d });
}
