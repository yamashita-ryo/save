// MBC3のRTC（時計）の状態管理。
//
// .sav末尾に付けるRTCデータの形式（VBA / BGB / mGBA系で共通して使われているもの）:
//   リトルエンディアン、uint32 x 10:
//     現在値: 秒, 分, 時, 日(下位8bit), 日上位(bit0=日の9bit目, bit6=停止, bit7=桁あふれ)
//     ラッチ値: 同じ並び
//   その後にUNIX時刻（保存した瞬間の実時間）
//     48バイト形式: uint64   / 44バイト形式: uint32
//
// 書き出しは48バイト形式に統一する。
// 保存済みのRTCは「保存した時刻」を保ったまま持ち、読み込む側（エミュレーター）で
// 経過時間を足す。これにより、実機の電池式クロックと同じく、
// アプリを閉じている間も時間が進んだことになる。

export const RTC_44 = 44;
export const RTC_48 = 48;

const HALT = 0x40;
const CARRY = 0x80;

export function newRtc(nowSec = Math.floor(Date.now() / 1000)) {
  return { s: 0, m: 0, h: 0, dl: 0, dh: 0, ls: 0, lm: 0, lh: 0, ldl: 0, ldh: 0, timestamp: nowSec };
}

export function parseRtc(bytes) {
  if (bytes.length !== RTC_44 && bytes.length !== RTC_48) {
    throw new Error(`RTCデータの長さが不正です: ${bytes.length}`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u = (i) => dv.getUint32(i * 4, true);
  const timestamp =
    bytes.length === RTC_48
      ? Number(dv.getBigUint64(40, true))
      : dv.getUint32(40, true);
  return {
    s: u(0), m: u(1), h: u(2), dl: u(3), dh: u(4),
    ls: u(5), lm: u(6), lh: u(7), ldl: u(8), ldh: u(9),
    timestamp,
  };
}

export function serializeRtc(r) {
  const out = new Uint8Array(RTC_48);
  const dv = new DataView(out.buffer);
  const vals = [r.s, r.m, r.h, r.dl, r.dh, r.ls, r.lm, r.lh, r.ldl, r.ldh];
  vals.forEach((v, i) => dv.setUint32(i * 4, v >>> 0, true));
  dv.setBigUint64(40, BigInt(Math.max(0, Math.floor(r.timestamp))), true);
  return out;
}

export const isHalted = (r) => (r.dh & HALT) !== 0;
export const hasCarry = (r) => (r.dh & CARRY) !== 0;
export const dayCount = (r) => ((r.dh & 1) << 8) | (r.dl & 0xff);

// nowSec時点のRTCを返す（元のオブジェクトは変更しない）。
// 停止中は進めない。実時間が巻き戻っていた場合は進めない。
// 日数が511を超えたら桁あふれフラグを立てる（フラグは自分では下がらない）。
export function advance(r, nowSec = Math.floor(Date.now() / 1000)) {
  const out = { ...r, timestamp: nowSec };
  if (isHalted(r)) return out;
  const elapsed = Math.max(0, nowSec - r.timestamp);
  if (elapsed === 0) return out;

  let total =
    Math.min(r.s, 59) + 60 * Math.min(r.m, 59) + 3600 * Math.min(r.h, 23) +
    86400 * dayCount(r) + elapsed;
  let days = Math.floor(total / 86400);
  total -= days * 86400;
  let carry = r.dh & CARRY;
  if (days > 511) {
    carry = CARRY;
    days %= 512;
  }
  out.h = Math.floor(total / 3600);
  out.m = Math.floor((total % 3600) / 60);
  out.s = total % 60;
  out.dl = days & 0xff;
  out.dh = (r.dh & HALT) | carry | ((days >> 8) & 1);
  return out;
}

export function describeRtc(r) {
  const p = (n) => String(n).padStart(2, '0');
  return `${dayCount(r)}日目 ${p(r.h)}:${p(r.m)}:${p(r.s)}` +
    (isHalted(r) ? '（停止中）' : '') + (hasCarry(r) ? '（日数あふれ）' : '');
}
