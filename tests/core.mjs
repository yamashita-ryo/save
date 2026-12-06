// コアの単体テスト（ROM不要。合成ROMで検証する）。node tests/core.mjs
import { GameBoy } from '../js/core/gameboy.js';
import { newRtc } from '../js/rtc.js';

let pass = 0, fail = 0;
const t = (name, fn) => {
  try { fn(); console.log('ok  ', name); pass++; }
  catch (e) { console.log('FAIL', name, '—', e.message); fail++; }
};
const eq = (a, b, m = '') => { if (a !== b) throw new Error(`${m} 期待=${b} 実際=${a}`); };

// 合成ROM: type=カートタイプ、banks=16KBバンク数。各バンクの先頭バイトにバンク番号の下位8bit、2バイト目に上位bitを入れる。
function makeRom({ type, banks = 2, ramCode = 0, cgb = 0x80, code = [] }) {
  const rom = new Uint8Array(banks * 0x4000);
  for (let b = 0; b < banks; b++) { rom[b * 0x4000 + 0x3000] = b & 0xff; rom[b * 0x4000 + 0x3001] = b >> 8; }
  rom.set(code, 0x100);
  rom[0x143] = cgb; rom[0x147] = type; rom[0x149] = ramCode;
  const sizeCode = { 2: 0, 4: 1, 8: 2, 16: 3, 32: 4, 64: 5, 128: 6, 256: 7, 512: 8 }[banks];
  rom[0x148] = sizeCode;
  return rom;
}
const mk = (opt, extra = {}) => new GameBoy({ rom: makeRom(opt), ...extra });

// --- MBC3 RTC ---
function rtcGb(now, rtc) {
  const gb = mk({ type: 0x10, banks: 4, ramCode: 3 }, { now: () => now.v, rtc });
  const b = gb.bus;
  b.write(0x0000, 0x0a); // RAM/RTC有効
  const latch = () => { b.write(0x6000, 0); b.write(0x6000, 1); };
  const readReg = (n) => { b.write(0x4000, n); return b.read(0xa000); };
  const writeReg = (n, v) => { b.write(0x4000, n); b.write(0xa000, v); };
  return { gb, latch, readReg, writeReg };
}
t('RTC: ラッチするまで読み出し値は変わらない', () => {
  const now = { v: 1_000_000 * 1000 };
  const { latch, readReg } = rtcGb(now, newRtc(1_000_000));
  latch(); eq(readReg(8), 0);
  now.v += 75_000;
  eq(readReg(8), 0, '未ラッチ'); eq(readReg(9), 0);
  latch(); eq(readReg(8), 15); eq(readReg(9), 1);
});
t('RTC: 0→1の書き込みでだけラッチされる', () => {
  const now = { v: 5_000_000 };
  const { gb, readReg } = rtcGb(now, newRtc(5000));
  now.v += 10_000;
  gb.bus.write(0x6000, 1); gb.bus.write(0x6000, 1);
  eq(readReg(8), 0, '1→1');
  gb.bus.write(0x6000, 0); gb.bus.write(0x6000, 1);
  eq(readReg(8), 10);
});
t('RTC: 時・日の繰り上がり', () => {
  const now = { v: 0 };
  const { latch, readReg } = rtcGb(now, newRtc(0));
  now.v = (3600 * 25 + 61) * 1000; latch();
  eq(readReg(10), 1, '時'); eq(readReg(9), 1, '分'); eq(readReg(8), 1, '秒'); eq(readReg(11), 1, '日');
});
t('RTC: 停止ビットで進まない／解除後に再開', () => {
  const now = { v: 0 };
  const { latch, readReg, writeReg } = rtcGb(now, newRtc(0));
  now.v = 10_000; writeReg(12, 0x40);     // 10秒進んだ後に停止
  now.v = 100_000; latch();
  eq(readReg(8), 10, '停止中は進まない'); eq(readReg(12) & 0x40, 0x40);
  writeReg(12, 0x00);                      // 再開
  now.v = 105_000; latch();
  eq(readReg(8), 15);
});
t('RTC: 9bit日数の桁あふれ（511→512で0に戻りフラグ）', () => {
  const now = { v: 0 };
  const r = { ...newRtc(0), dl: 0xff, dh: 0x01 }; // 511日0:00:00
  const { latch, readReg } = rtcGb(now, r);
  now.v = 86400 * 1000; latch();
  eq(readReg(11), 0, '日下位'); eq(readReg(12), 0x80, 'DH: 桁あふれのみ');
  now.v = 2 * 86400 * 1000; latch();
  eq(readReg(11), 1); eq(readReg(12), 0x80, 'フラグは自動で下がらない');
});
t('RTC: レジスタ書き込みと保存形式(getRtc)', () => {
  const now = { v: 7_000 };
  const { gb, writeReg } = rtcGb(now, newRtc(7));
  writeReg(10, 12); writeReg(9, 34); writeReg(8, 56);
  now.v += 4_000;
  const r = gb.getRtc();
  eq(r.h, 12); eq(r.m, 35, '56+4秒で分が繰り上がる'); eq(r.s, 0);
});
t('RTC: 起動時の経過時間（古いtimestampのRTCを渡す）', () => {
  const now = { v: 3600 * 1000 * 2 + 1000 };
  const { latch, readReg } = rtcGb(now, newRtc(0));
  latch(); eq(readReg(10), 2); eq(readReg(8), 1);
});
t('RTC: 無効なレジスタ選択は0xFF', () => {
  const now = { v: 0 };
  const { readReg } = rtcGb(now, newRtc(0));
  eq(readReg(0x0d), 0xff);
});

