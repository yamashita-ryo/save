// ROMヘッダの解析とID(SHA-1)の計算。
// ROM本体は端末内のIndexedDBにだけ保存し、外部には送信しない。

const RAM_SIZES = { 0x00: 0, 0x01: 2048, 0x02: 8192, 0x03: 32768, 0x04: 131072, 0x05: 65536 };

const CART_TYPES = {
  0x00: 'ROM ONLY',
  0x01: 'MBC1',
  0x02: 'MBC1+RAM',
  0x03: 'MBC1+RAM+BATTERY',
  0x05: 'MBC2',
  0x06: 'MBC2+BATTERY',
  0x0f: 'MBC3+TIMER+BATTERY',
  0x10: 'MBC3+TIMER+RAM+BATTERY',
  0x11: 'MBC3',
  0x12: 'MBC3+RAM',
  0x13: 'MBC3+RAM+BATTERY',
  0x19: 'MBC5',
  0x1a: 'MBC5+RAM',
  0x1b: 'MBC5+RAM+BATTERY',
  0x1c: 'MBC5+RUMBLE',
  0x1d: 'MBC5+RUMBLE+RAM',
  0x1e: 'MBC5+RUMBLE+RAM+BATTERY',
};

// 時計(RTC)を持つカートリッジタイプ
const TIMER_TYPES = new Set([0x0f, 0x10]);
// バッテリーバックアップ(セーブ)を持つカートリッジタイプ
const BATTERY_TYPES = new Set([0x03, 0x06, 0x0f, 0x10, 0x13, 0x1b, 0x1e]);

export function parseHeader(rom) {
  if (!(rom instanceof Uint8Array)) throw new TypeError('rom must be Uint8Array');
  if (rom.length < 0x150) throw new Error('ROMが小さすぎます（ヘッダが読めません）');

  // タイトル: 0x134〜0x142（GBCは0x13E以降がメーカーコード等になるが、末尾のNUL手前までを使う）
  let title = '';
  for (let i = 0x134; i <= 0x142; i++) {
    const c = rom[i];
    if (c === 0) break;
    title += c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : '?';
  }

  const cgbFlag = rom[0x143];
  const cartType = rom[0x147];
  const romSizeCode = rom[0x148];
  const ramSizeCode = rom[0x149];

  // ヘッダチェックサム: 0x134..0x14C
  let x = 0;
  for (let i = 0x134; i <= 0x14c; i++) x = (x - rom[i] - 1) & 0xff;
  const headerChecksumOk = x === rom[0x14d];

  const expectedRomSize = romSizeCode <= 8 ? 0x8000 << romSizeCode : null;
  const ramSize = cartType === 0x05 || cartType === 0x06 ? 512 : (RAM_SIZES[ramSizeCode] ?? null);

  return {
    title,
    cgb: cgbFlag === 0x80 ? 'GB/GBC両対応' : cgbFlag === 0xc0 ? 'GBC専用' : 'GB',
    cartType,
    cartTypeName: CART_TYPES[cartType] ?? `不明(0x${cartType.toString(16)})`,
    hasTimer: TIMER_TYPES.has(cartType),
    hasBattery: BATTERY_TYPES.has(cartType),
    romSize: rom.length,
    expectedRomSize,
    romSizeMatches: expectedRomSize === rom.length,
    ramSize, // バイト数。不明ならnull
    headerChecksumOk,
  };
}

export async function sha1Hex(bytes) {
  const buf = await crypto.subtle.digest('SHA-1', bytes);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
