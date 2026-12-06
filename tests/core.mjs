// コアの単体テスト（ROM不要。合成ROMで検証する）。node tests/core.mjs
import { GameBoy } from '../js/core/gameboy.js';
import { newRtc } from '../js/rtc.js';
import { GbRing } from '../js/audio-worklet.js';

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
  gb.runFrame(); const c0 = b.cycles; gb.runFrame();
  eq(Math.abs(b.cycles - c0 - 2 * 17556) <= 4, true, '倍速のフレームは約2倍のM-cycle: ' + (b.cycles - c0));
  b.write(0xff4d, 1); gb.cpu.pc = 0x103; gb.cpu.step(); eq(b.doubleSpeed, false);
});


// --- PPU ---
// 実行中のコードを持たない(NOP)ROMで、PPUだけを M-cycle 単位で進める
const ppuGb = (opt = {}) => { const gb = mk({ type: 0, ...opt }); const p = gb.bus.ppu; p.ly = 0; p.dot = 0; p.mode = 2; p.next = 80; gb.bus.iflag = 0; return gb; };
const tickN = (b, n) => { for (let i = 0; i < n; i++) b.tick(); };
t('PPU: 1ライン=456dot、1フレーム=70224dot', () => {
  const b = ppuGb().bus;
  tickN(b, 456 / 4); eq(b.ppu.ly, 1);
  tickN(b, (70224 - 456) / 4); eq(b.ppu.ly, 0);
});
t('PPU: モード遷移 2→3→0 と STATの値', () => {
  const b = ppuGb().bus;
  eq(b.read(0xff41) & 3, 2);
  tickN(b, 20); eq(b.read(0xff41) & 3, 3, 'dot80');
  tickN(b, 50); eq(b.read(0xff41) & 3, 0, 'dot280付近');
});
t('PPU: VBlank(ライン144)でIFのbit0とモード1', () => {
  const b = ppuGb().bus;
  tickN(b, 143 * 114 + 70);
  eq(b.iflag & 1, 0); eq(b.read(0xff41) & 3, 0);
  tickN(b, 114 - 70 + 1);
  eq(b.iflag & 1, 1); eq(b.read(0xff41) & 3, 1); eq(b.read(0xff44), 144);
});
t('PPU: LYC一致のSTAT割り込みは立ち上がりで1回だけ', () => {
  const b = ppuGb().bus;
  b.write(0xff45, 5); b.write(0xff41, 0x40);
  tickN(b, 5 * 114 + 2);
  eq(b.iflag & 2, 2); eq(b.read(0xff41) & 4, 4, '一致フラグ');
  b.iflag = 0; tickN(b, 50);
  eq(b.iflag & 2, 0, '同じラインでは再発しない');
  tickN(b, 70); eq(b.read(0xff41) & 4, 0);
});
t('PPU: モード0/モード2のSTAT割り込み', () => {
  const b = ppuGb().bus;
  b.write(0xff41, 0x08); tickN(b, 80); eq(b.iflag & 2, 2, 'HBlank');
  const c = ppuGb().bus;
  c.write(0xff41, 0x20); tickN(c, 114 + 1); eq(c.iflag & 2, 2, '次ラインのOAM');
});
t('PPU: モード3中はVRAM/OAMにアクセスできない', () => {
  const b = ppuGb().bus;
  b.vram[0] = 0x12; b.oam[0] = 0x34;
  tickN(b, 21); // モード3
  eq(b.read(0x8000), 0xff); eq(b.read(0xfe00), 0xff);
  b.write(0x8000, 0x99); eq(b.vram[0], 0x12);
  tickN(b, 50); // モード0
  eq(b.read(0x8000), 0x12); eq(b.read(0xfe00), 0x34);
});
t('PPU: LCD消灯でLY=0・VRAMへ自由にアクセス', () => {
  const b = ppuGb().bus;
  tickN(b, 1000); b.write(0xff40, 0x11);
  eq(b.read(0xff44), 0); eq(b.read(0xff41) & 3, 0);
  b.write(0x8000, 0x55); eq(b.vram[0], 0x55);
});
t('PPU: BG描画（DMG: タイル/パレット）', () => {
  const b = ppuGb({ cgb: 0 }).bus;
  b.write(0xff40, 0x00); // 消灯してVRAMを整える
  for (let i = 0; i < 16; i += 2) { b.vram[16 + i] = 0xff; b.vram[17 + i] = 0x00; } // タイル1: 全て色1
  b.vram[0x1800] = 1; b.write(0xff47, 0xe4);
  b.write(0xff40, 0x91);
  b.ppu.frameDone = false;
  while (!b.ppu.frameDone) b.tick();
  eq(b.ppu.fb32[0], 0xffaaaaaa, '色1=明るい灰'); eq(b.ppu.fb32[8], 0xffffffff, 'タイル0は色0');
});
t('PPU: スプライトの優先（BG優先ビット）と10個制限', () => {
  const b = ppuGb({ cgb: 0 }).bus;
  b.write(0xff40, 0x00);
  for (let i = 0; i < 16; i++) b.vram[i] = 0xff; // タイル0: 全て色3
  for (let i = 0; i < 16; i += 2) { b.vram[16 + i] = 0xff; b.vram[17 + i] = 0; } // タイル1: 色1
  b.vram[0x1800] = 1; // BG(0,0)は色1
  b.write(0xff47, 0xe4); b.write(0xff48, 0xe4);
  b.oam.set([16, 8, 0, 0x80, 16, 24, 0, 0x00]); // 0: BGより奥 / 1: 通常
  b.write(0xff40, 0x93);
  b.ppu.frameDone = false;
  while (!b.ppu.frameDone) b.tick();
  eq(b.ppu.fb32[0], 0xffaaaaaa, 'BG色1がスプライトより前');
  eq(b.ppu.fb32[16], 0xff000000, '通常スプライトは前');
  const c = ppuGb({ cgb: 0 }).bus;
  c.write(0xff40, 0x00);
  for (let i = 0; i < 16; i++) c.vram[i] = 0xff;
  c.write(0xff48, 0xe4); c.write(0xff47, 0x00);
  for (let i = 0; i < 11; i++) c.oam.set([16, 8 + i * 8, 0, 0], i * 4);
  c.write(0xff40, 0x93);
  c.ppu.frameDone = false;
  while (!c.ppu.frameDone) c.tick();
  eq(c.ppu.fb32[9 * 8], 0xff000000, '10個目まで表示'); eq(c.ppu.fb32[10 * 8], 0xffffffff, '11個目は非表示');
});



