# Thunderbird nuances

Thunderbird-specific behaviour found while building this add-on (tested on Thunderbird 160), with what we did about each. The architecture is described in README.md.

## Message view and content script

| Nuance | Action |
|---|---|
| `messageDisplayScripts.register({js:[{file}]})` resolves a relative path against the background page (`background/content/message.js`). | Fixed: use an absolute path, `/content/message.js`. |
| `messageDisplayScripts` requires the `messagesModify` permission. Declaring the script in the manifest instead doesn't inject it (tested). | Kept the permission. It's documented in the README and never used to change mail. |
| Every displayed email is a new document, so switching emails discards the content script's state. | Re-translate on return. Translations are kept only while the email is open (up to 2 language pairs, for instant Show original ↔ Translate). See "Decryption" for why. |
| A collapsed thread shows the multi-message summary view. The content script doesn't run there, and `getDisplayedMessage` returns `null`. | Skipped (accepted). The bar appears once a single email is open. A `null` message counts as "unverified" and blocks. |
| In the summary view the toolbar **Translate** click reaches no content script (`tabs.sendMessage` fails). | Skipped: logged as `toggle-not-delivered`, nothing shown. |
| Translating rewrites only the displayed document; the stored message is untouched. Reply quoting reads the stored message, so it quotes the original. Exception (expected, not yet tested): with text selected, Thunderbird quotes the selection from the displayed document (`mailnews.reply_quoting_selection`). | Noted. |
| Thunderbird slows down on emails around 1 MB (Mozilla bug reports); it has no documented size limit. | Long emails are translated in parts of 100,000 characters (**Translate more**); over 60,000 elements or 3 M characters is refused. |
| Email CSS applies inside the message document. It can hide or move the bar (`display:none !important`, `left:-9999px`) or add text with `::before`. | Fixed: a custom element, inline `!important` resets, a closed shadow root, and a random-id pseudo-element guard. The trusted state is shown on the toolbar badge (`messageDisplayAction.setBadgeText/setTitle` per tab). |
| CSS on an ancestor (`body { opacity: 0 }` or `clip-path`) hides everything inside it, the bar included; no style on the bar can undo that. Tested in the sandbox with screenshots: `opacity` blanks the whole email, `clip-path` hides only the bar while the translated text stays visible. Add-ons have no API for a bar outside the message (like Thunderbird's remote-content bar); only an Experiment API could, with full Thunderbird access. | Accepted. The toolbar button and badge are the trusted state and still work. |
| Thunderbird never runs scripts in email: `<script>`, event handlers, `javascript:` links (even when clicked), `<meta refresh>` and `srcdoc` frames all stayed inert (tested in the sandbox, see Security.md). | Relied on, plus the add-on's own sanitizing: handlers and unsafe URLs are removed from translated text anyway. |
| In plain-text mail, Thunderbird turns a quoted `"javascript:alert(1)"` into a real `javascript:` link. Clicking it did nothing. | Translated text drops it (only http, https, mailto, cid and relative links are kept). **Show original** brings Thunderbird's link back. |
| Frames, objects and embeds inside translated text (`<iframe>`, `<object>`, `<embed>`) are removed from the translated view. | Accepted (safer). **Show original** shows them again. |
| Reading `innerText` forces layout on every email open. | Fixed: a `TreeWalker` over text nodes, and `textContent` for the PGP armor check (it also finds hidden armor). |
| Plain-text mail is rendered as preformatted text. Lines, column spaces and separator lines are plain characters inside text nodes. | Fixed: split per laid-out line and per column cell; gaps and separators are never sent to the engine. See "Engine". |

## Remote content

| Nuance | Action |
|---|---|
| Thunderbird's remote-content setting still decides whether the email's original references load after the DOM is rewritten. Measured: 0 hits when blocked, 27 when allowed. | Kept. The add-on only stops *new* references: the attribute allowlist plus an audit after translating. |

## Decryption

| Nuance | Action |
|---|---|
| The only source of decryption status is `messages.getFull(id).decryptionStatus`: `none` / `skipped` / `success` / `fail`. The message header has no flag for it. | Used. |
| `getFull` defaults to `decrypt: true`. | Always pass `decrypt` explicitly. |
| `getFull(id, {decrypt:true})` decrypts the whole email again: ~0.41–0.45 s for RSA-4096 PGP/MIME. | Replaced by the light check (below). |
| That decryption runs synchronously on the main thread (`EnigmailFuncs.sync(RNP.decrypt(...))`). The window and messages to the email view stall for its whole duration. | Not avoidable while the add-on calls it, which is a second reason for the light check. |
| `getFull(id, {decrypt:false})`: 2–16 ms; `none` (not encrypted) or `skipped` (encrypted). | Light check: `none`/`skipped` are allowed; errors and unknown answers block. |
| `decrypt:true` on email Thunderbird can't decrypt answers fast (~5 ms, `fail`). Only a *successful* decryption is slow. | Noted. |
| Undecryptable PGP/MIME shows no readable body text (only `encrypted.asc`). Inline PGP shows the armor. | Encrypted with no text is reported as "not decrypted". Visible armor (`-----BEGIN PGP MESSAGE-----`) blocks translation. |
| `getRaw(id, {decrypt:true})` throws if the email can't be decrypted. | Not used. |
| Thunderbird keeps only the **last** decrypted email, for **10 s** (`lastDecryptedMessage`, `lastMessageDecryptTime`). Showing it again within 10 s reuses the result; after that, or A → B → A, it decrypts again. Confirmed in the OpenPGP debug log. | Translations aren't kept across emails either, to match Thunderbird; only while the email is open. |

### The ~0.45 s delay on encrypted email (from a real debug log)

Each new PGP-encrypted email took ~0.9 s before any translated text appeared. The translation itself took 0.04–0.06 s.

| Step (log) | Time | Cause |
|---|---|---|
| `decrypt-check status success` before translating | 438–445 ms | `getFull(decrypt:true)` makes Thunderbird decrypt the email again. |
| `decrypt-check status success` before showing the result | 439–445 ms | The same check, repeated for safety. |
| `engine translated` | 59–164 ms | The actual translation. |
| `timing firstText` | **~900 ms** | Two decryptions plus the translation. |

Approaches tried during development:

| Approach | First text, new encrypted email |
|---|---|
| Full check before translating, then again before showing | ~900 ms |
| One full check, run during translation; passed results remembered per email | ~460 ms (bound by Thunderbird's main-thread decryption) |
| **Light check** (`decrypt:false`, 8–9 ms), used now | **32–40 ms** |

Measured with real PGP/MIME email in the sandbox (throwaway RSA-4096 keys): `decrypt:true` 409–461 ms, `decrypt:false` 3–16 ms.

## Measured timings (sandbox, Thunderbird 160)

| What | Before | After | Change |
|---|---|---|---|
| Engine start-up | 1.5 s | **0.24 s** | Packs stored unpacked (no JS zstd); SHA-256 check moved into the worker. |
| Start-up breakdown (after) | | read pack 0.12–0.15 s, WASM ~0.03 s, model load ~0.05 s | |
| Translation speed | ~3,500 characters/s | same per core | Engine limit (no `mozIntGemm`). |
| 100k-character email | 28 s | **11 s** | Up to 3 parallel workers. |
| 120-section newsletter (53k characters) | 12.4 s | ~8 s | Batches plus helpers. |
| First text, engine cold | 0.88 s | **0.38 s** | Engine starts during the check; first group is a single piece. |
| First text, engine already loaded | ~0.9 s on encrypted mail | **0.03–0.07 s** | Light check, warm engine. |
| Second email, same language | | **0.03–0.07 s** | Engine kept 5 min (helpers 1 min). |
| Click to "Checking" done | 0.02 s | 0.01–0.02 s | Unchanged; only the label was dropped. |

**Returning to an email is not instant, by design.** Thunderbird keeps a decrypted email for only 10 s (see "Decryption"). After that it decrypts again, so opening it later takes the normal time. The add-on likewise keeps translated output only while the email is open, and translates again on every open, at the "second email, same language" speed above.

An early development build's debug log already showed the same per-character speed (1,619 characters in 533 ms). So the slowdown came from start-up and the decryption check, not from translating.

## Performance inside Thunderbird

| Nuance | Action |
|---|---|
| Extension workers don't get `WebAssembly.mozIntGemm`, Firefox's fast built-in math (the log shows "Using fallback gemm implementation"). Bergamot runs at about 3,500 characters per second per core. | Fixed: batched requests and up to 3 parallel workers (at most half the CPU cores) for long emails. |
| No native zstd: `DecompressionStream("zstd")` throws (`gzip` and `deflate-raw` exist). The JS decoder needs ~1.15 s for a 31 MB model. | Fixed: packs are unpacked once at download and stored raw. |
| WASM in an MV2 extension needs `'wasm-unsafe-eval'` in the CSP. | Set in the manifest. |
| Background timers don't fire while the computer sleeps. | The update check looks every hour for a due 24-hour check. |

## Language detection

| Nuance | Action |
|---|---|
| `i18n.detectLanguage` (CLD) gives low percentages (just under 70%) for mixed-language emails, such as a body in one language with an English footer. | Fixed: auto-translate needs `isReliable` and ≥50% (was 70%). |
| On short texts the detector can confuse closely related languages. | Skipped: a detector limit. The user can pick the language in the bar. |
| Detection runs once per email on the first 4,000 characters of text, newest reply first. In a thread whose new reply is in English and whose quoted history is in another language, the email counts as English, so auto-translate doesn't start. | Accepted: per-section detection was considered and declined. Manual: pick the "from" language in the bar. |

## Engine output in emails (Bergamot)

Not Thunderbird itself, but seen on every email.

| Nuance | Action |
|---|---|
| Separator lines (runs of one repeated symbol) change length and can swallow nearby words. | Fixed: runs of 3+ identical symbols are never sent to the engine. |
| Runs of 2+ spaces (table columns) collapse to one space. | Fixed: cells are translated one by one, and gaps are resized so columns keep their position. |
| Decimal separators in amounts change inconsistently within the same email. | Fixed: amounts (a number plus at most 3 letters) are left untranslated. |
| An engine's first translation is slower (~150 ms extra). | Accepted: the first group is a single piece. A warm-up job was tried and gave no net gain. |
| One WASM instance holding two models (a pivot such as de → en → fr) fails. | Fixed: one worker per engine. |
| Mozilla's `.zst` model files have no content size in the zstd header. | The unpacked size comes from the catalog's `decompressedSize`. |

## Testing Thunderbird in isolation (macOS)

| Nuance | Action |
|---|---|
| Thunderbird finds profiles through the home folder (`~/Library/Thunderbird`). | Sandbox runs set a fake `HOME` and `CFFIXED_USER_HOME`, plus `-no-remote -headless -profile <tmp>`. The real profile is never touched. |
| macOS creates an empty `Desktop` folder in the fake home with the ACL `group:everyone deny delete` (the same rule as the real Desktop), so `rm -rf` fails with "Permission denied". Not the privacy popup: the folder is in a temp path, and the same ACL alone reproduces it. | Fixed: cleanup clears ACLs (`chmod -RN`) before `rm -rf`. It deletes only `$TMPDIR/omt-sandbox.*` and `/tmp/omtg.*`, resolved through symlinks, and refuses anything in the real home. |
| Unprotected secret keys in the profile's `secring.gpg` are accepted. After 30 s Thunderbird protects them automatically. | Used for the test keys. |
| The first start with new key rings doesn't open the `.eml` given on the command line (key store setup). | Test: a plain email is opened first. |
| `openpgp.loglevel = "Debug"` logs each decryption ("Starting decryption"). | Used to confirm Thunderbird's decryption behaviour. |
| Thunderbird's own Remote Settings client logs `HTTP 400 … _since` errors. | Not ours; ignored. |
| One run logged 2 unexplained requests (`GET /`, `/favicon.ico`) on the local remote-content test server; not seen in 14 reruns. Likely a dev tool probing the new port. | Ignored; the script now labels every request. |
| gpg's socket path limit (~104 characters on macOS) breaks long temporary paths ("No agent running"). | Test keys live in a short `/tmp/omtg.*` folder, which is deleted afterwards. |
| Thunderbird has no `tabs.captureVisibleTab`, so the add-on can't take a screenshot of the email view itself. | Screenshots are taken over Marionette (local port only, sandbox runs only). Used to test whether email CSS can hide the bar: two made-up emails, one with `body { opacity: 0 }` and one with `body { clip-path: inset(…) }`. Result: `opacity` blanks the whole email, bar included; `clip-path` hides only the bar while the translated text stays visible. Accepted (see "Message view and content script"). |