// --- MBC ---
t('MBC1: バンク0の指定は1として扱う', () => {
  const gb = mk({ type: 1, banks: 8 });
  gb.bus.write(0x2000, 0); eq(gb.bus.read(0x7000), 1);
  gb.bus.write(0x2000, 5); eq(gb.bus.read(0x7000), 5);
});
t('MBC3: ROMバンク切替(最大127)', () => {
  const gb = mk({ type: 0x11, banks: 128 });
  gb.bus.write(0x2000, 0x7f); eq(gb.bus.read(0x7000), 0x7f);
  gb.bus.write(0x2000, 0); eq(gb.bus.read(0x7000), 1);
});
t('MBC5: 9bitバンク（0x1FF）とバンク0の選択', () => {
  const gb = mk({ type: 0x19, banks: 512 });
  gb.bus.write(0x2000, 0xff); gb.bus.write(0x3000, 1);
  eq(gb.bus.read(0x7000), 0xff); eq(gb.bus.read(0x7001), 1);
  gb.bus.write(0x3000, 0); gb.bus.write(0x2000, 0); eq(gb.bus.read(0x7000), 0);
});
t('MBC5: RAMバンクと書き込みでsramDirty', () => {
  const gb = mk({ type: 0x1b, banks: 4, ramCode: 4 });
  const b = gb.bus; b.write(0x0000, 0x0a);
  eq(gb.sramDirty, false);
  b.write(0x4000, 3); b.write(0xa000, 0x42);
  eq(gb.sramDirty, true);
  b.write(0x4000, 0); eq(b.read(0xa000), 0);
  b.write(0x4000, 3); eq(b.read(0xa000), 0x42);
  eq(gb.getSram()[3 * 8192], 0x42);
});
t('SRAM: 渡したsramが読める／RAM無効時は0xFF', () => {
  const sram = new Uint8Array(32768); sram[0x10] = 0x99;
  const gb = mk({ type: 0x13, banks: 4, ramCode: 3 }, { sram });
  eq(gb.bus.read(0xa010), 0xff);
  gb.bus.write(0x0000, 0x0a); eq(gb.bus.read(0xa010), 0x99);
});