// --- APU ---
const apuGb = () => { const gb = mk({ type: 0 }); gb.setAudioRate(48000); return gb; };
const gen = (gb, mcycles) => { const b = gb.bus; for (let i = 0; i < mcycles; i++) b.tick(); const o = new Float32Array(200000); const n = gb.drainAudio(o); return { o, n }; };
t('APU: 出力フレーム数 = 経過クロック / (4194304/レート)', () => {
  const gb = apuGb(); gb.drainAudio(new Float32Array(1e5));
  const { n } = gen(gb, 1048576 / 4 * 1); // 約0.25秒
  eq(Math.abs(n - 12000) <= 2, true, 'n=' + n);
});
t('APU: 方形波ch2の周波数（freq=1024 → 128Hz）', () => {
  const gb = apuGb(); const b = gb.bus;
  b.write(0xff26, 0x80); b.write(0xff24, 0x77); b.write(0xff25, 0xff);
  b.write(0xff16, 0x80); b.write(0xff17, 0xf0); b.write(0xff18, 0x00); b.write(0xff19, 0x84); // 周波数上位=4 → 1024, トリガー
  gb.drainAudio(new Float32Array(1e5));
  gen(gb, 4194304 / 4 / 4); // 出だしを捨てる
  const { o, n } = gen(gb, 4194304 / 4 / 2); // 0.5秒（リングは約0.68秒分しか持たない）
  let cross = 0, max = 0;
  for (let i = 1; i < n; i++) { if (o[i * 2] - o[i * 2 - 2] > 0.2) cross++; max = Math.max(max, Math.abs(o[i * 2])); } // 立ち上がりエッジ（ハイパスで波形が傾くので零交差ではなく段差で数える）
  eq(Math.abs(cross - 64) <= 2, true, '0.5秒あたりの立ち上がり ' + cross);
  eq(max > 0.05 && max <= 1, true, '振幅 ' + max);
});
t('APU: パンニング（NR51で左のみ）', () => {
  const gb = apuGb(); const b = gb.bus;
  b.write(0xff26, 0x80); b.write(0xff24, 0x77); b.write(0xff25, 0x20); // ch2を左のみ
  b.write(0xff16, 0x80); b.write(0xff17, 0xf0); b.write(0xff18, 0x00); b.write(0xff19, 0x84);
  gb.drainAudio(new Float32Array(1e5));
  gen(gb, 20000); // ハイパスフィルタの過渡応答を捨てる
  const { o, n } = gen(gb, 20000);
  let l = 0, r = 0; for (let i = 0; i < n; i++) { l = Math.max(l, Math.abs(o[i * 2])); r = Math.max(r, Math.abs(o[i * 2 + 1])); }
  eq(l > 0.05, true, 'L'); eq(r < 1e-6, true, 'R=' + r);
});
t('APU: 長さカウンタでチャンネルが止まる（NR52のステータス）', () => {
  const gb = apuGb(); const b = gb.bus;
  b.write(0xff26, 0x80);
  b.write(0xff16, 0x3f); b.write(0xff17, 0xf0); b.write(0xff19, 0xc0); // 長さ=1、長さ有効、トリガー
  eq(b.read(0xff26) & 2, 2);
  gen(gb, 4194304 / 4 / 64 + 100); // 1/256秒の長さクロックが何度か来る時間
  eq(b.read(0xff26) & 2, 0);
});
t('APU: 電源オフで無音・レジスタクリア', () => {
  const gb = apuGb(); const b = gb.bus;
  b.write(0xff26, 0x80); b.write(0xff12, 0xf3);
  b.write(0xff26, 0x00);
  eq(b.read(0xff12), 0); eq(b.read(0xff26) & 0x80, 0);
  const { o, n } = gen(gb, 5000); let m = 0; for (let i = 0; i < n * 2; i++) m = Math.max(m, Math.abs(o[i])); eq(m, 0);
});
t('APU: DIV書き込みでフレームシーケンサが進む（bit12の立ち下がり）', () => {
  const gb = apuGb(); const b = gb.bus;
  const fs0 = b.apu.fs;
  b.div = 0x1000; b.write(0xff04, 0); eq(b.apu.fs, (fs0 + 1) & 7);
});


