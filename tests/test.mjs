// 実行: node tests/test.mjs
import assert from 'node:assert/strict';
import { parseHeader, sha1Hex } from '../js/rom.js';
import { newRtc, parseRtc, serializeRtc, advance, dayCount, isHalted, hasCarry } from '../js/rtc.js';
import { parseSav, buildSav } from '../js/sav.js';
import { buildBackup, parseBackup, toBase64, fromBase64 } from '../js/backup.js';

let passed = 0;
const t = (name, fn) => {
  try { fn(); passed++; console.log('ok  ', name); }
  catch (e) { console.error('FAIL', name, '\n', e); process.exitCode = 1; }
};
const ta = async (name, fn) => {
  try { await fn(); passed++; console.log('ok  ', name); }
  catch (e) { console.error('FAIL', name, '\n', e); process.exitCode = 1; }
};

// ---- テスト用ROMの生成（金銀と同じ MBC3+TIMER+RAM+BATTERY / SRAM 32KB）----
export function makeRom({ title = 'POKEMON_GLD', cartType = 0x10, ramCode = 0x03, romCode = 0x05 } = {}) {
  const rom = new Uint8Array(0x8000 << romCode);
  for (let i = 0; i < title.length; i++) rom[0x134 + i] = title.charCodeAt(i);
  rom[0x143] = 0x80;
  rom[0x147] = cartType;
  rom[0x148] = romCode;
  rom[0x149] = ramCode;
  let x = 0;
  for (let i = 0x134; i <= 0x14c; i++) x = (x - rom[i] - 1) & 0xff;
  rom[0x14d] = x;
  return rom;
}

const DAY = 86400;

// ---- ROMヘッダ ----
t('ヘッダ解析: 金銀相当のROM', () => {
  const h = parseHeader(makeRom());
  assert.equal(h.title, 'POKEMON_GLD');
  assert.equal(h.hasTimer, true);
  assert.equal(h.hasBattery, true);
  assert.equal(h.ramSize, 32768);
  assert.equal(h.headerChecksumOk, true);
  assert.equal(h.romSizeMatches, true);
  assert.equal(h.cartTypeName, 'MBC3+TIMER+RAM+BATTERY');
});

t('ヘッダ解析: チェックサム不一致を検出', () => {
  const rom = makeRom();
  rom[0x14d] ^= 0xff;
  assert.equal(parseHeader(rom).headerChecksumOk, false);
});

t('ヘッダ解析: 小さすぎるROMは拒否', () => {
  assert.throws(() => parseHeader(new Uint8Array(100)));
});

// ---- RTC ----
t('RTC: 48バイト形式のバイト配置（リトルエンディアン）', () => {
  const r = { s: 1, m: 2, h: 3, dl: 4, dh: 5, ls: 6, lm: 7, lh: 8, ldl: 9, ldh: 10, timestamp: 0x0102030405 };
  const b = serializeRtc(r);
  assert.equal(b.length, 48);
  assert.deepEqual([...b.slice(0, 8)], [1, 0, 0, 0, 2, 0, 0, 0]);
  assert.deepEqual([...b.slice(36, 40)], [10, 0, 0, 0]);
  assert.deepEqual([...b.slice(40, 48)], [5, 4, 3, 2, 1, 0, 0, 0]);
  assert.deepEqual(parseRtc(b), r);
});

t('RTC: 44バイト形式（32bit時刻）を読める', () => {
  const b48 = serializeRtc({ ...newRtc(1700000000), s: 30, m: 15, h: 7, dl: 99 });
  const b44 = b48.slice(0, 44); // 下位32bitのみ
  const r = parseRtc(b44);
  assert.equal(r.timestamp, 1700000000);
  assert.equal(r.dl, 99);
  assert.equal(r.s, 30);
});

t('RTC: 経過時間を進める', () => {
  const base = { ...newRtc(1000), s: 50, m: 59, h: 23, dl: 0, dh: 0 };
  const r = advance(base, 1000 + 15); // +15秒 → 1日目 00:00:05
  assert.equal(dayCount(r), 1);
  assert.deepEqual([r.h, r.m, r.s], [0, 0, 5]);
  assert.equal(r.timestamp, 1015);
  assert.equal(base.s, 50, '元のオブジェクトは変更しない');
});

t('RTC: 9bit日数（256日をまたぐ）', () => {
  const r = advance({ ...newRtc(0), dl: 255, dh: 0 }, DAY);
  assert.equal(dayCount(r), 256);
  assert.equal(r.dl, 0);
  assert.equal(r.dh & 1, 1);
});

