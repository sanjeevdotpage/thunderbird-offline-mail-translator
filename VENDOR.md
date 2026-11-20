# Vendored files

Third-party files bundled in the add-on, each byte-for-byte identical to its official release. Nothing is downloaded or run from elsewhere at runtime.

| File | Version | Source | SHA-256 |
|---|---|---|---|
| `src/vendor/bergamot-translator.js` | Bergamot translator glue, Firefox commit `48d55cf7ec80093903e2ef7f58b61a84a22ef716` | https://raw.githubusercontent.com/mozilla-firefox/firefox/48d55cf7ec80093903e2ef7f58b61a84a22ef716/toolkit/components/translations/bergamot-translator/bergamot-translator.js | `faff1ef6285b0d26f01787776fd49299dfb756ecb9688aa990c250e66797b47d` |
| `src/vendor/bergamot-translator.wasm` | Mozilla Remote Settings, collection `translations-wasm-v2`, record "bergamot-translator" 4.0 | https://firefox-settings-attachments.cdn.mozilla.net/main-workspace/translations-wasm-v2/a76f9efe-b185-4a7f-9c3b-5f5d216d12e6.zst (zstd-compressed; the add-on contains the unpacked file) | download: `327fcfc7b7e9d95f6fa0844ebf899cfc05469872ef02d3aef5783182839a6255`<br>unpacked: `f38ef807636a7c994afedaab7ff8ffe0d590d21897f05139f747b80fd7bbe926` |
| `src/vendor/fzstd.js` | fzstd 0.1.1, its browser build `umd/index.js` | https://unpkg.com/fzstd@0.1.1/umd/index.js | `fbea1c25c4413b620ca3f59e6037d9f6c675c5c7f690e4d660143188f686461d` |
| `src/vendor/fzstd.LICENSE` | fzstd 0.1.1 | https://unpkg.com/fzstd@0.1.1/LICENSE | `62249119bb7df6e54300f37a37145c26a6d4420410aac8881a119c5b427cf751` |

The WASM file is the same one Firefox downloads for its built-in translation. Its record is listed at https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-wasm-v2/records.

`src/worker/engine-core.js` is not vendored: it's adapted from Firefox's translation engine wrapper (MPL-2.0) and kept as readable source. See [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md).

## Check the files yourself

```sh
curl -sL https://raw.githubusercontent.com/mozilla-firefox/firefox/48d55cf7ec80093903e2ef7f58b61a84a22ef716/toolkit/components/translations/bergamot-translator/bergamot-translator.js | shasum -a 256
curl -sL https://firefox-settings-attachments.cdn.mozilla.net/main-workspace/translations-wasm-v2/a76f9efe-b185-4a7f-9c3b-5f5d216d12e6.zst | zstd -dc | shasum -a 256
curl -sL https://unpkg.com/fzstd@0.1.1/umd/index.js | shasum -a 256
shasum -a 256 src/vendor/bergamot-translator.js src/vendor/bergamot-translator.wasm src/vendor/fzstd.js
```

Each pair of hashes must match the table above.
