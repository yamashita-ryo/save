// 全セーブの一括バックアップ（JSON）。ROMは含めない。
// 機種変更・データ消失時に、この1ファイルで全ゲームのセーブとRTCを復元できる。

const FORMAT = 'gbc-save-pwa-backup';
const VERSION = 1;

export function toBase64(bytes) {
  let s = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(s);
}

export function fromBase64(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

// saves: db.listSaves() の結果
export function buildBackup(saves, now = new Date()) {
  return {
    format: FORMAT,
    version: VERSION,
    createdAt: now.toISOString(),
    saves: saves.map((s) => ({
      id: s.id,
      title: s.title,
      name: s.name ?? null,
      ramSize: s.ramSize,
      hasTimer: s.hasTimer,
      sram: toBase64(s.sram),
      rtc: s.rtc ?? null,
      rtcSynthesized: !!s.rtcSynthesized,
      updatedAt: s.updatedAt,
    })),
  };
}

// JSON文字列を検証して保存レコードの配列に変換する。不正なら理由付きでthrow。
export function parseBackup(text) {
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    throw new Error('バックアップファイルを読めません（JSONではありません）');
  }
  if (obj?.format !== FORMAT) throw new Error('このアプリのバックアップファイルではありません');
  if (obj.version !== VERSION) throw new Error(`未対応のバックアップ形式です（version ${obj.version}）`);
  if (!Array.isArray(obj.saves)) throw new Error('バックアップの中身が壊れています');

  return obj.saves.map((s, i) => {
    if (typeof s.id !== 'string' || typeof s.sram !== 'string') {
      throw new Error(`${i + 1}件目のデータが壊れています`);
    }
    const sram = fromBase64(s.sram);
    if (sram.length !== s.ramSize) {
      throw new Error(`${s.title ?? s.id}: セーブのサイズが一致しません`);
    }
    return {
      id: s.id,
      title: s.title ?? '',
      name: s.name ?? null,
      ramSize: s.ramSize,
      hasTimer: !!s.hasTimer,
      sram,
      rtc: s.rtc ?? null,
      rtcSynthesized: !!s.rtcSynthesized,
      updatedAt: s.updatedAt ?? Date.now(),
      source: 'backup',
    };
  });
}
