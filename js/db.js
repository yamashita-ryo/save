// IndexedDBによる保存層。エミュレーター本体からも、この関数群だけを呼べばよい設計にしてある。
//
// ストア:
//   roms     ROMのメタ情報（一覧表示用。本体は含めない）
//   romdata  ROM本体
//   saves    現在のセーブ（ゲームIDごとに1件）
//   history  上書き前の退避（ゲームごとに最大HISTORY_MAX件）
//   meta     最後にエクスポートした日時など

const DB_NAME = 'gbc-save-pwa';
const DB_VERSION = 1;
export const HISTORY_MAX = 10;

let dbPromise = null;

export function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('roms', { keyPath: 'id' });
        db.createObjectStore('romdata', { keyPath: 'id' });
        db.createObjectStore('saves', { keyPath: 'id' });
        const h = db.createObjectStore('history', { keyPath: 'key', autoIncrement: true });
        h.createIndex('gameId', 'gameId');
        db.createObjectStore('meta', { keyPath: 'k' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

const reqP = (r) =>
  new Promise((res, rej) => {
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });

const txDone = (tx) =>
  new Promise((res, rej) => {
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
    tx.onabort = () => rej(tx.error || new Error('transaction aborted'));
  });

// ---- ROM ----

export async function putRom(meta, data) {
  const db = await openDb();
  const tx = db.transaction(['roms', 'romdata'], 'readwrite');
  tx.objectStore('roms').put(meta);
  tx.objectStore('romdata').put({ id: meta.id, data });
  await txDone(tx);
}

export async function listRoms() {
  const db = await openDb();
  return reqP(db.transaction('roms').objectStore('roms').getAll());
}

export async function getRomData(id) {
  const db = await openDb();
  const r = await reqP(db.transaction('romdata').objectStore('romdata').get(id));
  return r ? r.data : null;
}

// ROMだけ削除する。セーブは残す。
export async function deleteRom(id) {
  const db = await openDb();
  const tx = db.transaction(['roms', 'romdata'], 'readwrite');
  tx.objectStore('roms').delete(id);
  tx.objectStore('romdata').delete(id);
  await txDone(tx);
}

// ---- セーブ ----
// 保存レコード: { id, title, ramSize, hasTimer, sram:Uint8Array, rtc|null, rtcSynthesized,
//                updatedAt(ms), source }

export async function getSave(id) {
  const db = await openDb();
  return (await reqP(db.transaction('saves').objectStore('saves').get(id))) ?? null;
}

export async function listSaves() {
  const db = await openDb();
  return reqP(db.transaction('saves').objectStore('saves').getAll());
}

// セーブを書き込む。1つのトランザクション内で「既存の退避→上書き→履歴の整理」を行うので、
// 途中で止まっても「退避だけ済んで上書きされない」「上書きされて退避がない」状態にはならない。
// keepHistory=false は、エミュレーターが頻繁に書くときに使う（履歴を増やさない）。
export async function commitSave(rec, { reason = 'import', keepHistory = true } = {}) {
  const db = await openDb();
  const tx = db.transaction(['saves', 'history'], 'readwrite');
  const saves = tx.objectStore('saves');
  const history = tx.objectStore('history');

  const existing = await reqP(saves.get(rec.id));
  if (existing && keepHistory) {
    history.add({
      gameId: rec.id,
      savedAt: Date.now(),
      reason,
      sram: existing.sram,
      rtc: existing.rtc,
      rtcSynthesized: existing.rtcSynthesized,
      updatedAt: existing.updatedAt,
      source: existing.source,
    });
    const keys = await reqP(history.index('gameId').getAllKeys(rec.id));
    // keyは単調増加するので、小さい順に古い
    keys.sort((a, b) => a - b);
    for (const k of keys.slice(0, Math.max(0, keys.length - HISTORY_MAX))) history.delete(k);
  }
  saves.put(rec);
  await txDone(tx);
}

export async function listHistory(gameId) {
  const db = await openDb();
  const rows = await reqP(
    db.transaction('history').objectStore('history').index('gameId').getAll(gameId),
  );
  return rows.sort((a, b) => b.savedAt - a.savedAt);
}

// 履歴の1件を現在のセーブに戻す。いま入っているセーブは履歴に退避される。
export async function restoreHistory(key) {
  const db = await openDb();
  const row = await reqP(db.transaction('history').objectStore('history').get(key));
  if (!row) throw new Error('履歴が見つかりません');
  const current = await getSave(row.gameId);
  if (!current) throw new Error('対象のセーブ枠が存在しません');
  await commitSave(
    {
      ...current,
      sram: row.sram,
      rtc: row.rtc,
      rtcSynthesized: row.rtcSynthesized,
      updatedAt: Date.now(),
      source: 'restore',
    },
    { reason: 'restore' },
  );
}

// ---- メタ ----

export async function getMeta(k) {
  const db = await openDb();
  const r = await reqP(db.transaction('meta').objectStore('meta').get(k));
  return r ? r.v : null;
}

export async function setMeta(k, v) {
  const db = await openDb();
  const tx = db.transaction('meta', 'readwrite');
  tx.objectStore('meta').put({ k, v });
  await txDone(tx);
}

// ---- 永続化の要求 ----

export async function requestPersistence() {
  if (!navigator.storage?.persist) return { supported: false, persisted: false };
  const already = await navigator.storage.persisted();
  if (already) return { supported: true, persisted: true };
  const granted = await navigator.storage.persist();
  return { supported: true, persisted: granted };
}

export async function persistenceStatus() {
  if (!navigator.storage?.persisted) return { supported: false, persisted: false };
  return { supported: true, persisted: await navigator.storage.persisted() };
}
