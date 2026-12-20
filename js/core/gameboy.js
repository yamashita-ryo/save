// エミュレーター本体の公開インターフェース（DOM非依存）。
//   const gb = new GameBoy({ rom, sram, rtc, now });
//   gb.runFrame(); gb.framebuffer; gb.setButtons(mask); ...
// M1時点: CPU/タイマー/割り込み/シリアル。他のメンバーはM2以降で追加する。

import { Bus } from './bus.js';
import { CPU } from './cpu.js';

const FRAME_CYCLES = 70224; // 1フレームのCPUクロック数（通常速度。倍速時は2倍のCPUクロック）

export class GameBoy {
  // model: 'cgb'（既定）| 'dmg'。テストROM用にDMGも選べる。
  constructor({ rom, sram = null, rtc = null, now = Date.now, model = 'cgb' } = {}) {
    this.bus = new Bus(rom, sram, { model, rtc, now });
    this.cpu = new CPU(this.bus);
    this.now = now;
    this.model = model;
    this.bootRegisters();
  }

  // ブートROMを使わず、ブート完了直後のレジスタ値で開始する。
  // 出典: Pan Docs "Power-Up Sequence"（CPU registers）。
  //   DMG: A=$01 F=$B0 BC=$0013 DE=$00D8 HL=$014D SP=$FFFE PC=$0100
  //   CGB: A=$11 F=$80 BC=$0000 DE=$FF56(CGBモードのカート)/$0008(DMG互換) HL=$000D/$007C SP=$FFFE PC=$0100
  //   （BがCGB本体では0、GBAでは1になる。ここでは0）
  bootRegisters() {
    const c = this.cpu;
    if (this.model === 'dmg') {
      c.setAF(0x01b0); c.setBC(0x0013); c.setDE(0x00d8); c.setHL(0x014d);
    } else {
      c.setAF(0x1180); c.setBC(0x0000);
      if (this.bus.cgb) { c.setDE(0xff56); c.setHL(0x000d); }
      else { c.setDE(0x0008); c.setHL(0x007c); }
    }
    c.sp = 0xfffe; c.pc = 0x0100;
  }

  // 次のVBlank開始（=1フレーム分の描画完了）まで進める。LCD消灯中は1フレーム分のサイクルで区切る。
  // 通信ケーブルで相手の返事を待っている間は、命令の区切りで止めてfalseを返す（続きは次の呼び出しで進む）。
  runFrame() {
    const bus = this.bus, ppu = bus.ppu;
    const limit = bus.cycles + (FRAME_CYCLES >> 2) * (bus.doubleSpeed ? 2 : 1) * 2;
    ppu.frameDone = false;
    while (!ppu.frameDone && bus.cycles < limit) {
      if (bus.linkWait) return false;
      this.cpu.step();
    }
    return true;
  }

  // M-cycleで数えてn進める（2台を交互に少しずつ動かす用）。返事待ちで止まったらfalse
  runCycles(n) {
    const bus = this.bus, end = bus.cycles + n;
    while (bus.cycles < end) {
      if (bus.linkWait) return false;
      this.cpu.step();
    }
    return true;
  }

  // --- 通信ケーブル（js/core/link.js） ---
  // link.send(type, byte) で相手へ送り、相手から届いたものは linkRecv(type, byte) で渡す。
  // yieldOnCollision: 両方が同時に親になったとき先に引く側（2台のうち片方だけtrueにする。ネット越しではゲスト側）
  connectLink(link, { yieldOnCollision = false } = {}) { this.bus.linkConnect(link, yieldOnCollision); }
  disconnectLink() { this.bus.linkDisconnect(); }
  linkRecv(type, byte) { this.bus.linkRecv(type, byte); }
  linkAbort() { this.bus.linkAbort(); }
  get linkWaiting() { return this.bus.linkWait; }

  // 生成済みの音声を out（Float32Array、L,R交互）へ取り出し、書いたフレーム数を返す
  drainAudio(out) { return this.bus.apu.drain(out); }
  // mask: bit0 A, 1 B, 2 Select, 3 Start, 4 右, 5 左, 6 上, 7 下（1=押下）
  setButtons(mask) { this.bus.setButtons(mask); }
  setAudioRate(rate) { this.bus.apu.setRate(rate); }

  get framebuffer() { return this.bus.ppu.framebuffer; }
  get sramDirty() { return this.bus.cart.ramDirty; }
  getSram() { return this.bus.cart.ram; }
  // 実時間まで進めたRTC（js/rtc.js の形式。MBC3+TIMER以外はnull）
  getRtc() { return this.bus.cart.getRtc(); }
  get rtcDirty() { return this.bus.cart.rtcDirty; }
  clearDirty() { this.bus.cart.ramDirty = false; this.bus.cart.rtcDirty = false; }
}
