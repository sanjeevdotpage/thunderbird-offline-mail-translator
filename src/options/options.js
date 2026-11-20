// SPDX-License-Identifier: GPL-2.0-only
"use strict";

const $ = (id) => document.getElementById(id);
const mb = (bytes) => `${Math.max(1, Math.round(bytes / 1e6))} MB`;
const send = (msg) => browser.runtime.sendMessage(msg);

let languages = [];
const downloading = new Map(); // code -> progress 0..1

function directions(lang) {
  return [lang.toEnglish, lang.fromEnglish].filter(Boolean);
}

function showStatus(text, isError = false) {
  const el = $("status");
  el.hidden = !text;
  el.textContent = text || "";
  el.className = `status${isError ? " err" : ""}`;
}

function renderList() {
  const q = $("filter").value.trim().toLowerCase();
  const items = languages.filter((l) => l.code !== "en" && (!q || l.name.toLowerCase().includes(q) || l.code.includes(q)));
  const disk = (d) => d.diskBytes || d.bytes;
  const used = languages.flatMap(directions).filter((d) => d.installed).reduce((n, d) => n + disk(d), 0);
  $("used").textContent = used ? `${mb(used)} used` : "";

  const head = document.createElement("li");
  head.className = "lang head-row";
  head.setAttribute("aria-hidden", "true");
  for (const [cls, text] of [["name", "Language"], ["info", "Size"], ["ver", "Version"], ["actions", ""]]) {
    const c = document.createElement("span");
    c.className = cls;
    c.textContent = text;
    head.append(c);
  }
  $("list").replaceChildren(
    head,
    ...items.map((lang) => {
      const dirs = directions(lang);
      const installed = dirs.filter((d) => d.installed);
      const missing = dirs.filter((d) => !d.installed);
      const updates = installed.filter((d) => d.updateAvailable);
      const li = document.createElement("li");
      li.className = "lang";

      const name = document.createElement("span");
      name.className = "name";
      name.textContent = lang.name;

      const info = document.createElement("span");
      info.className = "info";
      const one = (d) => (d === lang.toEnglish ? `${lang.name} → English` : `English → ${lang.name}`);
      if (installed.length === dirs.length) {
        info.textContent = updates.length ? "Update available" : `Installed (${mb(installed.reduce((n, d) => n + disk(d), 0))})`;
        info.classList.add(updates.length ? "warn" : "ok");
      } else if (installed.length) {
        info.textContent = `Only ${one(installed[0])} installed`;
      } else {
        info.textContent = `${mb(missing.reduce((n, d) => n + d.bytes, 0))}${dirs.length === 1 ? ` · ${one(dirs[0])} only` : ""}`;
      }

      // Version: installed version (with the newer one if there is an update), or the one available.
      const ver = document.createElement("span");
      ver.className = "ver";
      const verText = (d) => (d.installed && d.updateAvailable ? `v${d.version} → v${d.availableVersion}` : `v${d.version}`);
      // Installed packs show their version; otherwise the version available at Mozilla.
      const shown = updates.length ? updates : installed.length ? installed : dirs;
      // Each direction is its own pack with its own version; label them when they differ.
      const arrow = (d) => (d === lang.toEnglish ? "→ EN" : "EN →");
      const distinct = new Set(shown.map(verText));
      ver.textContent = distinct.size === 1 ? [...distinct][0] : shown.map((d) => `${arrow(d)} ${verText(d)}`).join(" · ");
      ver.title = dirs.map((d) => `${one(d)}: ${d.installed ? `installed ${verText(d)}` : `available v${d.version}`}`).join("\n");
      ver.classList.add(updates.length ? "warn" : installed.length ? "ok" : "avail");
      ver.prepend(Object.assign(document.createElement("small"), {
        textContent: installed.length === dirs.length ? "installed " : installed.length ? "partly " : "available ",
      }));

      const actions = document.createElement("span");
      actions.className = "actions";
      const busy = downloading.has(lang.code);
      const toGet = [...missing, ...updates];
      if (toGet.length) {
        const b = document.createElement("button");
        b.className = "primary";
        b.textContent = busy ? "Downloading…" : updates.length && !missing.length ? "Update" : "Download";
        b.disabled = busy;
        b.onclick = () => download(lang, toGet.map((d) => d.key));
        actions.append(b);
      }
      if (installed.length && !busy) {
        const b = document.createElement("button");
        b.textContent = "Delete";
        b.onclick = () => remove(lang, installed.map((d) => d.key));
        actions.append(b);
      }
      li.append(name, info, ver, actions);

      if (busy) {
        const bar = document.createElement("div");
        bar.className = "bar";
        const fill = document.createElement("div");
        fill.style.width = `${Math.round(downloading.get(lang.code) * 100)}%`;
        bar.append(fill);
        li.append(bar);
      }
      return li;
    })
  );
}

