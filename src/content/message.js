// SPDX-License-Identifier: GPL-2.0-only
/* Runs inside Thunderbird's message view. Shows the translate bar and swaps the
 * message text for its translation. The text is sent only to this add-on's own
 * background page, which translates it on this computer.
 */
"use strict";

(() => {
  if (window.__omtLoaded === true) return; // only our own flag, not a named element or frame
  window.__omtLoaded = true;

  const PIVOT = "en";
  const AUTO_MIN_PERCENT = 50; // auto-translate only when most of the email is in the detected language
  const SKIP_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "CODE", "KBD", "SAMP", "VAR", "SVG", "MATH",
    "IMG", "PICTURE", "VIDEO", "AUDIO", "CANVAS", "IFRAME", "OBJECT", "EMBED", "SELECT",
    "OPTION", "INPUT", "BUTTON", "HEAD", "TITLE", "META", "LINK", "TEMPLATE",
  ]);
  const BLOCK_SELECTOR =
    "address,article,aside,blockquote,dd,div,dl,dt,fieldset,figure,footer,form,h1,h2,h3,h4,h5,h6," +
    "header,hr,li,main,nav,ol,p,pre,section,table,tbody,thead,tfoot,tr,td,th,ul";
  const PGP_ARMOR = /-----BEGIN PGP MESSAGE-----/;
  // Thunderbird's own header blocks (Subject, From, Date, To) inside the page:
  // hidden for an opened .eml file, shown for a forwarded email inside another.
  // Only the email's content is detected and translated, never these.
  const TB_HEADERS = ".moz-main-header, .moz-header-part1, .moz-header-part2, .moz-header-part3";
  // Addresses on copied tags are exact copies of what Thunderbird already showed
  // (tel:, ftp:, embedded data: images...). Only kinds that could run code or
  // open local files are removed, and data: only as an image.
  const isUnsafeUrl = (name, el, value) => {
    // URL parsers ignore spaces, tabs, line breaks and control characters in the scheme.
    const v = value.replace(/[\u0000-\u0020\u007f]/g, "").toLowerCase();
    if (/^(javascript|vbscript|file):/.test(v)) return true;
    if (v.startsWith("data:")) return !(name === "src" && el.localName === "img" && v.startsWith("data:image/"));
    return false;
  };

  // Size limits. Long emails are translated in parts ("Translate more").
  const BATCH_CHARS = 100000; // per part
  const MAX_UNIT_CHARS = 50000; // one piece of text; larger pieces are split or skipped
  const MAX_DEPTH = 400; // deeper nesting is left untranslated
  const MAX_CACHED = 2; // translated versions kept for quick switching
  const BATCH_UNITS = 2000; // pieces per part (the background accepts up to 5000)
  // Emails bigger than this are not translated at all (checked before any copying).
  const MAX_ELEMENTS = 60000;
  const MAX_TEXT_CHARS = 3000000;

  // Attributes that make the email load something.
  const RESOURCE_ATTRS = ["src", "srcset", "background", "poster", "data", "href", "xlink:href", "action", "formaction", "style"];

  let settings = null;
  let languages = [];
  let dismissedUpdates = {}; // "de-en" -> version the user said "Later" to
  let detected = null;
  let detectedConfident = false; // reliable enough to translate without asking
  let host = null;
  let ui = null;
  let port = null;
  let original = null; // DocumentFragment snapshot of the untouched message
  const translatedCache = new Map(); // "de>en" -> DocumentFragment
  let showing = "original"; // "original" | "translated" | "translating"

  // ---------- helpers ----------

  function normalizeLang(tag) {
    if (!tag) return null;
    const lower = String(tag).replace("_", "-").toLowerCase();
    if (lower === "zh-tw" || lower === "zh-hk" || lower.startsWith("zh-hant")) return "zh-Hant";
    if (lower.startsWith("zh")) return "zh-Hans";
    if (lower === "no" || lower.startsWith("nb")) return "nb";
    if (lower === "iw") return "he";
    if (lower === "fil") return "tl";
    return lower.split("-")[0];
  }

  const send = (msg) => browser.runtime.sendMessage(msg);

  /**
   * Reports the real state to the toolbar button (badge + tooltip). The email
   * can restyle or cover the bar inside the message, but not the toolbar.
   */
  let lastReported = "";
  function report(state, from = null, to = null) {
    const key = `${state}|${from}|${to}`;
    if (key === lastReported) return;
    lastReported = key;
    send({ cmd: "state", state, from, to }).catch(() => {});
  }

  /** Debug log: only codes, counts and error text. Never message text or addresses. */
  function dlog(event, details = {}, level = "info") {
    if (level === "info" && !settings?.debug) return;
    send({ cmd: "log", event, details, level }).catch(() => {});
  }
  const mb = (bytes) => `${Math.max(1, Math.round(bytes / 1e6))} MB`;
  const langName = (code) => languages.find((l) => l.code === code)?.name || code;
  const canTranslateFrom = (l) => l.code === PIVOT || !!l.toEnglish;
  const canTranslateTo = (l) => l.code === PIVOT || !!l.fromEnglish;

  /** Up to `max` characters of the email's text, without laying out the page. */
  function sampleText(max) {
    const body = document.body;
    if (!body) return "";
    const skip = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
    let out = "";
    // Text nodes in document order (like a text-only TreeWalker); a Thunderbird
    // header block is passed over whole instead of being checked per text node.
    let n = body.firstChild;
    while (n && out.length < max) {
      let enter = true;
      if (n.nodeType === Node.ELEMENT_NODE) {
        if (n.matches(TB_HEADERS)) enter = false;
      } else if (n.nodeType === Node.TEXT_NODE && !skip.has(n.parentNode?.nodeName?.toUpperCase())) {
        const t = n.data.slice(0, max + 64).trim();
        if (t) out += (out ? " " : "") + t;
      }
      if (enter && n.firstChild) {
        n = n.firstChild;
        continue;
      }
      while (n && n !== body && !n.nextSibling) n = n.parentNode;
      n = n && n !== body ? n.nextSibling : null;
    }
    return out.slice(0, max);
  }

  /** Visible or hidden OpenPGP armor anywhere in the email. */
  const hasPgpArmor = () => !!document.body && PGP_ARMOR.test(document.body.textContent || "");

  /** Too big to translate? Checked before anything is copied. */
  function tooLarge() {
    // One pass over elements and text, counting text and attribute sizes,
    // stopping as soon as a limit is passed (no copy of the email is made).
    let elements = 0;
    let chars = 0;
    const walker = document.createTreeWalker(document.body, 5 /* SHOW_ELEMENT | SHOW_TEXT */);
    while (walker.nextNode()) {
      const n = walker.currentNode;
      if (n.nodeType === 1) {
        elements++;
        for (const a of n.attributes) chars += a.name.length + a.value.length;
      } else {
        chars += n.data.length;
      }
      if (elements > MAX_ELEMENTS || chars > MAX_TEXT_CHARS) {
        dlog("too-large", { elements, chars }, "warn");
        return true;
      }
    }
    return false;
  }

  async function detectLanguage() {
    const text = sampleText(4000);
    if (text.length < 20) {
      dlog("detect-skipped", { chars: text.length, reason: "too little text" });
      return null;
    }
    try {
      const result = await browser.i18n.detectLanguage(text);
      const top = result?.languages?.[0];
      dlog("detect", { chars: text.length, raw: top?.language || null, percent: top?.percentage ?? null, reliable: !!result?.isReliable });
      if (!top || top.language === "und") return null;
      // Most of the text in this language: emails often mix in some English (footers, quotes).
      detectedConfident = !!result.isReliable && (top.percentage ?? 0) >= AUTO_MIN_PERCENT;
      return normalizeLang(top.language);
    } catch (error) {
      dlog("detect-failed", { error: error.message }, "warn");
      return null;
    }
  }

  // ---------- snapshot / restore ----------

  function snapshot() {
    const frag = document.createDocumentFragment();
    for (const n of document.body.childNodes) if (n !== host) frag.appendChild(n.cloneNode(true));
    return frag;
  }

  function restore(frag) {
    for (const n of [...document.body.childNodes]) if (n !== host) n.remove();
    document.body.appendChild(frag.cloneNode(true));
    if (host) document.body.prepend(host);
  }

  // ---------- finding text to translate ----------

  /** Marked "don't translate": translate="no" (any letter case, as in HTML) or class notranslate. */
  const isNoTranslate = (el) => (el.getAttribute("translate") || "").toLowerCase() === "no" || el.classList.contains("notranslate");

  function isSkipped(el) {
    if (el === host) return true;
    if (SKIP_TAGS.has(el.tagName.toUpperCase())) return true;
    if (isNoTranslate(el)) return true;
    if (el.matches(TB_HEADERS)) return true;
    return getComputedStyle(el).display === "none";
  }

  /** Inline, with no block element inside. `hasBlock`: elements known to contain one. */
  function isInline(el, hasBlock) {
    if (el.tagName.toUpperCase() === "BR") return true;
    return getComputedStyle(el).display.startsWith("inline") && !(hasBlock ? hasBlock.has(el) : el.querySelector(BLOCK_SELECTOR));
  }

  /** Every element that has one of `selector` inside it, found in one pass. */
  function ancestorsOf(root, selector, keep = () => true) {
    const marked = new Set();
    for (const found of root.querySelectorAll(selector)) {
      if (!keep(found)) continue;
      for (let a = found.parentElement; a && a !== root && !marked.has(a); a = a.parentElement) marked.add(a);
    }
    return marked;
  }

  // Only text with letters is translated. Lines like "-----", "=====",
  // dates or amounts are left exactly as they are (the engine
  // tends to change them).
  const LETTER = /\p{L}/u;
  // Amounts like "10 €" or "5 kg": one short line, a number and at most 3 letters.
  const isAmount = (text) => text.length <= 40 && !text.includes("\n") && /\d/.test(text) && text.replace(/[^\p{L}]/gu, "").length <= 3;
  const hasText = (nodes) => {
    const text = nodes.map((n) => n.textContent || "").join("");
    return LETTER.test(text) && !isAmount(text);
  };

  // A separator: the same symbol 3+ times ("-----", "=====", "_____", "***").
  const SEPARATOR = /([-=_*~#+|\\/─━═•·–—])\1{2,}/u;
  const SEPARATOR_ALL = new RegExp(SEPARATOR.source, "gu");
  // Plain-text layout: a gap of 2+ spaces between words (table columns) ...
  const GAP_ALL = /(?<=\S)[ \t]{2,}(?=\S)/g;
  // ... and lines that are laid out (indented, or with column gaps).
  const LAYOUT_LINE = /^[ \t]{2,}\S|\S[ \t]{2,}\S/;

  const rangesOf = (text, re) => [...text.matchAll(re)].map((m) => [m.index, m.index + m[0].length]);

  /** Line breaks around laid-out lines, so each such line is translated on its own. */
  function layoutLineBreaks(text) {
    const ranges = [];
    let start = 0;
    for (const line of text.split("\n")) {
      const end = start + line.length;
      if (LAYOUT_LINE.test(line)) {
        if (start > 0) ranges.push([start - 1, start]);
        if (end < text.length) ranges.push([end, end + 1]);
      }
      start = end + 1;
    }
    return ranges;
  }

  /**
   * Cuts pieces out of a text node: they stay in place, untranslated (null =
   * break), so separators, column gaps and line breaks are never changed.
   */
  function cutOut(textNode, ranges) {
    const sorted = [...new Map(ranges.map((r) => [r[0], r])).values()].sort((a, b) => a[0] - b[0]);
    const parts = [];
    let node = textNode;
    let offset = 0;
    for (const [s, e] of sorted) {
      if (s < offset) continue; // overlaps a piece already cut
      if (s > offset) {
        const rest = node.splitText(s - offset);
        parts.push(node);
        node = rest;
        offset = s;
      }
      parts.push(null);
      if (e - offset >= node.data.length) return parts;
      node = node.splitText(e - offset);
      offset = e;
    }
    parts.push(node);
    return parts;
  }

  // More layout cuts than this in one text node is not a real table or list;
  // such a node is kept as one piece.
  const MAX_LAYOUT_CUTS = 10000;
  // One budget for the whole email, so splitting can't be multiplied over many
  // blocks or text nodes: at most this many cuts (blank lines and layout
  // together) and this many pieces. Past it, text stays as it is and the email
  // is shown as partly translated.
  const MAX_EMAIL_CUTS = 40000;
  const MAX_EMAIL_PIECES = 20000;

  /** Text past the budget: stays as it is, untranslated (null = a break), and is counted. */
  function leaveOut(textNode, budget) {
    budget.limited = true;
    if (hasText([textNode])) budget.skipped++;
    return null;
  }

  function splitLayout(textNode, pre, budget) {
    const t = textNode.data;
    const ranges = rangesOf(t, SEPARATOR_ALL);
    if (pre) {
      for (const r of rangesOf(t, GAP_ALL)) ranges.push(r);
      for (const r of layoutLineBreaks(t)) ranges.push(r);
    }
    if (ranges.length > MAX_LAYOUT_CUTS || ranges.length > budget.cuts) {
      // Sent whole, the engine could change the layout it holds: left as it is
      // (a break, so it joins no piece) and counted as untranslated.
      dlog("layout-cuts-limited", { cuts: ranges.length }, "warn");
      return [leaveOut(textNode, budget)];
    }
    budget.cuts -= ranges.length;
    return ranges.length ? cutOut(textNode, ranges) : [textNode];
  }

  // A link whose text is an address (Thunderbird's own links in plain text, or a
  // URL / email address as link text) is kept exactly as shown: if the engine
  // changed that text, the link would show a different address than it opens.
  // Every check runs in time proportional to the text (link text comes from the
  // email, and a pattern that backtracks could freeze the message view).
  const URL_TEXT = /^(?:[a-z][a-z0-9+.-]*:\S+|www\.\S+)$/i;
  const EMAIL_TEXT = /^[^\s@<>]+@([^\s@<>]+)$/;
  const isAddressText = (t) => {
    if (URL_TEXT.test(t)) return true;
    const domain = EMAIL_TEXT.exec(t)?.[1];
    return !!domain && domain.slice(1, -1).includes("."); // a dot inside the domain part
  };
  const isAddressLink = (el) =>
    el.localName === "a" && (/\bmoz-txt-link-/.test(el.getAttribute("class") || "") || isAddressText((el.textContent || "").trim().replace(/^"(.*)"$/, "$1")));

  // Inline elements that must reach the screen exactly as they are: links that
  // show an address, Thunderbird's header blocks, text marked "don't translate",
  // code and form fields. They're never sent to the engine; an inline element
  // that contains one is split around it.
  const KEEP_INLINE_TAGS = new Set(["CODE", "KBD", "SAMP", "VAR", "TEXTAREA", "SELECT", "OPTION", "BUTTON", "INPUT", "SCRIPT", "STYLE", "TEMPLATE"]);
  const PROTECTED_SELECTOR = `a, ${TB_HEADERS}, [translate], .notranslate, code, kbd, samp, var, textarea, select, option, button, input, script, style, template`;
  const isProtected = (el) =>
    isAddressLink(el) || el.matches(TB_HEADERS) || isNoTranslate(el) || KEEP_INLINE_TAGS.has(el.tagName.toUpperCase());

  /** An inline element that is only a separator, like <span>-----</span>. */
  const isSeparatorElement = (el) => {
    const t = el.textContent || "";
    return !LETTER.test(t) && SEPARATOR.test(t);
  };

  const isPre = (el) => getComputedStyle(el).whiteSpace?.startsWith("pre");

  /** Splits text nodes of preformatted (plain-text) mail at blank lines. */
  function splitAtBlankLines(textNode, budget) {
    const parts = [];
    let node = textNode;
    for (;;) {
      const m = /\n[ \t]*\n\s*/.exec(node.data);
      if (!m || m.index === 0 && m[0].length === node.data.length) {
        parts.push(node);
        break;
      }
      if (budget.cuts <= 0) {
        parts.push(leaveOut(node, budget)); // the rest keeps its paragraphs, untranslated
        break;
      }
      budget.cuts--;
      if (m.index > 0) {
        const rest = node.splitText(m.index);
        parts.push(node);
        node = rest;
      }
      const after = node.splitText(m[0].length);
      parts.push(null); // a paragraph break
      node = after;
      if (!node.data) break;
    }
    return parts;
  }

  /** Returns elements whose innerHTML is one unit to translate. */
  function collectUnits(root) {
    const units = [];
    const stats = { deepSkipped: 0, bigSkipped: 0, budgetSkipped: 0 };
    const budget = { cuts: MAX_EMAIL_CUTS, limited: false, skipped: 0 };
    // The whole email marked "don't translate" (on its body or html element).
    for (let a = root; a; a = a.parentElement) {
      if (isNoTranslate(a)) return { units: [], lens: [], skipped: 0, marked: true };
    }
    // Found once for the whole email, not again for every element.
    const protectedCache = new Map();
    const prot = (el) => {
      let v = protectedCache.get(el);
      if (v === undefined) protectedCache.set(el, (v = isProtected(el)));
      return v;
    };
    const hasProtected = ancestorsOf(root, PROTECTED_SELECTOR, prot);
    const hasBlock = ancestorsOf(root, BLOCK_SELECTOR);
    // Elements with something nested deeper than MAX_DEPTH inside: walked into
    // (not sent whole), so the deep part is left out the same way for inline
    // and block layout.
    const depthOf = new Map();
    const hasDeep = ancestorsOf(root, "*", (el) => {
      const d = (el.parentElement === root ? 0 : depthOf.get(el.parentElement) ?? 0) + 1;
      depthOf.set(el, d);
      return d > MAX_DEPTH;
    });
    const walk = (el, depth) => {
      // Protected parts are never sent, whatever their layout (inline or block).
      if (el !== root && (isSkipped(el) || prot(el))) return;
      if (depth > MAX_DEPTH) {
        stats.deepSkipped++;
        return;
      }
      const pre = isPre(el);
      let children = [...el.childNodes];
      if (pre) {
        children = children.flatMap((c) => (c.nodeType === Node.TEXT_NODE ? splitAtBlankLines(c, budget) : [c]));
      }
      children = children.flatMap((c) => (c?.nodeType === Node.TEXT_NODE ? splitLayout(c, pre, budget) : [c]));
      let run = [];
      const flush = () => {
        if (hasText(run) && units.length >= MAX_EMAIL_PIECES) {
          stats.budgetSkipped++; // left untranslated
        } else if (hasText(run)) {
          if (run.length === children.length && el !== root && !pre) {
            units.push(el);
          } else {
            const span = document.createElement("span");
            span.setAttribute("data-omt-run", "");
            run[0].before(span);
            for (const n of run) span.appendChild(n);
            units.push(span);
          }
        }
        run = [];
      };
      for (const child of children) {
        if (child === null) {
          flush();
        } else if (child.nodeType === Node.TEXT_NODE) {
          run.push(child);
        } else if (child.nodeType === Node.ELEMENT_NODE) {
          if (child === host) {
            flush();
          } else if (prot(child)) {
            flush(); // left untranslated
          } else if (depth + 1 > MAX_DEPTH || hasDeep.has(child)) {
            flush();
            walk(child, depth + 1); // counted as too deep where the limit is passed
          } else if (hasProtected.has(child)) {
            // Walked into before reading its whole text: it holds a protected part,
            // so it isn't a plain separator line either.
            flush(); // translated around the protected part
            walk(child, depth + 1);
          } else if (isInline(child, hasBlock) && isSeparatorElement(child)) {
            flush(); // left untranslated
          } else if (isInline(child, hasBlock)) {
            run.push(child);
          } else {
            flush();
            walk(child, depth + 1);
          }
        }
      }
      flush();
    };
    walk(root, 0);
    // Each piece's HTML size is measured once, here, and reused later.
    const kept = [];
    const lens = [];
    for (const u of units) {
      const len = u.innerHTML.length;
      if (len > MAX_UNIT_CHARS) {
        stats.bigSkipped++;
        continue;
      }
      kept.push(u);
      lens.push(len);
    }
    if (stats.deepSkipped || stats.bigSkipped || stats.budgetSkipped || budget.limited) {
      dlog("units-limited", { ...stats, cutsLimited: budget.limited, cutsSkipped: budget.skipped }, "warn");
    }
    return { units: kept, lens, skipped: stats.deepSkipped + stats.bigSkipped + stats.budgetSkipped + budget.skipped };
  }

  /** Tag + attributes, used to check that the engine only reuses tags from the original. */
  function signature(el) {
    // JSON keeps names and values apart, so no value can pose as another attribute.
    const attrs = [...el.attributes].map((a) => [a.name, a.value]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return JSON.stringify([el.tagName, attrs]);
  }


  /**
   * Parses translated HTML without running anything. Every element must be an
   * exact copy of a tag from the original text (the engine only moves tags);
   * anything else is unwrapped to plain text. Scripts, event handlers and
   * javascript: links are always removed.
   */
  function sanitize(html, allowed, resources, maxElements = Infinity) {
    // Parsed in a separate, inert document (nothing in it runs or loads), the
    // same way Thunderbird parses the email itself.
    const parsed = new DOMParser().parseFromString(`<!doctype html><html><body>${html}</body></html>`, "text/html").body;
    let unwrapped = 0;
    // The engine only moves the original's tags; far more elements means broken output.
    const elements = [...parsed.querySelectorAll("*")];
    if (elements.length > maxElements) throw new Error("too many elements in the translation");
    for (const el of elements) {
      const tag = el.tagName.toUpperCase();
      if (["SCRIPT", "IFRAME", "OBJECT", "EMBED", "LINK", "META", "BASE", "FORM", "STYLE", "TEMPLATE"].includes(tag)) {
        el.remove();
        continue;
      }
      if (!allowed.has(signature(el))) {
        while (el.firstChild) el.parentNode.insertBefore(el.firstChild, el);
        el.remove();
        unwrapped++;
        continue;
      }
      for (const attr of [...el.attributes]) {
        const name = attr.name.toLowerCase();
        // Never insert a reference that could load something the original didn't have.
        if (RESOURCE_ATTRS.includes(name) && resources && !resources.has(`${name}:${attr.value}`)) {
          el.removeAttribute(attr.name);
          continue;
        }
        if (name.startsWith("on")) el.removeAttribute(attr.name);
        else if (["href", "src", "xlink:href", "action", "formaction"].includes(name) && isUnsafeUrl(name, el, attr.value)) {
          el.removeAttribute(attr.name);
        }
      }
    }
    if (unwrapped) dlog("sanitize-unwrapped", { count: unwrapped }, "warn");
    const out = document.createDocumentFragment();
    while (parsed.firstChild) out.appendChild(parsed.firstChild);
    return out;
  }

  /**
   * The cleaned translation for one piece, or null to keep the original text:
   * output far longer than its source, or with far more elements, means a broken
   * engine, and a piece that can't be cleaned is never shown.
   */
  function translatedFragment(html, allowed, sourceLen, sourceElements) {
    if (typeof html !== "string" || html.length > sourceLen * 4 + 2000) {
      dlog("unit-output-rejected", { cause: "too-large" }, "warn");
      return null;
    }
    try {
      return sanitize(html, allowed, originalResources, sourceElements * 2 + 20);
    } catch (error) {
      dlog("unit-output-rejected", { cause: /too many elements/.test(error.message) ? "too-many-elements" : "sanitize-failed" }, "warn");
      return null;
    }
  }

  /** Everything in the message that can load something, as "attr:value" strings. */
  function resourceSet(root) {
    const set = new Set();
    for (const el of root.querySelectorAll("*")) {
      if (el === host) continue;
      for (const name of RESOURCE_ATTRS) {
        const v = el.getAttribute(name);
        if (v != null) set.add(`${name}:${v}`);
      }
    }
    return set;
  }

  /**
   * Check and fix: after translating, nothing may load that the original email
   * didn't already reference. Thunderbird's remote-content setting still
   * decides whether the original references load at all.
   */
  function auditResources(allowedSet) {
    let removed = 0;
    for (const el of document.body.querySelectorAll("*")) {
      if (el === host) continue;
      for (const name of RESOURCE_ATTRS) {
        const v = el.getAttribute(name);
        if (v != null && !allowedSet.has(`${name}:${v}`)) {
          el.removeAttribute(name);
          removed++;
        }
      }
    }
    if (removed) dlog("resource-check-fixed", { removed }, "warn");
    else dlog("resource-check-ok", {});
    return removed;
  }

  // ---------- the bar ----------

  const STYLE = `
    :host { all: initial; display: block; margin: 0 0 12px 0; }
    .bar { font: 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; color: #1c1b22;
      background: #eef4ff; border: 1px solid #c7d7f5; border-radius: 8px; padding: 8px 10px;
      display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .bar.warn { background: #fff4e5; border-color: #f2c88f; }
    .bar.err { background: #fdecec; border-color: #f1b3b3; }
    .msg { flex: 1 1 220px; }
    select, button { font: inherit; border-radius: 6px; padding: 3px 8px; border: 1px solid #a9b4c8;
      background: #fff; color: inherit; }
    button { cursor: pointer; }
    button.primary { background: #2a6fdb; border-color: #2a6fdb; color: #fff; }
    button.link { border: none; background: none; padding: 3px 4px; color: #2a6fdb; }
    button.close { border: none; background: none; font-size: 16px; line-height: 1; padding: 2px 6px; color: #5b5b66; }
    .progress { flex-basis: 100%; height: 4px; background: #d5e0f5; border-radius: 2px; overflow: hidden; }
    .progress > div { height: 100%; width: 0; background: #2a6fdb; transition: width .2s; }
    [hidden] { display: none !important; }
    @media (prefers-color-scheme: dark) {
      .bar { color: #fbfbfe; background: #1f2a3d; border-color: #34496e; }
      .bar.warn { background: #3a2c17; border-color: #6e5229; }
      .bar.err { background: #3d1f1f; border-color: #6e3434; }
      select, button { background: #2b2a33; border-color: #52525e; }
      button.primary { background: #3b82f6; border-color: #3b82f6; }
      button.link { color: #8ab4ff; }
      button.close { color: #bfbfc9; }
      .progress { background: #34496e; }
      .progress > div { background: #3b82f6; }
    }`;

  function buildBar() {
    // A custom element with inline !important styles: the email's own CSS
    // (e.g. "div { display: none !important }") can't hide or shrink the bar.
    host = document.createElement("omt-translate-bar");
    host.setAttribute("data-omt-host", "");
    // Best effort against "omt-translate-bar::before { content: 'Click here…' }":
    // a high-specificity rule with a random id hides any extra CSS content.
    const id = `omt-${Math.random().toString(36).slice(2, 10)}`;
    host.id = id;
    const guard = document.createElement("style");
    const sel = `#${id}`.repeat(6);
    guard.textContent = `${sel}::before, ${sel}::after, ${sel}::marker { content: none !important; display: none !important; }`;
    (document.head || document.documentElement).appendChild(guard);
    for (const [prop, value] of Object.entries({
      display: "block", visibility: "visible", opacity: "1", position: "relative", transform: "none",
      translate: "none", scale: "none", rotate: "none", left: "auto", top: "auto", right: "auto", bottom: "auto",
      float: "none", filter: "none", "clip-path": "none", clip: "auto", mask: "none", "pointer-events": "auto",
      "z-index": "2147483647", width: "auto", "min-width": "0", "max-width": "none", height: "auto",
      "min-height": "0", "max-height": "none", overflow: "visible", margin: "0 0 12px 0", padding: "0",
      contain: "none", "content-visibility": "visible",
    })) host.style.setProperty(prop, value, "important");
    const shadow = host.attachShadow({ mode: "closed" });
    // Fixed markup only; the CSS goes in as text (nothing from the email is inserted).
    shadow.innerHTML = `
      <div class="bar" role="region" aria-label="Translation">
        <span class="msg"></span>
        <select class="from" aria-label="Translate from"></select>
        <span class="arrow" aria-hidden="true">→</span>
        <select class="to" aria-label="Translate to"></select>
        <button class="primary go"></button>
        <button class="alt"></button>
        <button class="link never"></button>
        <button class="link upd"></button>
        <button class="link later"></button>
        <button class="link settings" title="Language packs and settings">Settings</button>
        <button class="close" title="Close" aria-label="Close">×</button>
        <div class="progress" hidden><div></div></div>
      </div>`;
    const style = document.createElement("style");
    style.textContent = STYLE;
    shadow.prepend(style);
    const $ = (s) => shadow.querySelector(s);
    ui = {
      bar: $(".bar"), msg: $(".msg"), from: $(".from"), to: $(".to"), arrow: $(".arrow"),
      go: $(".go"), alt: $(".alt"), never: $(".never"), upd: $(".upd"), later: $(".later"), settings: $(".settings"), close: $(".close"),
      progress: $(".progress"), progressFill: $(".progress > div"),
    };

    const fill = (select, filter) => {
      select.replaceChildren(
        ...languages.filter(filter).map((l) => new Option(l.name, l.code))
      );
    };
    fill(ui.from, canTranslateFrom);
    fill(ui.to, canTranslateTo);

    ui.close.onclick = () => {
      cancel();
      host.remove();
    };
    ui.settings.onclick = () => send({ cmd: "openOptions" });
    ui.to.onchange = () => {
      settings.targetLang = ui.to.value;
      send({ cmd: "setSettings", changes: { targetLang: ui.to.value } });
    };
    document.body.prepend(host);
  }

  /** view: {msg, tone, pickers, go/alt/never/upd/later: [label, fn], progress} */
  function render(view) {
    if (!host) buildBar();
    if (!host.isConnected) document.body.prepend(host);
    ui.bar.className = `bar ${view.tone || ""}`;
    ui.msg.textContent = view.msg;
    for (const el of [ui.from, ui.arrow, ui.to]) el.hidden = !view.pickers;
    for (const [btn, spec] of [[ui.go, view.go], [ui.alt, view.alt], [ui.never, view.never], [ui.upd, view.upd], [ui.later, view.later]]) {
      btn.hidden = !spec;
      if (spec) {
        btn.textContent = spec[0];
        btn.onclick = spec[1];
      }
    }
    ui.progress.hidden = view.progress == null;
    if (view.progress != null) ui.progressFill.style.width = `${Math.round(view.progress * 100)}%`;
  }

  function offer() {
    const from = ui?.from.value || detected || PIVOT;
    render({
      msg: detected && detected !== settings.targetLang
        ? `This message seems to be in ${langName(detected)}.`
        : "Translate this message:",
      pickers: true,
      go: ["Translate", () => start(ui.from.value, ui.to.value)],
      never: neverButton(),
    });
    selectIfPresent(ui.from, from);
    selectIfPresent(ui.to, settings.targetLang);
  }

  /** "Never translate German" — only for a detected language that isn't the target. */
  function neverButton() {
    if (!detected || detected === settings.targetLang) return null;
    return [`Never translate ${langName(detected)}`, async () => {
      const neverLangs = [...new Set([...(settings.neverLangs || []), detected])];
      settings.neverLangs = neverLangs;
      await send({ cmd: "setSettings", changes: { neverLangs } });
      dlog("never-added", { lang: detected });
      showOriginal();
      host?.remove();
    }];
  }

  function selectIfPresent(select, value) {
    if ([...select.options].some((o) => o.value === value)) select.value = value;
  }

  // ---------- translation flow ----------

  function cancel() {
    if (port) {
      port.disconnect();
      port = null;
    }
    if (showing === "translating" && original) {
      restore(original);
      showing = "original";
      report("original"); // the toolbar shows the real state
    }
  }

  // Step times of the current translation, for the debug log (ms since start).
  let times = {};
  const mark = (step) => {
    if (times.t0 != null && times[step] == null) times[step] = Math.round(performance.now() - times.t0);
  };

  function start(from, to) {
    times = { t0: performance.now() };
    cancel();
    dlog("start", { from, to });
    if (from === to) {
      render({ msg: "Pick two different languages.", tone: "warn", pickers: true, go: ["Translate", () => start(ui.from.value, ui.to.value)] });
      return;
    }
    const cacheKey = `${from}>${to}`;
    if (!original) {
      if (tooLarge()) return failed("This email is too large to translate.");
      original = snapshot();
    }

    if (translatedCache.has(cacheKey)) {
      restore(translatedCache.get(cacheKey));
      showTranslated(from, to);
      return;
    }

    // Never translate an encrypted message that is not decrypted yet.
    if (hasPgpArmor()) {
      dlog("blocked-encrypted-text-visible", {}, "warn");
      showEncrypted();
      return;
    }

    port = browser.runtime.connect({ name: "omt-session" });
    const myPort = port;
    myPort.onMessage.addListener((m) => {
      if (port !== myPort) return;
      onPortMessage(m, from, to);
    });
    myPort.onDisconnect.addListener(() => {
      if (port === myPort) {
        port = null;
        dlog("port-disconnected", { showing, error: browser.runtime.lastError?.message || null }, "warn");
        if (showing === "translating") failed("The translator stopped unexpectedly. Try again.");
      }
    });
    render({ msg: "Translating…", progress: 0, alt: ["Cancel", () => { cancel(); offer(); }] });
    myPort.postMessage({ cmd: "prepare", from, to });
  }

  let units = [];
  let unitSigs = [];
  let unitLens = []; // HTML size of each piece, measured once
  let unitCounts = []; // number of elements in each piece, counted once
  let refusedUnits = 0; // pieces whose engine output was refused (original text kept)
  let skippedParts = 0; // text left out when preparing (too large, too deep, over the budget)
  let markedNoTranslate = false; // the whole email is marked "don't translate"
  let batchStart = 0;
  let batchEnd = 0;
  let originalResources = null;

  function onPortMessage(m, from, to) {
    if (m.cmd !== "unit" && m.cmd !== "progress") {
      dlog(`bg:${m.cmd}`, {
        encrypted: m.encrypted, unverified: m.unverified, missing: m.missing?.map((x) => x.key), unsupported: m.unsupported, message: m.message,
      });
    }
    switch (m.cmd) {
      case "prepared":
        mark("checked");
        if (m.encrypted) return showEncrypted();
        if (m.unverified) return showUnverified();
        if (m.unsupported) return failed(`No offline language pack exists for ${m.unsupported}.`);
        if (m.missing.length) {
          const total = m.missing.reduce((n, x) => n + x.bytes, 0);
          const names = describe(from, to);
          render({
            msg: `${names} needs a language pack (${mb(total)}). It is downloaded once from Mozilla, then works offline.`,
            pickers: true,
            go: ["Download and translate", () => {
              render({ msg: "Downloading language pack…", progress: 0 });
              port?.postMessage({ cmd: "download", keys: m.missing.map((x) => x.key) });
            }],
            alt: ["Cancel", () => { cancel(); offer(); }],
          });
          return;
        }
        return translateNow(from, to);
      case "progress":
        render({ msg: `Downloading language pack… ${mb(m.loaded)} of ${mb(m.total)}`, progress: m.loaded / m.total });
        return;
      case "downloaded":
        return translateNow(from, to);
      case "loading":
        render({ msg: "Translating…", progress: 0, alt: ["Cancel", () => { cancel(); offer(); }] });
        return;
      case "unit": {
        const i = Number.isInteger(m.i) && m.i >= 0 ? batchStart + m.i : -1;
        const el = units[i];
        if (i === batchStart) mark("firstText");
        if (el?.isConnected && i < batchEnd) {
          const fragment = translatedFragment(m.html, unitSigs[i], unitLens[i], unitCounts[i]);
          if (fragment) {
            el.replaceChildren(fragment);
            keepColumn(i);
          } else refusedUnits++;
        } else dlog("unit-target-gone", { i }, "warn");
        render({
          msg: `Translating… ${i + 1} of ${units.length}`,
          progress: (i + 1) / units.length,
          alt: ["Show original", () => { cancel(); offer(); }],
        });
        return;
      }
      case "done":
        if (!units.length) {
          return failed(markedNoTranslate ? "This email is marked not to be translated."
            : skippedParts ? "This email is too large to translate." : "There is no text to translate in this message.");
        }
        mark("done");
        {
          const { t0, ...steps } = times;
          dlog("timing", { ...steps, units: units.length });
        }
        port?.disconnect();
        port = null;
        auditResources(originalResources);
        if (batchEnd < units.length) return showPartial(from, to);
        if (refusedUnits || skippedParts) {
          // Not cached: part of the email is still in the original language.
          dlog("result-partial", { refused: refusedUnits, skipped: skippedParts });
          return showTranslated(from, to, untranslatedNote(), "partial");
        }
        if (translatedCache.size >= MAX_CACHED) translatedCache.delete(translatedCache.keys().next().value);
        translatedCache.set(`${from}>${to}`, snapshot());
        showTranslated(from, to);
        return;
      case "error":
        return failed(m.message);
    }
  }

  let unitColumns = [];

  /**
   * Plain-text tables: a cell followed by a gap of spaces. Remembers the cell's
   * width so the gap can be resized after translating and the next column
   * still starts where it did.
   */
  function columnOf(unit) {
    const gap = unit.nextSibling;
    const text = unit.textContent;
    if (!unit.hasAttribute("data-omt-run") || text.includes("\n")) return null;
    if (gap?.nodeType !== Node.TEXT_NODE || !/^ {2,}$/.test(gap.data)) return null;
    return { width: text.length, gap, gapWidth: gap.data.length };
  }

  function keepColumn(i) {
    const c = unitColumns[i];
    if (!c || !c.gap.isConnected || units[i].nextSibling !== c.gap) return;
    const text = units[i].textContent;
    if (text.includes("\n")) return;
    // Longer translations shrink the gap (at least one space), shorter ones widen it.
    c.gap.data = " ".repeat(Math.max(1, c.gapWidth - (text.length - c.width)));
  }

  function translateNow(from, to) {
    restore(original);
    if (tooLarge()) return failed("This email is too large to translate.");
    originalResources = resourceSet(document.body);
    refusedUnits = 0;
    try {
      let marked;
      ({ units, lens: unitLens, skipped: skippedParts, marked } = collectUnits(document.body));
      markedNoTranslate = !!marked;
      unitSigs = [];
      unitCounts = [];
      for (const u of units) {
        const els = u.querySelectorAll("*");
        unitCounts.push(els.length);
        unitSigs.push(new Set([...els].map(signature)));
      }
      unitColumns = units.map(columnOf);
    } catch (error) {
      dlog("prepare-failed", { error: error.message }, "error");
      units = [];
      return failed("This email couldn't be prepared for translation.");
    }
    dlog("units", { count: units.length, chars: unitLens.reduce((n, len) => n + len, 0) });
    // Even with no text, the background answers: an encrypted email is reported as such.
    batchEnd = 0;
    sendBatch(from, to);
  }

  /** Sends the next part (up to BATCH_CHARS) of the email to the translator. */
  function sendBatch(from, to) {
    batchStart = batchEnd;
    let chars = 0;
    let end = batchStart;
    while (end < units.length && end - batchStart < BATCH_UNITS &&
      (end === batchStart || chars + unitLens[end] <= BATCH_CHARS)) {
      chars += unitLens[end];
      end++;
    }
    batchEnd = end;
    showing = "translating";
    report("translating", from, to);
    dlog("batch", { from: batchStart, to: batchEnd, of: units.length, chars });
    mark("textReady");
    // excluded: nothing to send, yet the email shows readable text (marked "don't
    // translate", protected or too large). An encrypted email Thunderbird couldn't
    // decrypt shows none. Thunderbird's own header block doesn't count.
    port?.postMessage({
      cmd: "translate", from, to, units: units.slice(batchStart, batchEnd).map((u) => u.innerHTML),
      excluded: !units.length && LETTER.test(sampleText(2000)),
    });
  }

  /** Says how much of the email stayed in the original language. */
  function untranslatedNote() {
    const n = refusedUnits + skippedParts;
    return `${n === 1 ? "One part" : `${n} parts`} couldn't be translated and ${n === 1 ? "is" : "are"} shown in the original language.`;
  }

  /** A long email: the first parts are translated, more on request. */
  function showPartial(from, to) {
    showing = "translated";
    report("partial", from, to);
    const done = Math.round((batchEnd / units.length) * 100);
    const refused = refusedUnits || skippedParts ? ` ${untranslatedNote()}` : "";
    render({
      msg: `Long email: translated the first ${done}%.${refused}`,
      go: ["Translate more", () => continueTranslating(from, to)],
      alt: ["Show original", showOriginal],
    });
  }

  function continueTranslating(from, to) {
    port = browser.runtime.connect({ name: "omt-session" });
    const myPort = port;
    myPort.onMessage.addListener((m) => {
      if (port !== myPort) return;
      if (m.cmd === "prepared") {
        if (m.encrypted) return showEncrypted();
        if (m.unverified) return showUnverified();
        if (m.unsupported || m.missing?.length) return failed("Please check the language first.");
        return sendBatch(from, to);
      }
      onPortMessage(m, from, to);
    });
    myPort.onDisconnect.addListener(() => {
      if (port === myPort) {
        port = null;
        if (showing === "translating") failed("The translator stopped unexpectedly. Try again.");
      }
    });
    render({ msg: "Translating…", progress: batchEnd / units.length });
    myPort.postMessage({ cmd: "prepare", from, to });
  }

  function describe(from, to) {
    return `${langName(from)} → ${langName(to)}`;
  }

  /** Installed packs used for from -> to that have a newer version (and weren't put off with "Later"). */
  function updatesFor(from, to) {
    const dirs = [];
    if (from !== PIVOT) dirs.push(languages.find((l) => l.code === from)?.toEnglish);
    if (to !== PIVOT) dirs.push(languages.find((l) => l.code === to)?.fromEnglish);
    return dirs.filter((d) => d?.installed && d.updateAvailable && dismissedUpdates[d.key] !== d.availableVersion);
  }

  let shownResult = null; // the translation on screen: { from, to, note, state }

  function showTranslated(from, to, note = "", state = "translated") {
    showing = "translated";
    shownResult = { from, to, note, state };
    report(state, from, to);
    const updates = note ? [] : updatesFor(from, to);
    const keys = updates.map((d) => d.key);
    const base = `Translated from ${langName(from)} to ${langName(to)} on this computer.`;
    render({
      msg: note ? `${base} ${note}`
        : updates.length ? `${base} A newer language pack is available (${mb(updates.reduce((n, d) => n + d.bytes, 0))}).` : base,
      go: ["Show original", showOriginal],
      alt: ["Change languages", () => { showOriginal(); offer(); }],
      never: from === detected ? neverButton() : null,
      upd: updates.length ? ["Update language pack", () => updatePacks(from, to, keys)] : null,
      later: updates.length ? ["Later", () => {
        for (const d of updates) dismissedUpdates[d.key] = d.availableVersion;
        send({ cmd: "dismissUpdates", keys }).catch(() => {});
        dlog("update-later", { keys });
        showTranslated(from, to);
      }] : null,
    });
  }

  async function updatePacks(from, to, keys) {
    const startedFrom = shownResult;
    dlog("update-start", { keys });
    render({ msg: "Updating the language pack from Mozilla…" });
    let note;
    try {
      const res = await send({ cmd: "updatePacks", keys });
      for (const l of languages) {
        for (const d of [l.toEnglish, l.fromEnglish]) if (d && res?.updated?.includes(d.key)) d.updateAvailable = false;
      }
      note = "Language pack updated.";
    } catch (error) {
      dlog("update-failed", { error: error.message }, "warn");
      note = "Couldn't update the language pack. Try again later.";
    }
    // Only if the same translation is still on screen; its full or partial status is kept.
    if (showing !== "translated" || !startedFrom || shownResult !== startedFrom) {
      dlog("update-result-ignored", {});
      return;
    }
    const keep = startedFrom.state === "partial" && startedFrom.note ? `${startedFrom.note} ` : "";
    showTranslated(startedFrom.from, startedFrom.to, keep + note, startedFrom.state);
  }

  function showOriginal() {
    shownResult = null;
    cancel();
    if (original) restore(original);
    showing = "original";
    report("original");
    offer();
  }

  function showEncrypted() {
    cancel();
    report("encrypted");
    render({
      msg: "This message is encrypted and not decrypted yet. Open it with your key unlocked, then translate.",
      tone: "warn",
    });
  }

  function showUnverified() {
    cancel();
    report("unverified");
    dlog("blocked-unverified", {}, "warn");
    render({
      msg: "Can't confirm this email was decrypted, so it won't be translated.",
      tone: "warn",
    });
  }

  function failed(message) {
    dlog("failed", { message }, "error");
    cancel();
    if (original) restore(original);
    showing = "original";
    report("original");
    render({
      msg: message,
      tone: "err",
      pickers: true,
      go: ["Try again", () => start(ui.from.value, ui.to.value)],
    });
  }

  // ---------- startup ----------

  async function loadLanguages() {
    const res = await send({ cmd: "listLanguages" });
    languages = res.languages;
    dismissedUpdates = res.dismissedUpdates && typeof res.dismissedUpdates === "object" ? res.dismissedUpdates : {};
  }

  async function toggle() {
    dlog("toggle", { showing, hasSettings: !!settings });
    if (!settings) await init(false);
    if (showing === "translated" || showing === "translating") return showOriginal();
    if (!languages.length) await loadLanguages();
    offer();
    const to = ui.to.value;
    const from = ui.from.value;
    if (from !== to) start(from, to);
  }

  async function init(autoOffer) {
    report("original"); // resets the toolbar badge for this newly shown email
    settings = await send({ cmd: "getSettings" });
    const never = settings.neverLangs || [];
    dlog("loaded", {
      autoOffer, offerBanner: settings.offerBanner, autoTranslate: settings.autoTranslate,
      target: settings.targetLang, never, hasBody: !!document.body,
    });
    detected = await detectLanguage();
    const skip = (reason) => dlog("no-offer", { reason, detected, target: settings.targetLang });
    if (!autoOffer) return;
    if (!settings.offerBanner && !settings.autoTranslate) return skip("offer and auto-translate are off");
    if (!detected) return skip("language not detected");
    if (detected === settings.targetLang) return skip("already in target language");
    if (never.includes(detected)) return skip("language is on the never-translate list");
    if (hasPgpArmor()) return skip("encrypted text visible");
    await loadLanguages();
    const lang = languages.find((l) => l.code === detected);
    const target = languages.find((l) => l.code === settings.targetLang);
    if (!lang || !canTranslateFrom(lang)) return skip("no pack exists for detected language");
    if (!target || !canTranslateTo(target)) return skip("no pack exists for target language");
    if (settings.autoTranslate && detectedConfident) {
      // Starts on its own. A missing language pack still asks before downloading.
      dlog("auto-translate", { detected, target: settings.targetLang });
      offer();
      start(detected, settings.targetLang);
      return;
    }
    if (settings.autoTranslate) dlog("auto-translate-skipped", { reason: "language detection not confident" });
    if (!settings.offerBanner) return skip("offer setting is off");
    dlog("offer", { detected, target: settings.targetLang });
    offer();
  }

  browser.runtime.onMessage.addListener((msg) => {
    if (msg?.cmd === "toggle") {
      toggle().catch((e) => {
        console.error("Offline Mail Translator:", e);
        dlog("toggle-error", { error: e.message, stack: (e.stack || "").split("\n").slice(0, 3).join(" | ") }, "error");
      });
      return undefined;
    }
    if (msg?.cmd === "ping") {
      return Promise.resolve({ ok: true, detected, state: showing });
    }
    return undefined;
  });

  init(true).catch((e) => {
    console.error("Offline Mail Translator:", e);
    dlog("init-error", { error: e.message, stack: (e.stack || "").split("\n").slice(0, 3).join(" | ") }, "error");
  });
})();
