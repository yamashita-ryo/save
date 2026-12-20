// 通信ケーブルのテスト（ROM不要。合成ROMで2台をつなぐ）。node tests/link.mjs
// GOLD_ROM（と任意でGOLD_ROM2）を指定すると、実ROMを2台つないで起動できるかも確かめる。
import fs from 'node:fs';
import { GameBoy } from '../js/core/gameboy.js';
import { connectLocal, runPair, LINK_CLK, LINK_ACK } from '../js/core/link.js';

let pass = 0, fail = 0;
const t = (name, fn) => {
  try { fn(); console.log('ok  ', name); pass++; }
  catch (e) { console.log('FAIL', name, '—', e.message); fail++; }
};
const eq = (a, b, m = '') => { if (a !== b) throw new Error(`${m} 期待=${b} 実際=${a}`); };
const hex = (a) => [...a].map((v) => v.toString(16).padStart(2, '0')).join(' ');

// 合成ROM: 0x100で0x150へ飛び、0x300の16バイトを1バイトずつシリアルで送る。受け取った値は0xC000から並べる。
// sc=0x81 なら親（内部クロック）、0x80 なら子（外部クロック）。割り込みは使わずSCのbit7をポーリングする。
//   0150 di / ld hl,0300 / ld de,C000 / ld b,16
//   0159 ld a,[hl+] / ldh [01],a / ld a,sc / ldh [02],a
//   0160 ldh a,[02] / bit 7,a / jr nz,0160 / ldh a,[01] / ld [de],a / inc de / dec b / jr nz,0159
//   016D jr 016D
function serialRom(sc, data, { cgb = 0x80, idle = false } = {}) {
  const rom = new Uint8Array(0x8000);
  rom.set([0x00, 0xc3, 0x50, 0x01], 0x100);
  rom[0x143] = cgb; rom[0x147] = 0; rom[0x148] = 0; rom[0x149] = 0;
  const prog = idle ? [0xf3, 0x18, 0xfe] : [
    0xf3, 0x21, 0x00, 0x03, 0x11, 0x00, 0xc0, 0x06, 0x10,
    0x2a, 0xe0, 0x01, 0x3e, sc, 0xe0, 0x02,
    0xf0, 0x02, 0xcb, 0x7f, 0x20, 0xfa, 0xf0, 0x01, 0x12, 0x13, 0x05, 0x20, 0xec,
    0x18, 0xfe,
  ];
  rom.set(prog, 0x150);
  rom.set(data, 0x300);
  return rom;
}
const dataA = Uint8Array.from({ length: 16 }, (_, i) => 0x10 + i);
const dataB = Uint8Array.from({ length: 16 }, (_, i) => 0xa0 + i);
const recv = (gb) => gb.bus.wram.slice(0, 16); // 0xC000-（バンク0）
const finished = (gb) => gb.cpu.pc === 0x16d;

t('未接続の親は0xFFを受け取る（従来どおり）', () => {
  const a = new GameBoy({ rom: serialRom(0x81, dataA) });
  for (let i = 0; i < 10; i++) a.runFrame();
  eq(finished(a), true, '終了');
  eq(hex(recv(a)), hex(new Uint8Array(16).fill(0xff)));
});

t('ローカル接続: 親と子で16バイトを交換する', () => {
  const a = new GameBoy({ rom: serialRom(0x81, dataA) });
  const b = new GameBoy({ rom: serialRom(0x80, dataB) });
  connectLocal(a, b);
  runPair(a, b, 17556 * 10);
  eq(finished(a) && finished(b), true, '両方終了');
  eq(hex(recv(a)), hex(dataB), '親が受信');
  eq(hex(recv(b)), hex(dataA), '子が受信');
});

t('ローカル接続: 子が親（ホスト側）の場合も交換できる', () => {
  const a = new GameBoy({ rom: serialRom(0x80, dataA) });
  const b = new GameBoy({ rom: serialRom(0x81, dataB) });
  connectLocal(a, b);
  runPair(a, b, 17556 * 10);
  eq(hex(recv(a)), hex(dataB)); eq(hex(recv(b)), hex(dataA));
});