function download(lang, keys) {
  downloading.set(lang.code, 0);
  renderList();
  const port = browser.runtime.connect({ name: "omt-download" });
  port.onMessage.addListener(async (m) => {
    if (m.cmd === "progress") {
      downloading.set(lang.code, m.loaded / m.total);
      renderList();
    } else if (m.cmd === "downloaded" || m.cmd === "error") {
      downloading.delete(lang.code);
      port.disconnect();
      if (m.cmd === "error") showStatus(`${lang.name}: ${m.message}`, true);
      await load();
    }
  });
  port.postMessage({ keys });
}

async function remove(lang, keys) {
  if (!confirm(`Delete the ${lang.name} language pack?`)) return;
  await send({ cmd: "deletePacks", keys });
  await load();
}

function renderTargets(settings) {
  const sel = $("target");
  const targets = languages.filter((l) => l.code === "en" || l.fromEnglish);
  sel.replaceChildren(...targets.map((l) => new Option(l.name, l.code)));
  sel.value = settings.targetLang;
}

let neverLangs = [];

function renderNever() {
  const name = (code) => languages.find((l) => l.code === code)?.name || code;
  $("never").replaceChildren(
    ...neverLangs.map((code) => {
      const chip = document.createElement("span");
      chip.className = "chip";
      chip.textContent = name(code);
      const x = document.createElement("button");
      x.textContent = "×";
      x.title = `Remove ${name(code)}`;
      x.setAttribute("aria-label", x.title);
      x.onclick = () => saveNever(neverLangs.filter((c) => c !== code));
      chip.append(x);
      return chip;
    })
  );
  const pick = $("neverPick");
  pick.replaceChildren(
    ...languages.filter((l) => !neverLangs.includes(l.code)).map((l) => new Option(l.name, l.code))
  );
}

async function saveNever(list) {
  neverLangs = list;
  await send({ cmd: "setSettings", changes: { neverLangs } });
  renderNever();
}

$("neverAdd").onclick = () => {
  const code = $("neverPick").value;
  if (code) saveNever([...neverLangs, code]);
};

async function load(refresh = false) {
  const [settings, res] = await Promise.all([send({ cmd: "getSettings" }), send({ cmd: "listLanguages", refresh })]);
  languages = res.languages;
  if (res.catalogError) {
    showStatus(`Could not reach Mozilla to list language packs (${res.catalogError}). Installed packs still work offline.`, true);
  } else if (!$("status").classList.contains("err")) {
    showStatus("");
  }
  renderUpdates(res.lastUpdateCheck);
  renderTargets(settings);
  $("offer").checked = settings.offerBanner;
  $("auto").checked = settings.autoTranslate;
  neverLangs = settings.neverLangs || [];
  renderNever();
  renderList();
}

$("target").onchange = (e) => send({ cmd: "setSettings", changes: { targetLang: e.target.value } });
$("auto").onchange = (e) => send({ cmd: "setSettings", changes: { autoTranslate: e.target.checked } });
$("offer").onchange = (e) => send({ cmd: "setSettings", changes: { offerBanner: e.target.checked } });
$("filter").oninput = renderList;
$("refresh").onclick = async () => {
  showStatus("Checking…");
  const res = await send({ cmd: "checkUpdates" });
  await load();
  if (res?.error) showStatus(`Could not check for updates (${res.error}).`, true);
  else if ($("status").textContent === "Checking…") showStatus(res.updates.length ? "" : "All language packs are up to date.");
};

