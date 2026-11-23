/* SPDX-License-Identifier: MPL-2.0
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/* Engine core: wraps Mozilla's Bergamot WASM.
 * Adapted from Firefox's translations-engine.worker.js (MPL-2.0).
 * Classic script: defines self.OMTEngine. Needs loadBergamot (bergamot-translator.js)
 * and self.fzstd (fzstd.js) to be loaded first.
 */
"use strict";

(function (global) {
  const MODEL_FILE_ALIGNMENTS = {
    model: 256,
    lex: 64,
    vocab: 64,
    srcvocab: 64,
    trgvocab: 64,
  };

  const SPACE = /\s/;
  const FULL_WIDTH_PUNCTUATION_REGEX = /([。！？])“/g;
  const FULL_WIDTH_LANGS = ["ja", "ko", "zh"];

  function initializeWasm(loadBergamot, wasmBinary, log = () => {}) {
    return new Promise((resolve, reject) => {
      const bergamot = loadBergamot({
        INITIAL_MEMORY: 41_943_040,
        print: log,
        printErr: log,
        onAbort() {
          reject(new Error("Error loading Bergamot wasm module."));
        },
        onRuntimeInitialized: async () => {
          await Promise.resolve();
          resolve(bergamot);
        },
        wasmBinary,
      });
    });
  }

  function textConfig(config) {
    const indent = "            ";
    let result = "\n";
    for (const [key, value] of Object.entries(config)) {
      result += `${indent}${key}: ${value}\n`;
    }
    return result + indent;
  }

  /** files: { model: {name, buffer}, lex, vocab | srcvocab+trgvocab } */
  function buildModel(bergamot, sourceLanguage, targetLanguage, files) {
    const aligned = {};
    for (const [fileType, file] of Object.entries(files)) {
      const alignment = MODEL_FILE_ALIGNMENTS[fileType];
      if (!alignment) throw new Error(`Unknown model file type "${fileType}"`);
      const mem = new bergamot.AlignedMemory(file.buffer.byteLength, alignment);
      mem.getByteArrayView().set(new Uint8Array(file.buffer));
      aligned[fileType] = mem;
    }

    const vocabList = new bergamot.AlignedMemoryList();
    if (aligned.vocab) {
      vocabList.push_back(aligned.vocab);
    } else if (aligned.srcvocab && aligned.trgvocab) {
      vocabList.push_back(aligned.srcvocab);
      vocabList.push_back(aligned.trgvocab);
    } else {
      throw new Error("Language pack is missing its vocabulary file.");
    }

    const config = textConfig({
      "beam-size": "1",
      normalize: "1.0",
      "word-penalty": "0",
      "max-length-break": "128",
      "mini-batch-words": "1024",
      workspace: "128",
      "max-length-factor": "2.0",
      "skip-cost": "true",
      "cpu-threads": "0",
      quiet: "true",
      "quiet-translation": "true",
      "gemm-precision": files.model.name.endsWith("intgemm8.bin")
        ? "int8shiftAll"
        : "int8shiftAlphaAll",
      alignment: "soft",
    });

    return new bergamot.TranslationModel(
      sourceLanguage,
      targetLanguage,
      config,
      aligned.model,
      aligned.lex ?? null,
      vocabList,
      null
    );
  }

  function cleanText(sourceLanguage, text) {
    // Leading and trailing whitespace, found by walking in from each end: time
    // proportional to the text (a regex here was quadratic on long runs of spaces).
    let start = 0;
    let end = text.length;
    while (start < end && SPACE.test(text[start])) start++;
    while (end > start && SPACE.test(text[end - 1])) end--;
    const m = [text, text.slice(0, start), text.slice(start, end), text.slice(end)];
    let cleaned = m[2].replaceAll("­", "");
    if (FULL_WIDTH_LANGS.includes(sourceLanguage.split("-")[0])) {
      cleaned = cleaned.replaceAll(FULL_WIDTH_PUNCTUATION_REGEX, "$1 “");
    }
    return { before: m[1], after: m[3], cleaned };
  }

  // Safety limits. Mozilla's largest model file today is ~60 MB unpacked.
  const MAX_UNPACKED_BYTES = 200 * 1024 * 1024;

  /** Reads the declared output size from a zstd frame header, or null if absent. */
  function zstdContentSize(u8) {
    if (u8.length < 6 || u8[0] !== 0x28 || u8[1] !== 0xb5 || u8[2] !== 0x2f || u8[3] !== 0xfd) {
      throw new Error("not a zstd file");
    }
    const fhd = u8[4];
    const fcsFlag = fhd >> 6;
    const singleSegment = (fhd >> 5) & 1;
    const dictBytes = [0, 1, 2, 4][fhd & 3];
    let pos = 5 + (singleSegment ? 0 : 1) + dictBytes;
    const fcsBytes = [singleSegment ? 1 : 0, 2, 4, 8][fcsFlag];
    if (!fcsBytes) return null;
    let size = 0;
    for (let i = 0; i < fcsBytes; i++) size += u8[pos + i] * 2 ** (8 * i);
    if (fcsBytes === 2) size += 256;
    return size;
  }

  /**
   * Decompresses a .zst buffer into an ArrayBuffer of a fixed, known size.
   * The size comes from the zstd header or, since Mozilla's files don't store
   * it there, from Mozilla's catalog (expectedSize). The decoder writes only
   * into that pre-allocated buffer, so output can never grow past it: a
   * "zip bomb" cannot exhaust memory. The SHA-256 of the result is checked by
   * the caller at download time.
   */
  function unzstd(buffer, expectedSize) {
    const input = new Uint8Array(buffer);
    const headerSize = zstdContentSize(input);
    if (headerSize != null && expectedSize != null && headerSize !== expectedSize) {
      throw new Error("unpacked size mismatch");
    }
    const size = headerSize ?? expectedSize;
    if (size == null) throw new Error("unknown unpacked size");
    if (!Number.isInteger(size) || size <= 0 || size > MAX_UNPACKED_BYTES) throw new Error("unpacked file too large");
    const out = new Uint8Array(size);
    global.fzstd.decompress(input, out);
    return out.buffer;
  }

  class Engine {
    /**
     * @param bergamot  initialized module
     * @param steps     [{from, to, files}] — 1 step (direct) or 2 (pivot via English)
     */
    constructor(bergamot, steps) {
      if (steps.length < 1 || steps.length > 2) {
        throw new Error("Engine needs one or two translation models.");
      }
      this.bergamot = bergamot;
      this.sourceLanguage = steps[0].from;
      this.models = steps.map((s) => buildModel(bergamot, s.from, s.to, s.files));
      this.service = new bergamot.BlockingService({ cacheSize: 0 });
    }

    translate(text, isHTML) {
      return this.translateMany([text], isHTML)[0];
    }

    /**
     * Translates many pieces in one engine call. The engine groups their
     * sentences into batches, which is much faster than one call per piece.
     */
    translateMany(texts, isHTML) {
      const parts = texts.map((t) => cleanText(this.sourceLanguage, t));
      const todo = [];
      parts.forEach((p, i) => p.cleaned && todo.push(i));
      const out = texts.slice();
      if (!todo.length) return out;
      const b = this.bergamot;
      const messages = new b.VectorString();
      const options = new b.VectorResponseOptions();
      let responses;
      try {
        for (const i of todo) {
          messages.push_back(parts[i].cleaned);
          options.push_back({ qualityScores: false, alignment: true, html: isHTML });
        }
        responses =
          this.models.length === 1
            ? this.service.translate(this.models[0], messages, options)
            : this.service.translateViaPivoting(this.models[0], this.models[1], messages, options);
        if (responses.size() !== todo.length) throw new Error("engine returned the wrong number of results");
        todo.forEach((i, k) => {
          out[i] = parts[i].before + responses.get(k).getTranslatedText() + parts[i].after;
        });
        return out;
      } finally {
        messages.delete();
        options.delete();
        responses?.delete();
      }
    }
  }

  global.OMTEngine = { initializeWasm, Engine, unzstd };
})(typeof self !== "undefined" ? self : globalThis);
