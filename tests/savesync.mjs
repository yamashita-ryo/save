// セーブ連携のテスト（node tests/savesync.mjs）。コア(GameBoy)＋SaveSync＋偽のstoreで、
// 「SRAM書き込み → commitSave呼び出し」「再起動で読み込み」「失敗時の再試行」を確認する。
import { GameBoy } from '../js/core/gameboy.js';
import { SaveSync } from '../js/savesync.js';
import { advance, newRtc } from '../js/rtc.js';

let pass = 0, fail = 0;
const t = async (name, fn) => {
  try { await fn(); console.log('ok  ', name); pass++; } catch (e) { console.log('FAIL', name, '—', e.message); fail++; }
};
const eq = (a, b, m = '') => { if (a !== b) throw new Error(`${m} 期待=${b} 実際=${a}`); };

// MBC3+TIMER+RAM+BATTERY のROM。起動するたびに SRAM[0] を1増やし、SRAM[1]=0x5A を書いて無限ループする。
function makeRom() {
  const rom = new Uint8Array(0x10000);
  const code = [
    0xc3, 0x50, 0x01,                   // 0100: JP 0150
  ];
  rom.set(code, 0x100);
  rom.set([
    0x3e, 0x0a, 0xea, 0x00, 0x00,       // LD A,0A ; LD (0000),A   RAM有効
    0xfa, 0x00, 0xa0,                   // LD A,(A000)
    0x3c,                               // INC A
    0xea, 0x00, 0xa0,                   // LD (A000),A
    0x3e, 0x5a, 0xea, 0x01, 0xa0,       // LD A,5A ; LD (A001),A
    0x18, 0xfe,                         // JR -2
  ], 0x150);
  rom[0x143] = 0x80; rom[0x147] = 0x10; rom[0x148] = 1; rom[0x149] = 3;
  return rom;
}
const game = { id: 'g1', title: 'T', name: 't.gbc' };
const fakeStore = () => {
  const s = { calls: [], saved: null, failNext: 0 };
  s.commitSave = async (rec, opts) => {
    s.calls.push({ rec, opts });
    if (s.failNext > 0) { s.failNext--; throw new Error('quota'); }
    s.saved = rec;
  };
  return s;
};
const boot = (saved, now = () => Date.now()) => {
  const gb = new GameBoy({ rom: makeRom(), sram: saved?.sram ?? null, rtc: saved?.rtc ? advance(saved.rtc, Math.floor(now() / 1000)) : null, now });
  return gb;
};