/** "Update all" next to "Check for updates", only when installed packs have a newer version. */
function renderUpdates(lastCheck) {
  $("lastcheck").textContent = lastCheck ? `Last checked: ${new Date(lastCheck).toLocaleString()}.` : "";
  const withUpdates = languages.filter((l) => directions(l).some((d) => d.installed && d.updateAvailable));
  const btn = $("updateAll");
  btn.hidden = !withUpdates.length;
  if (!withUpdates.length) return;
  const dirs = withUpdates.flatMap(directions).filter((d) => d.installed && d.updateAvailable);
  btn.textContent = `Update all (${mb(dirs.reduce((n, d) => n + d.bytes, 0))})`;
  btn.title = `Newer language packs: ${withUpdates.map((l) => l.name).join(", ")}`;
  btn.disabled = downloading.size > 0;
  btn.onclick = async () => {
    btn.disabled = true;
    btn.textContent = "Updating…";
    const res = await send({ cmd: "updatePacks", keys: dirs.map((d) => d.key) }).catch((e) => ({ error: e.message }));
    if (res?.error) showStatus(`Update failed: ${res.error}`, true);
    await load();
  };
}

// ---------- Troubleshooting ----------

function formatEntry(e) {
  const details = e.details && Object.keys(e.details).length ? ` ${JSON.stringify(e.details)}` : "";
  return `${e.t} ${e.level.toUpperCase().padEnd(5)} ${e.scope} ${e.event}${details}`;
}

let logText = "";

async function refreshLog() {
  const res = await send({ cmd: "getLog" });
  const header = `Offline Mail Translator ${browser.runtime.getManifest().version} · started ${res.startup.at} · message view script registered: ${res.startup.registered}${res.startup.registerError ? ` (${res.startup.registerError})` : ""}`;
  logText = [header, ...res.entries.map(formatEntry)].join("\n");
  const el = $("log");
  const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 20;
  el.textContent = logText;
  if (atBottom) el.scrollTop = el.scrollHeight;
}

$("debug").onchange = async (e) => {
  await send({ cmd: "setSettings", changes: { debug: e.target.checked } });
  refreshLog();
};

$("selftest").onclick = async () => {
  const btn = $("selftest");
  btn.disabled = true;
  btn.textContent = "Testing…";
  $("results").replaceChildren();
  try {
    const results = await send({ cmd: "selfTest" });
    $("results").replaceChildren(
      ...results.map((r) => {
        const li = document.createElement("li");
        li.className = r.ok ? "ok" : "bad";
        const mark = document.createElement("span");
        mark.className = "mark";
        mark.textContent = r.ok ? "✓" : "✗";
        const name = document.createElement("span");
        name.className = "rname";
        name.textContent = r.name;
        const detail = document.createElement("span");
        detail.className = "rdetail";
        detail.textContent = `${r.detail}${r.ms > 50 ? ` (${r.ms} ms)` : ""}`;
        li.append(mark, name, detail);
        return li;
      })
    );
  } catch (e) {
    $("results").textContent = `Self-test failed to run: ${e.message}`;
  } finally {
    btn.disabled = false;
    btn.textContent = "Run self-test";
    refreshLog();
  }
};

$("copylog").onclick = async () => {
  await refreshLog();
  const results = [...$("results").querySelectorAll("li")].map((li) => li.textContent).join("\n");
  await navigator.clipboard.writeText(results ? `${results}\n\n${logText}` : logText);
  $("logstatus").textContent = "Copied.";
  setTimeout(() => ($("logstatus").textContent = ""), 2000);
};

$("clearlog").onclick = async () => {
  await send({ cmd: "clearLog" });
  refreshLog();
};

load()
  .then(async () => {
    const settings = await send({ cmd: "getSettings" });
    $("debug").checked = !!settings.debug;
  })
  .catch((e) => showStatus(e.message, true));
refreshLog();
setInterval(refreshLog, 2000);