t('両方が親（衝突）: ホスト側を親として交換が成立する', () => {
  const a = new GameBoy({ rom: serialRom(0x81, dataA) });
  const b = new GameBoy({ rom: serialRom(0x81, dataB) });
  connectLocal(a, b);
  runPair(a, b, 17556 * 10);
  eq(finished(a) && finished(b), true, '両方終了');
  eq(hex(recv(a)), hex(dataB)); eq(hex(recv(b)), hex(dataA));
});

t('相手が受信準備をしない: 待った後に0xFFを受け取って進む', () => {
  const a = new GameBoy({ rom: serialRom(0x81, dataA) });
  const b = new GameBoy({ rom: serialRom(0x80, dataB, { idle: true }) });
  connectLocal(a, b);
  runPair(a, b, 17556 * 40);
  eq(finished(a), true, '親は終了');
  eq(hex(recv(a)), hex(new Uint8Array(16).fill(0xff)));
});

// ネット越しを模擬: 送ったものは delay 回の区切り（1区切り=1走査線）の後に届く
function delayedPair(a, b, delay, { winnerA = true } = {}) {
  const q = [];
  let now = 0;
  a.connectLink({ send: (ty, v) => q.push({ at: now + delay, to: b, ty, v }) }, { winner: winnerA });
  b.connectLink({ send: (ty, v) => q.push({ at: now + delay, to: a, ty, v }) }, { winner: !winnerA });
  let waited = 0;
  return {
    run(slices) {
      for (let i = 0; i < slices; i++, now++) {
        while (q.length && q[0].at <= now) { const m = q.shift(); m.to.linkRecv(m.ty, m.v); }
        if (a.linkWaiting) waited++;
        a.runCycles(114); b.runCycles(114);
      }
    },
    get waited() { return waited; },
  };
}

for (const delay of [1, 30, 300]) {
  t(`遅延あり（${delay}走査線）: 親子で交換し、親は返事を待つ間止まる`, () => {
    const a = new GameBoy({ rom: serialRom(0x81, dataA) });
    const b = new GameBoy({ rom: serialRom(0x80, dataB) });
    const p = delayedPair(a, b, delay);
    p.run(154 * 200);
    eq(finished(a) && finished(b), true, '両方終了');
    eq(hex(recv(a)), hex(dataB)); eq(hex(recv(b)), hex(dataA));
    if (p.waited < 16 * delay) throw new Error(`待ち時間が短すぎる: ${p.waited}`);
  });
}

for (const winnerA of [true, false]) {
  t(`遅延あり・両方が親（ホスト=${winnerA ? 'A' : 'B'}）: 交換が成立する`, () => {
    const a = new GameBoy({ rom: serialRom(0x81, dataA) });
    const b = new GameBoy({ rom: serialRom(0x81, dataB) });
    const p = delayedPair(a, b, 40, { winnerA });
    p.run(154 * 200);
    eq(finished(a) && finished(b), true, '両方終了');
    eq(hex(recv(a)), hex(dataB)); eq(hex(recv(b)), hex(dataA));
  });
}

t('返事待ちのまま切断すると、0xFFを受け取って再開する', () => {
  const a = new GameBoy({ rom: serialRom(0x81, dataA) });
  a.connectLink({ send: () => {} }, { winner: true }); // 返事をしない相手
  a.runFrame();
  eq(a.linkWaiting, true, '待っている');
  const pc = a.cpu.pc;
  a.runFrame();
  eq(a.cpu.pc, pc, '待っている間はCPUが進まない');
  a.disconnectLink();
  for (let i = 0; i < 10; i++) a.runFrame();
  eq(finished(a), true);
  eq(hex(recv(a)), hex(new Uint8Array(16).fill(0xff)));
});