await t('SRAM書き込み → 数秒のデバウンス後に commitSave（最初だけ履歴あり）', async () => {
  const gb = boot(null); const store = fakeStore(); const st = [];
  const sync = new SaveSync({ gb, game, store, onStatus: (s) => st.push(s.kind) });
  gb.runFrame();
  let t0 = 1000; sync.poll(t0);
  eq(store.calls.length, 0, '直後は保存しない');
  sync.poll(t0 + 2900); eq(store.calls.length, 0, '3秒未満');
  sync.poll(t0 + 3000); await sync.inflight;
  eq(store.calls.length, 1); eq(store.saved.sram[0], 1); eq(store.saved.sram[1], 0x5a);
  eq(store.saved.sram.length, 32768); eq(store.saved.hasTimer, true); eq(store.saved.source, 'emulator');
  eq(store.calls[0].opts.keepHistory, true, '最初の保存は履歴に退避');
  eq(st[0], 'ok');
  // 変更が無ければ保存しない
  sync.poll(t0 + 20000); eq(store.calls.length, 1);
});
await t('2回目以降は keepHistory:false', async () => {
  const gb = boot(null); const store = fakeStore();
  const sync = new SaveSync({ gb, game, store });
  gb.runFrame(); sync.poll(0); sync.poll(3000); await sync.inflight;
  gb.bus.write(0xa010, 0x77); // ゲームが書いたことにする
  sync.poll(4000); sync.poll(7000); await sync.inflight;
  eq(store.calls.length, 2); eq(store.calls[1].opts.keepHistory, false); eq(store.saved.sram[0x10], 0x77);
});
await t('書き込みが続いても、最初の変更から15秒以内には保存', async () => {
  const gb = boot(null); const store = fakeStore();
  const sync = new SaveSync({ gb, game, store });
  gb.runFrame(); sync.poll(0);
  for (let t0 = 1000; t0 < 15000; t0 += 1000) { gb.bus.write(0xa020, t0 >> 8 ^ t0); sync.poll(t0); }
  eq(store.calls.length, 0, '14秒時点');
  gb.bus.write(0xa021, 9); sync.poll(15000); await sync.inflight;
  eq(store.calls.length, 1);
});
await t('flushNow（画面が隠れたとき）は待たずに保存', async () => {
  const gb = boot(null); const store = fakeStore();
  const sync = new SaveSync({ gb, game, store });
  gb.runFrame();
  const ok = await sync.flushNow();
  eq(ok, true); eq(store.calls.length, 1); eq(store.saved.sram[0], 1);
});
await t('再起動: 保存したSRAMを読み込み、続きから（カウンタ+1）', async () => {
  const store = fakeStore();
  let gb = boot(null); let sync = new SaveSync({ gb, game, store }); gb.runFrame(); await sync.flushNow();
  gb = boot(store.saved); sync = new SaveSync({ gb, game, store }); gb.runFrame(); await sync.flushNow();
  eq(store.saved.sram[0], 2, '2回目の起動');
  gb = boot(store.saved); gb.runFrame(); eq(gb.getSram()[0], 3);
});
await t('保存失敗 → エラー通知 → 再試行で成功', async () => {
  const gb = boot(null); const store = fakeStore(); const st = [];
  const sync = new SaveSync({ gb, game, store, onStatus: (s) => st.push(s.kind) });
  store.failNext = 1;
  gb.runFrame(); sync.poll(0); sync.poll(3000); await sync.inflight;
  eq(st.join(), 'error'); eq(sync.pending, true);
  sync.poll(5000); eq(store.calls.length, 1, '再試行間隔の前');
  sync.poll(8000); await sync.inflight;
  eq(store.calls.length, 2); eq(st.join(), 'error,ok'); eq(store.saved.sram[0], 1);
  eq(sync.pending, false);
});
await t('flushNow が失敗したら false を返す（閉じる前に警告できる）', async () => {
  const gb = boot(null); const store = fakeStore(); store.failNext = 1;
  const sync = new SaveSync({ gb, game, store });
  gb.runFrame(); eq(await sync.flushNow(), false);
  eq(await sync.flushNow(), true);
});
await t('保存中に進んだ変更も、次の保存に入る', async () => {
  const gb = boot(null); const store = fakeStore();
  const sync = new SaveSync({ gb, game, store });
  gb.runFrame(); sync.poll(0); sync.poll(3000); // 保存開始（awaitしない）
  gb.bus.write(0xa030, 0x33); sync.poll(3100);
  await sync.inflight; sync.poll(6200); await sync.inflight;
  eq(store.calls.length, 2); eq(store.saved.sram[0x30], 0x33); eq(store.calls[0].rec.sram[0x30], 0, '1回目のスナップショットは書き込み前');
});
await t('RTC: 保存値は実時間まで進めた値。次回読み込みで経過時間が足される', async () => {
  const now = { v: 1_000_000_000_000 };
  const store = fakeStore();
  let gb = boot({ sram: null, rtc: newRtc(1_000_000_000) }, () => now.v);
  const sync = new SaveSync({ gb, game, store, now: () => now.v });
  gb.runFrame(); now.v += 90_000; // 90秒プレイ
  gb.bus.write(0x4000, 0x08); gb.bus.write(0xa000, 5); // RTC秒レジスタへ書き込み（dirtyになる）
  await sync.flushNow();
  const saved = store.saved;
  eq(saved.hasTimer, true); eq(saved.rtc.timestamp, 1_000_000_000 + 90, '保存時刻');
  now.v += 3600 * 1000; // 閉じている間に1時間
  const reloaded = advance(saved.rtc, Math.floor(now.v / 1000));
  eq(reloaded.h, 1, '1時間進む');
});
await t('RTCのラッチだけではdirtyにならない', async () => {
  const gb = boot(null);
  gb.runFrame(); gb.clearDirty();
  gb.bus.write(0x6000, 0); gb.bus.write(0x6000, 1);
  eq(gb.rtcDirty, false);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