// --- 音声リング（AudioWorkletのバッファ） ---
t('GbRing: 書いた順に読める／足りない分は読めた数だけ返す', () => {
  const r = new GbRing(8); r.write(Float32Array.from([1, 2, 3, 4, 5, 6]));
  const l = new Float32Array(4), rr = new Float32Array(4);
  eq(r.read(l, rr, 4), 3); eq(l[0], 1); eq(rr[0], 2); eq(l[2], 5); eq(rr[2], 6); eq(r.size, 0);
});
t('GbRing: あふれたら古いものを捨てる', () => {
  const r = new GbRing(4);
  r.write(Float32Array.from([1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6]));
  const l = new Float32Array(4), rr = new Float32Array(4);
  eq(r.read(l, rr, 4), 4); eq(l[0], 3); eq(l[3], 6);
});


// --- ジョイパッド ---
t('JOYP: ボタン/方向の選択と読み出し（押下=0）', () => {
  const b = mk({ type: 0 }).bus;
  b.setButtons(0b00000101); // A + Select
  b.write(0xff00, 0x10); eq(b.read(0xff00) & 0x0f, 0b1010, 'ボタン選択(bit5=0)');
  b.setButtons(0b01010000); // 右 + 上
  b.write(0xff00, 0x20); eq(b.read(0xff00) & 0x0f, 0b1010, '方向選択(bit4=0)');
  b.write(0xff00, 0x30); eq(b.read(0xff00) & 0x0f, 0x0f, '未選択');
  eq(b.read(0xff00) & 0xc0, 0xc0);
});
t('JOYP: 押した瞬間にだけ割り込み(IF bit4)', () => {
  const b = mk({ type: 0 }).bus;
  b.write(0xff00, 0x10); b.iflag = 0;
  b.setButtons(1); eq(b.iflag & 0x10, 0x10);
  b.iflag = 0; b.setButtons(1); eq(b.iflag & 0x10, 0, '押しっぱなしでは出ない');
  b.setButtons(0); eq(b.iflag & 0x10, 0, '離したときは出ない');
  b.write(0xff00, 0x20); b.setButtons(0x10); b.iflag = 0; b.write(0xff00, 0x20); // 方向を押下中に選択切替
  b.write(0xff00, 0x30); b.write(0xff00, 0x20); eq(b.iflag & 0x10, 0x10, '選択により1→0になると出る');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
