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

t('両方が親（衝突）: 子がいないのと同じく、両方とも0xFFを受け取る', () => {
  const a = new GameBoy({ rom: serialRom(0x81, dataA) });
  const b = new GameBoy({ rom: serialRom(0x81, dataB) });
  connectLocal(a, b);
  runPair(a, b, 17556 * 10);
  eq(finished(a) && finished(b), true, '両方終了');
  const ff = hex(new Uint8Array(16).fill(0xff));
  eq(hex(recv(a)), ff); eq(hex(recv(b)), ff);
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
function delayedPair(a, b, delay, { yieldB = true } = {}) {
  const q = [];
  let now = 0;
  a.connectLink({ send: (ty, v) => q.push({ at: now + delay, to: b, ty, v }) });
  b.connectLink({ send: (ty, v) => q.push({ at: now + delay, to: a, ty, v }) }, { yieldOnCollision: yieldB });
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

t('遅延あり・両方が親: 返事待ちで止まらず、両方とも0xFFを受け取る', () => {
  const a = new GameBoy({ rom: serialRom(0x81, dataA) });
  const b = new GameBoy({ rom: serialRom(0x81, dataB) });
  const p = delayedPair(a, b, 40);
  p.run(154 * 200);
  eq(finished(a) && finished(b), true, '両方終了');
  const ff = hex(new Uint8Array(16).fill(0xff));
  eq(hex(recv(a)), ff); eq(hex(recv(b)), ff);
});

// ポケモン金銀と同じつなぎ方: 「親として1を送る→2が返れば親」「だめなら子として2を用意し、
// 約1.6フレーム待って1が届けば子」を繰り返す。決まった役割（1=親, 2=子）を0xC000に書く。
function handshakeRom() {
  const rom = new Uint8Array(0x8000);
  rom.set([0x00, 0xc3, 0x50, 0x01], 0x100);
  rom[0x143] = 0x80;
  rom.set([
    0xf3,                                     // 0150 di
    0x3e, 0x01, 0xe0, 0x01, 0x3e, 0x81, 0xe0, 0x02, // 0151 親として1を送る
    0xf0, 0x02, 0xcb, 0x7f, 0x20, 0xfa,       // 0159 終わるまで待つ
    0xf0, 0x01, 0xfe, 0x02, 0x28, 0x22,       // 015F 2が返れば親(0187)
    0x3e, 0x02, 0xe0, 0x01, 0x3e, 0x80, 0xe0, 0x02, // 0165 子として2を用意
    0x01, 0x00, 0x08,                         // 016D ld bc,0800
    0xf0, 0x02, 0xcb, 0x7f, 0x28, 0x07,       // 0170 届いたら 017D へ
    0x0b, 0x78, 0xb1, 0x20, 0xf5,             // 0176 bcが0になるまで待つ
    0x18, 0xd4,                               // 017B 最初から
    0xf0, 0x01, 0xfe, 0x01, 0x20, 0xce,       // 017D 1でなければ最初から
    0x3e, 0x02, 0x18, 0x02,                   // 0183 子
    0x3e, 0x01,                               // 0187 親
    0xea, 0x00, 0xc0, 0x18, 0xfe,             // 0189 書いて止まる
  ], 0x150);
  return rom;
}
const role = (gb) => gb.bus.wram[0];

t('つなぎ方の交互試行（ローカル・同じタイミング）: 親と子が決まる', () => {
  const a = new GameBoy({ rom: handshakeRom() }), b = new GameBoy({ rom: handshakeRom() });
  connectLocal(a, b);
  runPair(a, b, 17556 * 60);
  eq([role(a), role(b)].sort().join(), '1,2', '役割');
});
for (const delay of [1, 92, 300]) {
  t(`つなぎ方の交互試行（遅延${delay}走査線・同じタイミング）: 衝突し続けず親と子が決まる`, () => {
    const a = new GameBoy({ rom: handshakeRom() }), b = new GameBoy({ rom: handshakeRom() });
    const p = delayedPair(a, b, delay);
    p.run(154 * 120);
    eq([role(a), role(b)].sort().join(), '1,2', '役割');
  });
}
t('（比較）引く側がいないと、遅延ありでは同じタイミングで衝突し続ける', () => {
  const a = new GameBoy({ rom: handshakeRom() }), b = new GameBoy({ rom: handshakeRom() });
  const p = delayedPair(a, b, 92, { yieldB: false });
  p.run(154 * 120);
  eq(role(a), 0, 'Aは決まらない'); eq(role(b), 0, 'Bは決まらない');
});

t('衝突で引く側: 相手のクロックを保留し、自分の送信が0xFFで終わって子になった時点で交換する', () => {
  const b = new GameBoy({ rom: serialRom(0x81, dataB, { idle: true }) });
  const sent = [];
  b.connectLink({ send: (ty, v) => sent.push([ty, v]) }, { yieldOnCollision: true });
  const bus = b.bus;
  bus.write(0xff01, 0x01); bus.write(0xff02, 0x81);   // 親として1を送る
  while (!b.linkWaiting) bus.tick();
  b.linkRecv(LINK_CLK, 0x01);                          // 相手も親（衝突）→ 保留
  eq(sent.filter(([ty]) => ty === LINK_ACK).length, 0, 'まだ返事しない');
  b.linkRecv(LINK_ACK, 0xff);                          // こちらの送信は0xFFで終わる
  eq(bus.sb, 0xff); eq(b.linkWaiting, false);
  bus.write(0xff01, 0x02); bus.write(0xff02, 0x80);   // ゲームが子になる
  for (let i = 0; i < 1024; i++) bus.tick();           // 前の転送から間隔があくと交換される
  eq(bus.sb, 0x01, '相手の1を受け取る');
  const ack = sent.find(([ty]) => ty === LINK_ACK);
  eq(ack[1], 0x02, '相手には子として用意した2を返す');
});

t('衝突で引かない側（ホスト）: 相手のクロックには0xFFを返す', () => {
  const a = new GameBoy({ rom: serialRom(0x81, dataA, { idle: true }) });
  const sent = [];
  a.connectLink({ send: (ty, v) => sent.push([ty, v]) });
  a.bus.write(0xff01, 0x01); a.bus.write(0xff02, 0x81);
  while (!a.linkWaiting) a.bus.tick();
  a.linkRecv(LINK_CLK, 0x01);
  eq(sent[1][0], LINK_ACK); eq(sent[1][1], 0xff); eq(a.linkWaiting, true, '自分の返事は待ち続ける');
});

t('返事待ちのまま切断すると、0xFFを受け取って再開する', () => {
  const a = new GameBoy({ rom: serialRom(0x81, dataA) });
  a.connectLink({ send: () => {} }); // 返事をしない相手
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
  a.connectLink({ send: (ty, v) => sent.push([ty, v]) });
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

t('子: 続けて届いたバイトは、前の転送から1バイト分の間隔があくまで受け取らない', () => {
  const b = new GameBoy({ rom: serialRom(0x80, dataB, { idle: true }) });
  const sent = [];
  b.connectLink({ send: (ty, v) => sent.push([ty, v]) });
  const bus = b.bus;
  bus.write(0xff01, 0x11); bus.write(0xff02, 0x80);
  b.linkRecv(LINK_CLK, 0x21);
  eq(bus.sb, 0x21, '1バイト目はすぐ受け取る');
  b.linkRecv(LINK_CLK, 0x22);                        // 子が動く前に、次のバイトが届く
  bus.write(0xff01, 0x12); bus.write(0xff02, 0x80); // 割り込み処理が次の受信を準備する
  eq(bus.sb, 0x12, '準備した直後にはまだ受け取らない');
  eq(sent.length, 1, 'まだ返事しない');
  let n = 0;
  while (bus.sc & 0x80 && n < 5000) { bus.tick(); n++; }
  eq(bus.sb, 0x22, '間隔があいたら受け取る');
  eq(n, 1024, '間隔（M-cycle）');
  eq(sent.length, 2); eq(sent[1][1], 0x12, '準備した値を返す');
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