t('linkAbort: 返事待ちを0xFFで打ち切る（接続は残る）', () => {
  const a = new GameBoy({ rom: serialRom(0x81, dataA) });
  const sent = [];
  a.connectLink({ send: (ty, v) => sent.push([ty, v]) }, { winner: true });
  a.runFrame();
  eq(a.linkWaiting, true);
  a.linkAbort();
  eq(a.linkWaiting, false);
  eq(a.bus.sb, 0xff);
  eq(sent[0][0], LINK_CLK); eq(sent[0][1], 0x10, '最初に送ったバイト');
});

t('子: 準備済みならクロックを受けた瞬間に交換して返事を送る', () => {
  const b = new GameBoy({ rom: serialRom(0x80, dataB, { idle: true }) });
  const sent = [];
  b.connectLink({ send: (ty, v) => sent.push([ty, v]) });
  b.bus.write(0xff01, 0x5a); b.bus.write(0xff02, 0x80);
  b.linkRecv(LINK_CLK, 0x33);
  eq(b.bus.sb, 0x33); eq(b.bus.sc & 0x80, 0, 'bit7が下りる'); eq(b.bus.iflag & 8, 8, '割り込み');
  eq(sent.length, 1); eq(sent[0][0], LINK_ACK); eq(sent[0][1], 0x5a);
});

t('子: 準備前に来たクロックは、SC=0x80が書かれた時点で交換する', () => {
  const b = new GameBoy({ rom: serialRom(0x80, dataB, { idle: true }) });
  const sent = [];
  b.connectLink({ send: (ty, v) => sent.push([ty, v]) });
  b.linkRecv(LINK_CLK, 0x44);
  eq(sent.length, 0, 'まだ返事しない');
  b.bus.write(0xff01, 0x66); b.bus.write(0xff02, 0x80);
  eq(b.bus.sb, 0x44); eq(sent.length, 1); eq(sent[0][1], 0x66);
});

t('CGBの高速クロック（SCのbit1）は通常の32倍で終わり、bit1が読める', () => {
  const a = new GameBoy({ rom: serialRom(0x81, dataA, { idle: true }) });
  const bus = a.bus;
  bus.write(0xff02, 0x83);
  eq(bus.read(0xff02) & 0x83, 0x83, '読み出し');
  let n = 0;
  while (bus.sc & 0x80) { bus.tick(); n++; }
  eq(n, 32, 'M-cycle');
  bus.write(0xff02, 0x81);
  n = 0;
  while (bus.sc & 0x80) { bus.tick(); n++; }
  eq(n, 1024, '通常速度');
});

t('DMGモードではSCのbit1は1として読める（従来どおり）', () => {
  const a = new GameBoy({ rom: serialRom(0x81, dataA, { idle: true, cgb: 0 }) });
  a.bus.write(0xff02, 0x01);
  eq(a.bus.read(0xff02), 0x7f);
});

// 実ROM（任意）: 2台をつないで起動し、返事待ちで固まらないこと
const rom1 = process.env.GOLD_ROM, rom2 = process.env.GOLD_ROM2 || rom1;
if (rom1 && fs.existsSync(rom1)) {
  t('実ROMを2台つないで600フレーム動かしても止まらない', () => {
    const a = new GameBoy({ rom: new Uint8Array(fs.readFileSync(rom1)), now: () => 0 });
    const b = new GameBoy({ rom: new Uint8Array(fs.readFileSync(rom2)), now: () => 0 });
    connectLocal(a, b);
    let fa = 0, fb = 0;
    for (let i = 0; i < 600; i++) { if (a.runFrame()) fa++; if (b.runFrame()) fb++; }
    if (fa < 590 || fb < 590) throw new Error(`フレームが進まない: ${fa} / ${fb}`);
  });
} else console.log('skip 実ROMの2台接続（GOLD_ROM未指定）');

console.log(`\n${pass} ok, ${fail} fail`);
process.exit(fail ? 1 : 0);
