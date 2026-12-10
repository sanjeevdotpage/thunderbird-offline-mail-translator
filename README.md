<img src="icon.svg" width="64" height="64" alt="Offline Mail Translator icon">

# Offline Mail Translator

A Thunderbird add-on that translates emails on your computer, using Mozilla's official offline translation engine (Bergamot, the one built into Firefox). Emails are never sent online.

Thunderbird has no built-in email translation yet ([bug 1823007](https://bugzilla.mozilla.org/show_bug.cgi?id=1823007), still a prototype).

> **Not an official Mozilla or Thunderbird product.** This is an independent add-on. It is not developed, endorsed or supported by Mozilla, MZLA Technologies or the Thunderbird project. It only uses Mozilla's openly published translation engine and language models. "Mozilla", "Firefox" and "Thunderbird" are trademarks of the Mozilla Foundation.

## What it does

- Adds a **Translate** button to the message toolbar.
- When an email is in another language, shows a bar offering to translate it.
- Translates in place and keeps the formatting. **Show original** switches back. Only the screen changes; the stored email never does.
- **Auto-translate** (off by default): translates by itself when the language is detected reliably. It skips your default language and the never-translate list, and asks before downloading a missing pack. The engine never loads at Thunderbird start, only when an email is translated.
- Long threads are translated top to bottom; quoted replies keep their nesting.
- Encrypted mail: translates what Thunderbird shows after decrypting. If it isn’t decrypted (e.g. the key is missing), it tells you and translates nothing.
- Language packs are downloaded once from Mozilla, checked with SHA-256, and saved in the add-on's own data (IndexedDB). After that it works offline.
- Translating between two non-English languages goes through English (e.g. German → English → French), like Firefox does.
- **Language packs are one-way.** Each language has two packs: *language → English* and *English → language*. Translating from the bar downloads only the direction it needs (e.g. German → English), so the settings page shows that language as **partly** installed, with "Only German → English installed". **Download** there adds the other direction. In the Version column, arrows mark the direction: **→ EN** is *language → English* and **EN →** is *English → language*. They're shown only when the two packs have different versions. A few languages exist in only one direction at Mozilla; these show "… only".
- **Layout is never changed, only words.** Separator lines (runs of the same symbol), amounts (a number with a short unit), text without letters, links that show an address (URLs, email addresses), and the spacing of plain-text tables stay exactly as they are. Only the email's content is translated, never Thunderbird's header block (Subject, From, Date, To). In plain-text emails each laid-out line is translated cell by cell, and column gaps are resized so the columns stay aligned. (Firefox's page translator has no such rules; they're needed for emails.)
- Language pack updates: checked about 1 minute after Thunderbird starts, then every 24 hours. It only reads Mozilla's public language list, and nothing about you is sent. If an installed pack has a newer version, the bar asks after translating (**Update language pack** / **Later**), and the settings page shows **Update all**. Nothing is downloaded without asking. **Later** skips that version; a still newer one is asked about again.

## Limitations of the translation

These come from Mozilla's language detection and language packs, not from the add-on:

- **Closely related languages can be confused.** Similar languages (e.g. Czech and Slovak) share many words, so an email can be detected as the wrong one, especially when it's short. You can pick the right language in the bar's "from" picker.
- **Detected once per email**, from its first 4,000 characters. A new reply in English above quoted replies in another language counts as English. Pick the language in the bar. See [Nuances.md](Nuances.md).
- **Single words and short text may not be translated, or may come out differently than expected.** A word on its own has little context, and names, product terms or words shared by both languages are often kept as they are. This is how Mozilla's language packs behave, the same as in Firefox.

## Not translated

- **Images and attachments.** Only the email's text is translated. There's no OCR, so text inside images (including scanned documents) stays as it is. Attachment files such as PDFs or documents aren't opened.
- **Thread summary view.** When you click a collapsed conversation (a line with ▸), Thunderbird shows a summary of its emails instead of one email. The add-on doesn't run there, so nothing is translated. Expand the conversation and open one email to translate it. The **Translate** button does nothing there.
- **The add-on's own wording.** The bar, its buttons and the settings page are in English, whatever language Thunderbird uses. Language names and the default "translate to" language do follow Thunderbird's language. Translating the add-on itself is a planned feature.

## Speed

Thunderbird doesn't give add-ons Firefox's fast built-in math for the engine, so the engine runs at about 3,500 characters per second on one CPU core. To keep it quick:

- Language packs are unpacked once, when downloaded, and saved unpacked. The engine starts in about 0.25 s. A language pack is loaded into memory only while translating. They use about 2.5× the disk space of the compressed download (de→en: 37 MB).
- Text goes to the engine in groups instead of piece by piece. The first group is small, so the top of the email appears first.
- Long emails (over about 3,000 characters) use up to 3 engine copies in parallel, at most half the CPU cores. The extra copies stop after 1 minute idle, and the main one after 5 minutes.

## Requirements

Thunderbird 140 or newer. Tested on Thunderbird **162.0**, **153.9.0esr**, **140.17.0esr** and **160.0** (macOS).

## Build the .xpi

```sh
mkdir -p dist
(cd src && zip -qr -X ../dist/offline-mail-translator.xpi . -x '.*')
zip -q -X dist/offline-mail-translator.xpi LICENSE THIRD-PARTY-LICENSES.md
```

Install it in Thunderbird: **Add-ons and Themes → ⚙ → Install Add-on From File**, then pick the `.xpi`.

Thunderbird-specific behaviour we ran into (and how each case is handled) is listed in [Nuances.md](Nuances.md).
Security reviews and the checks behind them are listed in [Security.md](Security.md).

## Safety

- **Encrypted mail (light check):** Thunderbird is asked whether the email is encrypted, without decrypting it again (re-decrypting takes ~0.4 s and freezes Thunderbird's window). Thunderbird only shows an encrypted email's text after decrypting it. Visible encrypted text (`-----BEGIN PGP MESSAGE-----`) blocks translation, and an encrypted email with no readable text is reported as not decrypted. Errors or unknown answers block translation. The check is tied to the exact email shown.
- **Remote content:** Thunderbird's own "remote content" setting decides what loads. Translated text may only reuse tags from the original, and a check after each translation removes anything that could load something new. Tested with a local test server: 0 loads when blocked (and loads when allowed, as a control).
- **Scripts in emails:** never run, before or after translating (tested with about 20 kinds of injected script; see [Security.md](Security.md)). Translated text drops event handlers and `javascript:` links.
- **Big emails:** translated in parts of 100,000 characters ("Translate more"). Very deep nesting (over 400 levels) is left as is. Each piece has a timeout; a stuck or crashed engine is stopped.
- **Log:** allowlist only. Our own step names, numbers, language codes and known messages. Everything else becomes `[redacted]`. See [Security.md](Security.md) for its known limits.
- **No remote code:** the engine is bundled. Scripts can only come from the add-on itself. Language packs are data: only from Mozilla's CDN, no redirects, size-capped while downloading, SHA-256 checked before and after unpacking, and unpacked into a fixed-size buffer. Saved unpacked packs are SHA-256 checked again each time they load.

- **Permissions:** `messagesModify` is required by Thunderbird for any script that runs in the message view (tested: without it the script is never injected, even when declared in the manifest). The add-on never changes, tags, moves or deletes messages or attachments.

## Where things come from

| What | Source |
|---|---|
| Engine (WASM) | Mozilla Remote Settings `translations-wasm-v2`, bundled in the add-on |
| Engine JS glue | Firefox source, `toolkit/components/translations/bergamot-translator/` |
| Language list | `firefox.settings.services.mozilla.com` … `translations-models-v2` |
| Language packs | `firefox-settings-attachments.cdn.mozilla.net` |
| zstd decoder | fzstd 0.1.1 (MIT) |

The engine is bundled rather than downloaded, because add-ons may not download and run code. Only the language packs (data) are downloaded. Exact sources and SHA-256 hashes of the bundled files: [VENDOR.md](VENDOR.md).

Only Mozilla's packs are used. LibreTranslate/Argos packs were compared: they need a second, heavier engine and bigger downloads, for only 3–4 extra languages.

## Layout

```
src/
  manifest.json
  background/   catalog, downloads, storage, engine manager
  worker/       translation worker + engine wrapper
  content/      translate bar and in-message translation
  options/      language packs and settings page
  vendor/       Mozilla engine, fzstd, licences
```

## How it was built

Built with the help of AI agents for coding, testing, test emails, security audits and documentation. The core decisions were made by me, the author: the architecture, the safety rules (what gets blocked, what gets logged, translations kept only while the email is open), the speed and storage trade-offs, and how each Thunderbird nuance is handled. Every change was reviewed and tested in Thunderbird (macOS).

- Thunderbird behaviour found along the way, and the decision on each case: [Nuances.md](Nuances.md)
- Security reviews, checks and accepted trade-offs: [Security.md](Security.md)
- Third-party code and licences: [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md)

## Contributing and maintenance

- **Issues are welcome.**
- **Offline only, by design.** The core of this add-on is offline translation on your own computer. Integrations with LLMs or online services (for translating, summarizing or anything else) won't be accepted.
- **Actively maintained.** I use Thunderbird daily. Unless this repository is marked deprecated or archived, it is maintained. Updates come when issues are found or features are added, so a quiet period doesn't mean it's abandoned.

## Licences

The add-on's own code is licensed under **GPL-2.0** (see [LICENSE](LICENSE)). Third-party parts keep their original licences, unchanged: Mozilla's Bergamot engine and the adapted engine wrapper (`src/worker/engine-core.js`) are MPL-2.0, fzstd is MIT, and the language models are as published by Mozilla. Details are in [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md). The icon was drawn for this add-on (simple shapes plus the system font, no font bundled) and is GPL-2.0 too.
