// SPDX-License-Identifier: GPL-2.0-only
// IndexedDB storage for downloaded language packs, inside the add-on's own data.
//   files: { id, data: ArrayBuffer } — unpacked; the pack's file entry has raw: true
//   packs: { key: "de-en", from, to, version, architecture,
//            files: [{id, fileType, name, size, hash, decompressedSize, decompressedHash, raw}], bytes, installedAt }

const DB_NAME = "offline-mail-translator";
const DB_VERSION = 1;

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("files")) db.createObjectStore("files", { keyPath: "id" });
      if (!db.objectStoreNames.contains("packs")) db.createObjectStore("packs", { keyPath: "key" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

function run(storeNames, mode, fn) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeNames, mode);
        let result;
        Promise.resolve(fn(tx)).then((r) => (result = r), reject);
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error("Storage transaction aborted."));
      })
  );
}

const req2promise = (req) =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

export function putFile(id, data) {
  return run(["files"], "readwrite", (tx) => req2promise(tx.objectStore("files").put({ id, data })));
}

export function getFile(id) {
  return run(["files"], "readonly", (tx) => req2promise(tx.objectStore("files").get(id))).then((r) => r?.data);
}

export function putPack(pack) {
  return run(["packs"], "readwrite", (tx) => req2promise(tx.objectStore("packs").put(pack)));
}

export function getPack(key) {
  return run(["packs"], "readonly", (tx) => req2promise(tx.objectStore("packs").get(key)));
}

export function listPacks() {
  return run(["packs"], "readonly", (tx) => req2promise(tx.objectStore("packs").getAll()));
}

/**
 * Removes packs not stored in the 1.0 form (every file unpacked, with its
 * SHA-256). Only development builds before 1.0 saved other forms; such packs
 * are downloaded again. Returns the removed keys.
 */
export async function deleteOldPacks() {
  const isCurrent = (f) => f.raw === true && /^[0-9a-f]{64}$/.test(f.decompressedHash ?? "") && Number.isInteger(f.decompressedSize);
  const old = (await listPacks()).filter((p) => !Array.isArray(p.files) || !p.files.length || !p.files.every(isCurrent));
  for (const p of old) await deletePack(p.key);
  return old.map((p) => p.key);
}

/** Removes a pack and any of its files that no other pack uses. */
export async function deletePack(key) {
  const packs = await listPacks();
  const pack = packs.find((p) => p.key === key);
  if (!pack) return;
  const stillUsed = new Set(
    packs.filter((p) => p.key !== key).flatMap((p) => p.files.map((f) => f.id))
  );
  await run(["files", "packs"], "readwrite", (tx) => {
    tx.objectStore("packs").delete(key);
    for (const f of pack.files) {
      if (!stillUsed.has(f.id)) tx.objectStore("files").delete(f.id);
    }
  });
}

/** Removes files that no pack references (left over from interrupted downloads). */
export async function deleteOrphanFiles(keepIds = new Set()) {
  const packs = await listPacks();
  const used = new Set([...keepIds, ...packs.flatMap((p) => p.files.map((f) => f.id))]);
  await run(["files"], "readwrite", (tx) => {
    const store = tx.objectStore("files");
    const req = store.getAllKeys();
    req.onsuccess = () => {
      for (const id of req.result) if (!used.has(id)) store.delete(id);
    };
  });
}