// --- OAM DMA ---
t('OAM DMA: 160バイト転送。転送中はHRAM以外を読めない', () => {
  const gb = mk({ type: 0 });
  const b = gb.bus;
  for (let i = 0; i < 160; i++) b.write(0xc000 + i, i + 1);
  b.write(0xff46, 0xc0);
  b.tick(); // 開始遅延
  eq(b.read(0xc000), 0xff, '転送中');
  b.write(0xff80, 0x77); eq(b.read(0xff80), 0x77, 'HRAMは可');
  for (let i = 0; i < 170; i++) b.tick();
  eq(b.dmaActive, false);
  eq(b.oam[0], 1); eq(b.oam[159], 160);
  eq(b.read(0xc000), 1);
});

// --- CGB ---
t('CGB: VRAM/WRAMバンク切替', () => {
  const b = mk({ type: 0 }).bus;
  b.write(0xff4f, 1); b.write(0x8000, 0xaa); b.write(0xff4f, 0); b.write(0x8000, 0xbb);
  eq(b.read(0x8000), 0xbb); b.write(0xff4f, 1); eq(b.read(0x8000), 0xaa); eq(b.read(0xff4f), 0xff);
  b.write(0xff70, 2); b.write(0xd000, 0x22); b.write(0xff70, 3); b.write(0xd000, 0x33);
  b.write(0xff70, 2); eq(b.read(0xd000), 0x22); b.write(0xff70, 0); eq(b.read(0xff70) & 7, 1, '0は1');
  b.write(0xc000, 0x5a); eq(b.read(0xe000), 0x5a, 'エコー');
});
t('CGB: DMG互換モードではバンクレジスタが効かない', () => {
  const b = mk({ type: 0, cgb: 0 }).bus;
  b.write(0xff4f, 1); b.write(0x8000, 0xaa); eq(b.vramBank, 0);
});
t('GDMA: 即時転送', () => {
  const b = mk({ type: 0 }).bus;
  for (let i = 0; i < 32; i++) b.write(0xc000 + i, 0x40 + i);
  b.write(0xff51, 0xc0); b.write(0xff52, 0x00); b.write(0xff53, 0x01); b.write(0xff54, 0x20);
  const c0 = b.cycles;
  b.write(0xff55, 0x01); // 2ブロック
  eq(b.vram[0x120], 0x40); eq(b.vram[0x13f], 0x5f);
  eq(b.cycles - c0, 16, 'CPU停止M-cycle');
  eq(b.read(0xff55), 0xff);
});
t('HDMA: HBlankごとに1ブロック。途中で中止できる', () => {
  const gb = mk({ type: 0 });
  const b = gb.bus;
  for (let i = 0; i < 64; i++) b.write(0xc000 + i, i);
  b.write(0xff51, 0xc0); b.write(0xff52, 0); b.write(0xff53, 0); b.write(0xff54, 0);
  b.write(0xff55, 0x83); // 4ブロック
  eq(b.vram[0], 0, '開始直後は未転送'); eq(b.read(0xff55), 3);
  let steps = 0;
  while (b.hdmaActive && steps++ < 100000) gb.cpu.step();
  eq(b.hdmaActive, false, '4ブロック完了');
  for (let i = 0; i < 64; i++) eq(b.vram[i], i, 'vram'+i);
  // 中止: 1ブロックだけ進んだ状態で止める
  b.write(0xff55, 0x81); eq(b.read(0xff55), 1);
  b.write(0xff55, 0x00); eq(b.read(0xff55), 0x81, '中止後はbit7=1で残りブロック数を返す');
});
t('倍速: STOP + KEY1 で切り替わる', () => {
  const gb = mk({ type: 0, code: [0xfa, 0xff, 0xff, 0x10, 0x00] });
  const b = gb.bus;
  b.write(0xff4d, 1); eq(b.read(0xff4d), 0x7f);
  gb.cpu.pc = 0x103; gb.cpu.step();
  eq(b.doubleSpeed, true); eq(b.read(0xff4d), 0xfe);
  const c0 = b.cycles; gb.runFrame();
  eq(b.cycles - c0 >= 2 * 17556 - 4, true, '倍速のフレームは約2倍のM-cycle');
  b.write(0xff4d, 1); gb.cpu.pc = 0x103; gb.cpu.step(); eq(b.doubleSpeed, false);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
