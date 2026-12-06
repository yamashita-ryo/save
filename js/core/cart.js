// カートリッジ（ヘッダ解析とMBC）。
// 出典: Pan Docs "The Cartridge Header" / "MBCs"（MBC1, MBC3, MBC5）。
// 未対応: MBC2, MBC6/7, HuC, MMM01, MBC1マルチカート。

import { advance, newRtc } from '../rtc.js';

export function parseHeader(rom) {
  const type = rom[0x147];
  const romSizes = { 0: 32768, 1: 65536, 2: 131072, 3: 262144, 4: 524288, 5: 1048576, 6: 2097152, 7: 4194304, 8: 8388608 };
  const ramSizes = [0, 2048, 8192, 32768, 131072, 65536];
  return {
    type,
    cgbFlag: rom[0x143],
    romBytes: romSizes[rom[0x148]] ?? rom.length,
    ramBytes: ramSizes[rom[0x149]] ?? 0,
    // MBC3+TIMER: 0x0F, 0x10
    hasTimer: type === 0x0f || type === 0x10,
  };
}

const DH_MASK = 0xc1; // 日の9bit目・停止・桁あふれ

export class Cart {
  // now: () => ミリ秒。RTCは実時間で進める（エミュレートしたサイクルでは進めない）。
  constructor(rom, sram, rtc, now = Date.now) {
    this.rom = rom;
    this.header = parseHeader(rom);
    const t = this.header.type;
    this.mbc = t === 0 ? 0 : (t >= 1 && t <= 3) ? 1 : (t >= 0x0f && t <= 0x13) ? 3 : (t >= 0x19 && t <= 0x1e) ? 5 : -1;
    if (this.mbc < 0) throw new Error(`未対応のカートリッジタイプ: 0x${t.toString(16)}`);
    this.ram = new Uint8Array(this.header.ramBytes);
    if (sram) this.ram.set(sram.subarray(0, this.ram.length));
    this.hasRam = this.ram.length > 0;
    this.romBankCount = Math.max(2, this.header.romBytes >> 14);
    this.ramBankCount = Math.max(1, this.ram.length >> 13);
    this.romBank = 1;
    this.ramBank = 0;    // MBC1: 上位2bitレジスタ / MBC3: 0-3=RAM, 8-C=RTC / MBC5: 0-F
    this.ramEnable = false;
    this.mode = 0;       // MBC1のバンクモード
    this.ramDirty = false;
    // MBC3 RTC
    this.now = now;
    this.hasTimer = this.header.hasTimer;
    this.rtc = this.hasTimer ? { ...(rtc ?? newRtc(this.nowSec())) } : null;
    this.rtcDirty = false;
    this.latchPrev = 0xff;
  }

  nowSec() { return Math.floor(this.now() / 1000); }

  // RTCの現在値を実時間まで進める（停止中・時計の巻き戻りは js/rtc.js の advance が扱う）
  syncRtc() { this.rtc = advance(this.rtc, this.nowSec()); }
  getRtc() { return this.hasTimer ? advance(this.rtc, this.nowSec()) : null; }

  read(a) {
    if (a < 0x4000) {
      if (this.mbc === 1 && this.mode === 1) {
        // MBC1のモード1: 上位2bitが0x0000-0x3FFFにも効く（大容量ROM用）
        return this.rom[(((this.ramBank << 5) % this.romBankCount) << 14) | a] ?? 0xff;
      }
      return this.rom[a];
    }
    const bank = this.mbc === 1 ? (this.romBank & 0x1f) | (this.ramBank << 5) : this.romBank;
    return this.rom[((bank % this.romBankCount) << 14) | (a & 0x3fff)] ?? 0xff;
  }

  readRam(a) {
    if (!this.ramEnable) return 0xff;
    if (this.mbc === 3 && this.ramBank >= 8) {
      if (!this.hasTimer || this.ramBank > 0x0c) return 0xff;
      const r = this.rtc; // 読み出しはラッチ値
      switch (this.ramBank) {
        case 8: return r.ls; case 9: return r.lm; case 10: return r.lh; case 11: return r.ldl;
        default: return r.ldh;
      }
    }
    if (!this.hasRam) return 0xff;
    const bank = this.mbc === 1 ? (this.mode === 1 ? this.ramBank : 0) : this.ramBank;
    return this.ram[((bank % this.ramBankCount) << 13) | (a & 0x1fff)] ?? 0xff;
  }

  writeRam(a, v) {
    if (!this.ramEnable) return;
    if (this.mbc === 3 && this.ramBank >= 8) {
      if (!this.hasTimer || this.ramBank > 0x0c) return;
      this.syncRtc(); // 書き込み前に実時間まで進めてから、該当レジスタだけを置き換える
      const r = this.rtc;
      switch (this.ramBank) {
        case 8: r.s = v & 0x3f; break;
        case 9: r.m = v & 0x3f; break;
        case 10: r.h = v & 0x1f; break;
        case 11: r.dl = v; break;
        default: r.dh = v & DH_MASK; break;
      }
      this.rtcDirty = true;
      return;
    }
    if (!this.hasRam) return;
    const bank = this.mbc === 1 ? (this.mode === 1 ? this.ramBank : 0) : this.ramBank;
    const i = ((bank % this.ramBankCount) << 13) | (a & 0x1fff);
    if (i < this.ram.length && this.ram[i] !== v) { this.ram[i] = v; this.ramDirty = true; }
  }

  write(a, v) {
    switch (this.mbc) {
      case 1:
        switch (a >> 13) {
          case 0: this.ramEnable = (v & 0x0f) === 0x0a; break;
          case 1: this.romBank = (v & 0x1f) || 1; break; // 0は1として扱う
          case 2: this.ramBank = v & 3; break;
          default: this.mode = v & 1; break;
        }
        break;
      case 3:
        switch (a >> 13) {
          case 0: this.ramEnable = (v & 0x0f) === 0x0a; break;
          case 1: this.romBank = (v & 0x7f) || 1; break;
          case 2: this.ramBank = v; break; // 0-3: RAM, 8-C: RTC。他の値はアクセス不可として扱う（Pan Docsに明確な記述なし。推測）
          default:
            // ラッチ: 0x00 を書いた後に 0x01 を書くと、現在値をラッチ値へコピー
            if (this.hasTimer) {
              if (this.latchPrev === 0 && v === 1) {
                this.syncRtc();
                const r = this.rtc;
                r.ls = r.s; r.lm = r.m; r.lh = r.h; r.ldl = r.dl; r.ldh = r.dh;
                // ラッチは頻繁に行われ、時間の経過は保存時刻で復元できるので、dirtyにはしない
              }
              this.latchPrev = v;
            }
            break;
        }
        break;
      case 5:
        switch (a >> 12) {
          case 0: case 1: this.ramEnable = v === 0x0a; break; // MBC5は値が0x0Aちょうどのときのみ有効
          case 2: this.romBank = (this.romBank & 0x100) | v; break;
          case 3: this.romBank = (this.romBank & 0xff) | ((v & 1) << 8); break; // バンク0も選べる
          case 4: case 5: this.ramBank = v & 0x0f; break;
          default: break;
        }
        break;
      default: break;
    }
  }
}
