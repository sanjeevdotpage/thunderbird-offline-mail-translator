# Security

## Reviews done

- Several security audits by AI agents, one after each major change. Every finding was fixed or consciously accepted; accepted ones are noted below.
- Our own edge-case reviews between audits.
- Unit tests (about 240) covering the security checks: decryption gate, HTML sanitizing, resource audit, download and hash checks, size and time limits, sender checks and log redaction. The tests are kept locally and aren't part of this repository.
- Mutation testing of all add-on code (about 80% of deliberate code changes caught; every surviving one in the security code reviewed, and the real test gaps closed).
- The message-view unit cases also run in real Thunderbird (140 and 160), where its own HTML parser, CSS and plain-text rendering decide: links and protected text, layout and column cases, nesting and size limits, emails marked "don't translate", frames, and 40 hostile engine outputs run through the cleaning step in Thunderbird's own parser, also written out and read back: 0 problems.
- End-to-end tests in an isolated Thunderbird (temporary profile, fake home folder, made-up emails). Real profiles and user data are never used.

This is not a professional third-party audit.

## What was checked

### Email privacy
- Email text is translated on this computer only; no email content is ever sent over the network.
- The only network traffic is Mozilla's public language list and language-pack downloads from Mozilla's CDN. No credentials or referrer are sent, and redirects are refused.
- The debug log works on an allowlist: known step names, numbers, language codes and fixed messages. Everything else, including email text, subjects, addresses, links and keys, becomes `[redacted]`. Known limits (from the final audit; no path from email content was found): a single short lowercase word in an ordinary field passes as a "code", and two error handlers in the email view also print the raw error to Thunderbird's Error Console (not to the add-on's log, and never saved).
- Translated output is kept only while the email is open (up to 2 language pairs, in memory, so **Show original** ↔ **Translate** switches instantly). It's discarded when you open another email, and never written to disk; every email is translated again when it's opened.

### Encrypted mail
- Translation is gated on Thunderbird's decryption status. Errors and unknown answers block it.
- Visible encrypted text (PGP armor), including hidden armor, blocks translation.
- An encrypted email with no readable text is reported as not decrypted. A decrypted one whose text is all left out (marked "don't translate" or too large) gets that message instead.
- No result is delivered before the check passes, and each part is checked against the email still being shown.
- Tested with real OpenPGP mail using throwaway keys: decryptable mail is translated, undecryptable mail is blocked.