t('RTC: 512日で桁あふれフラグ、フラグは保持される', () => {
  const r = advance({ ...newRtc(0), dl: 255, dh: 1 }, DAY); // 511日目 +1日
  assert.equal(dayCount(r), 0);
  assert.equal(hasCarry(r), true);
  const r2 = advance(r, r.timestamp + DAY * 3); // さらに3日経過
  assert.equal(dayCount(r2), 3);
  assert.equal(hasCarry(r2), true);
});

t('RTC: 停止中は進まない', () => {
  const r = advance({ ...newRtc(0), s: 10, dh: 0x40 }, DAY * 5);
  assert.equal(isHalted(r), true);
  assert.equal(r.s, 10);
  assert.equal(dayCount(r), 0);
});

t('RTC: 実時間が巻き戻っていても進めない', () => {
  const r = advance({ ...newRtc(5000), s: 10 }, 100);
  assert.equal(r.s, 10);
});

t('RTC: ラッチ値は触らない', () => {
  const r = advance({ ...newRtc(0), ls: 11, lm: 22, lh: 3, ldl: 4, ldh: 1 }, 1234);
  assert.deepEqual([r.ls, r.lm, r.lh, r.ldl, r.ldh], [11, 22, 3, 4, 1]);
});

// ---- .sav ----
const header = parseHeader(makeRom());
const sramPattern = () => Uint8Array.from({ length: 32768 }, (_, i) => (i * 7 + 3) & 0xff);

t('.sav: RTCなし(32768)は時計を新規作成し、その旨を示す', () => {
  const r = parseSav(sramPattern(), header, 1700000000);
  assert.equal(r.rtcSynthesized, true);
  assert.equal(r.rtc.timestamp, 1700000000);
  assert.equal(r.sram.length, 32768);
});

t('.sav: 48バイトRTC付きの往復で完全一致', () => {
  const rtc = { s: 12, m: 34, h: 5, dl: 200, dh: 1, ls: 12, lm: 34, lh: 5, ldl: 200, ldh: 1, timestamp: 1700000123 };
  const bytes = buildSav(sramPattern(), rtc);
  assert.equal(bytes.length, 32768 + 48);
  const p = parseSav(bytes, header);
  assert.equal(p.rtcSynthesized, false);
  assert.deepEqual(p.rtc, rtc);
  assert.deepEqual(p.sram, sramPattern());
  assert.deepEqual(buildSav(p.sram, p.rtc), bytes);
});

t('.sav: 44バイトRTC付きを読み、書き出しは48バイトに揃う', () => {
  const rtc = { ...newRtc(1700000000), s: 1, m: 2, h: 3, dl: 4 };
  const b48 = buildSav(sramPattern(), rtc);
  const b44 = b48.slice(0, 32768 + 44);
  const p = parseSav(b44, header);
  assert.equal(p.rtc.timestamp, 1700000000);
  assert.equal(buildSav(p.sram, p.rtc).length, 32768 + 48);
});

t('.sav: 不正なサイズは拒否（メッセージにサイズを含む）', () => {
  assert.throws(() => parseSav(new Uint8Array(1000), header), /ファイルサイズ/);
  assert.throws(() => parseSav(new Uint8Array(32768 + 10), header), /ファイルサイズ/);
});

t('.sav: セーブのないゲームは拒否', () => {
  const h = parseHeader(makeRom({ cartType: 0x00, ramCode: 0 }));
  assert.throws(() => parseSav(new Uint8Array(0), h), /バッテリー/);
});

// ---- バックアップ ----
t('base64: 往復で一致（32KB）', () => {
  const b = sramPattern();
  assert.deepEqual(fromBase64(toBase64(b)), b);
});

t('バックアップ: 往復で一致、壊れたファイルは拒否', () => {
  const rtc = { ...newRtc(1700000000), dl: 42 };
  const rec = {
    id: 'abc', title: 'POKEMON_GLD', name: 'gold.gbc', ramSize: 32768, hasTimer: true,
    sram: sramPattern(), rtc, rtcSynthesized: false, updatedAt: 123,
  };
  const json = JSON.stringify(buildBackup([rec]));
  const [back] = parseBackup(json);
  assert.deepEqual(back.sram, rec.sram);
  assert.deepEqual(back.rtc, rtc);
  assert.equal(back.id, 'abc');

  assert.throws(() => parseBackup('not json'), /JSON/);
  assert.throws(() => parseBackup('{"format":"x"}'), /バックアップ/);
  const broken = JSON.parse(json);
  broken.saves[0].ramSize = 8192;
  assert.throws(() => parseBackup(JSON.stringify(broken)), /サイズ/);
});

await ta('SHA-1: 既知値', async () => {
  assert.equal(await sha1Hex(new TextEncoder().encode('abc')), 'a9993e364706816aba3e25717850c26c9cd0d89d');
});

console.log(`\n${passed} tests passed`);
