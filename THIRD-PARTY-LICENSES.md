# Third-party components

The add-on's own code is licensed under GPL-2.0 (see [LICENSE](LICENSE)). The parts below come from third parties and keep their original licences, unchanged.

| Component | Files | Licence | Source |
|---|---|---|---|
| Bergamot translation engine (WASM) | `src/vendor/bergamot-translator.wasm` | MPL-2.0 | Mozilla Remote Settings, `translations-wasm-v2` (Bergamot 4.0) |
| Bergamot JS glue | `src/vendor/bergamot-translator.js` | MPL-2.0 | Firefox source, `toolkit/components/translations/bergamot-translator/` (commit `48d55cf7`) |
| Engine wrapper, adapted from Firefox's `translations-engine.worker.js` | `src/worker/engine-core.js` | MPL-2.0 | Firefox source (same commit) |
| fzstd (zstd decoder) | `src/vendor/fzstd.js` | MIT, © 2020 Arjun Barrett | npm `fzstd` 0.1.1, browser build `umd/index.js`, unchanged |
| Translation models (language packs) | not bundled; downloaded at runtime from Mozilla's CDN and stored in the add-on's data | As published by Mozilla | Mozilla Remote Settings, `translations-models-v2` |

Licence texts:
- MPL-2.0: [src/vendor/bergamot-translator.LICENSE](src/vendor/bergamot-translator.LICENSE)
- MIT (fzstd): [src/vendor/fzstd.LICENSE](src/vendor/fzstd.LICENSE)

## Notes

- **MPL-2.0 applies per file.** `engine-core.js` contains code adapted from Firefox, so that file stays under MPL-2.0, as marked in its header. Its source is in this repository. MPL-2.0 (section 3.3) allows MPL files to be combined with GPL-2.0 code in a larger work, as this add-on does.
- **"Mozilla", "Firefox" and "Thunderbird" are trademarks of the Mozilla Foundation.** This add-on isn't developed or endorsed by Mozilla, MZLA Technologies or the Thunderbird project.
- **Dev tools aren't part of the add-on** and aren't distributed with it. They're used only locally: Stryker, fake-indexeddb and linkedom, each under its own licence.