### Displaying translated text
- Translated HTML is parsed in a separate, inert document (`DOMParser`), the same way Thunderbird parses the email: nothing in it runs or loads. It may only reuse tags that exactly match tags in the original email. Compared side by side with the earlier `<template>` parsing in the sandbox (about 9,000 cases on 140 and 160): identical, except `<noscript>`, which is now read the way Thunderbird reads it.
- Scripts, frames, forms and event handlers are removed. Addresses on copied tags are exact copies of what Thunderbird already showed, so `tel:`, `ftp:` and embedded `data:` images stay; `javascript:`, `vbscript:`, `file:` and non-image `data:` are always removed, also when hidden with spaces or tabs.
- Parts that must stay exact are never sent to the engine, whatever their layout and also when wrapped in another tag: links whose text is a URL or an email address (so a link can't show a different address than it opens), text marked `translate="no"` (any letter case) or `notranslate`, code and form fields, and Thunderbird's header block. The text around them is translated in pieces.
- Engine output is size-limited: a piece more than 4× its source plus 2,000 characters is refused by the worker and the background, and in the email a piece with far more tags than its source (more than 2× + 20) is not shown. A piece that can't be cleaned keeps its original text, and the email is then shown as **½ Partly translated** on the toolbar (never ✓) and not cached. Preparing an email has one budget for the whole email: at most 40,000 cuts (blank lines and layout together, 10,000 per text node) and 20,000 pieces. Text beyond it (never sent whole, so its layout can't be changed), and text too large or nested too deep (inline or block), stays in the original language, and the email is then shown as **½ Partly translated**, not cached. If preparing fails, the original is restored with an error. A language-pack update that finishes later only updates the translation it started from, keeping its full or partial status.
- **Code injection, tested in the sandbox.** Three made-up emails held about 20 kinds of script: `<script>` (head, body, SVG), event handlers that fire by themselves (`onerror`, `onload`, `onbegin`, `ontoggle`, `onfocus`, `onstart`), `javascript:` links, form actions and MathML links, `<iframe srcdoc>`, `data:` objects, `<meta refresh>`, name clobbering, and HTML code written as text (in HTML and plain-text mail). Each script would have marked the page and called a local test server. Result, before and after translating, with remote content blocked and allowed (control: 48 loads from `remote.eml`), and after clicking every `javascript:` link and form button: **nothing ran**, 0 requests. Thunderbird never runs scripts in email. Translating removed the handlers and `javascript:` links inside the translated text (12 → 2 handlers; the 2 left are on `<body>` and `<details>`, which aren't rewritten and stay inert), and code written as text stayed text. Shell scripts were tested too (in the text, in `<pre><code>`, as `.sh` and `.command` attachments, with `$(…)` and backticks): nothing ran. The add-on has no way to start programs (no native messaging, no Experiment API).
- No new remote resource can be added. A check after translating removes anything the original didn't reference. Thunderbird's remote-content setting still applies, and was verified with a local test server: 0 loads when blocked.
- Hostile email CSS can't restyle, move or spoof the translate bar itself: it's a closed shadow-DOM element with forced styles and a pseudo-element guard. **It can still hide the bar** by styling the whole email (e.g. `opacity: 0` or `clip-path` on `<body>`), since the bar sits inside the email. Tested in the sandbox: the bar disappears. The **toolbar button and its badge** are outside the email, can't be hidden or faked, and always show the trusted state; clicking it still translates or switches back.

### Downloads and stored data
- Hosts are allowlisted to Mozilla's servers.
- Downloads are size-capped while streaming, with stall and total-time limits.
- SHA-256 is checked before unpacking and after.
- Unpacking writes into a fixed-size buffer, so an oversized "zip bomb" can't use up memory.
- Mozilla's language list is size-capped and each record is validated (types, sizes, hashes, addresses). The stored copy is checked again each time it's read, and fetched again if anything is off.
- A download shared by the settings page and an email keeps going if one of them closes; a failed download stops its network request.
- A pack's total size is added up from its files (stored list and before downloading), so a wrong total can't get past the 400 MB limit.
- Stored language packs are checked against their SHA-256 before the engine loads them. A pack stored in any other form (only pre-1.0 development builds made those) is refused and removed, so it's downloaded again.
- Updates are only offered for installed packs with a newer Mozilla version, and nothing is downloaded without asking.

### Code and permissions
- No remote code: the engine is bundled with pinned hashes. The CSP allows only the add-on's own scripts, plus WASM.
- Messages are only accepted from the add-on itself, and every value is type-checked (a language code must be a string, a piece number a valid index). Privileged commands work only from its own pages, and the email view can change only two settings: the default target language (changed from the bar's "to" picker) and the never-translate list (the "Never translate …" button, which can only add a language). Settings changes are applied one at a time, so two made at once never undo each other. Auto-translate, the offer bar and debug logging can only be changed on the settings page.
- Permissions are kept to what's needed. `messagesModify` is required by Thunderbird to run a script in the message view, and is never used to change mail.

### Resource limits and robustness
- Size limits on emails, text pieces and nesting depth; very large emails are refused or translated in parts.
- Checks on email text take time proportional to its length: no pattern can backtrack (a crafted 200,000-character link text took 70 s with the earlier address check, now a few ms). The same holds in the engine's worker: trimming spaces around a piece took 1.6 s for 45,000 spaces on Thunderbird 160 and made the engine fail on 140; it now walks in from both ends.
- Time limits on engine start-up and on each translation; a stuck or crashed engine is stopped.
- The number of parallel engines is capped, and idle engines shut down.
- Switching languages waits for a running translation instead of breaking it, also when several emails ask for different languages at once.
- Cancelling or closing the bar while translating resets the toolbar badge.
- Asking Thunderbird which email is shown, and the decryption check, each have a 10-second limit: with no answer (seen on Thunderbird 160 for emails with an empty `<iframe>`), translating is refused with a message instead of hanging. Closing or cancelling while results wait for the check lets the engine go at once.

## Accepted trade-offs

- **The translate bar can be hidden by the email.** Thunderbird has no add-on API for a bar outside the email, so it lives inside it; the toolbar badge is the trusted indicator.

- **Light decryption check.** Thunderbird is asked whether an email is encrypted, without decrypting it again (re-decrypting takes ~0.4 s and freezes the window). The check relies on Thunderbird showing an encrypted email's text only after decrypting it. See [Nuances.md](Nuances.md).
- **Update check at every start.** Mozilla's public language list is checked about a minute after Thunderbird starts, then every 24 hours. This reveals to Mozilla only that a check happened, not any email content.
