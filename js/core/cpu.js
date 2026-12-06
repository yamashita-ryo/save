// Sharp LR35902 CPU。
//
// 参考資料（出典）:
//  - Pan Docs (https://gbdev.io/pandocs/) の CPU Instruction Set / Interrupts / halt bug / Power-Up Sequence
//  - gbdev.io/gb-opcodes/optables （命令のフラグとM-cycle数）
//  - Blargg の cpu_instrs / instr_timing（合否判定に使用）
//
// タイミング: メモリアクセスと内部遅延を、すべて1 M-cycle(4クロック)単位で bus.tick() に通す。
// アクセスは「そのM-cycleを進めてから」行う（周辺機器を先に進め、その後に値を読み書きする）。
// これは推測を含む選択で、Mooneye等の精度テストの結果で見直す。
//
// レジスタは Uint8Array(8) = [B, C, D, E, H, L, F, A]（命令の3bitレジスタ番号と同じ並び。6番は(HL)
// を表すので、配列上の6番はFとして使う）。

const FZ = 0x80, FN = 0x40, FH = 0x20, FC = 0x10;

export class CPU {
  constructor(bus) {
    this.bus = bus;
    this.r = new Uint8Array(8); // B C D E H L F A
    this.sp = 0xfffe;
    this.pc = 0x0100;
    this.ime = false;
    this.eiPend = 0;   // EIの効果は次の命令の後
    this.halted = false;
    this.haltBug = false;
    this.locked = false; // 未定義オペコードで固まった状態
  }

  // --- メモリアクセス（1 M-cycle消費） ---
  rd(a) { this.bus.tick(); return this.bus.read(a); }
  wr(a, v) { this.bus.tick(); this.bus.write(a, v); }
  internal() { this.bus.tick(); }
  fetch() {
    const v = this.rd(this.pc);
    if (this.haltBug) this.haltBug = false; else this.pc = (this.pc + 1) & 0xffff;
    return v;
  }
  imm8() { const v = this.rd(this.pc); this.pc = (this.pc + 1) & 0xffff; return v; }
  imm16() { const lo = this.imm8(); return lo | (this.imm8() << 8); }
  push16(v) {
    this.internal();
    this.sp = (this.sp - 1) & 0xffff; this.wr(this.sp, v >> 8);
    this.sp = (this.sp - 1) & 0xffff; this.wr(this.sp, v & 0xff);
  }
  pop16() {
    const lo = this.rd(this.sp); this.sp = (this.sp + 1) & 0xffff;
    const hi = this.rd(this.sp); this.sp = (this.sp + 1) & 0xffff;
    return lo | (hi << 8);
  }

  // --- レジスタ ---
  get af() { return (this.r[7] << 8) | this.r[6]; }
  get bc() { return (this.r[0] << 8) | this.r[1]; }
  get de() { return (this.r[2] << 8) | this.r[3]; }
  get hl() { return (this.r[4] << 8) | this.r[5]; }
  setBC(v) { this.r[0] = v >> 8; this.r[1] = v; }
  setDE(v) { this.r[2] = v >> 8; this.r[3] = v; }
  setHL(v) { this.r[4] = v >> 8; this.r[5] = v; }
  setAF(v) { this.r[7] = v >> 8; this.r[6] = v & 0xf0; }
  // 3bitレジスタ番号の読み書き（6 = (HL)）
  getR(i) { return i === 6 ? this.rd((this.r[4] << 8) | this.r[5]) : this.r[i]; }
  setR(i, v) { if (i === 6) this.wr((this.r[4] << 8) | this.r[5], v); else this.r[i] = v; }
  // 2bitのレジスタペア番号（0:BC 1:DE 2:HL 3:SP / PUSH,POP では 3:AF）
  getRP(i) { return i === 0 ? this.bc : i === 1 ? this.de : i === 2 ? this.hl : this.sp; }
  setRP(i, v) {
    if (i === 0) this.setBC(v); else if (i === 1) this.setDE(v);
    else if (i === 2) this.setHL(v); else this.sp = v;
  }

  cond(c) {
    const f = this.r[6];
    switch (c) {
      case 0: return (f & FZ) === 0;
      case 1: return (f & FZ) !== 0;
      case 2: return (f & FC) === 0;
      default: return (f & FC) !== 0;
    }
  }

  // --- ALU（Aに対する演算）。op: 0 ADD 1 ADC 2 SUB 3 SBC 4 AND 5 XOR 6 OR 7 CP ---
  alu(op, v) {
    const r = this.r;
    const a = r[7];
    let res, f;
    switch (op) {
      case 0: // ADD
        res = a + v;
        f = ((a & 15) + (v & 15) > 15 ? FH : 0) | (res > 255 ? FC : 0);
        break;
      case 1: { // ADC
        const c = (r[6] >> 4) & 1;
        res = a + v + c;
        f = ((a & 15) + (v & 15) + c > 15 ? FH : 0) | (res > 255 ? FC : 0);
        break;
      }
      case 2: case 7: // SUB, CP
        res = a - v;
        f = FN | ((a & 15) < (v & 15) ? FH : 0) | (res < 0 ? FC : 0);
        break;
      case 3: { // SBC
        const c = (r[6] >> 4) & 1;
        res = a - v - c;
        f = FN | ((a & 15) < (v & 15) + c ? FH : 0) | (res < 0 ? FC : 0);
        break;
      }
      case 4: res = a & v; f = FH; break;
      case 5: res = a ^ v; f = 0; break;
      default: res = a | v; f = 0; break;
    }
    res &= 0xff;
    if (res === 0) f |= FZ;
    r[6] = f;
    if (op !== 7) r[7] = res;
  }

  inc8(v) {
    const res = (v + 1) & 0xff;
    this.r[6] = (this.r[6] & FC) | (res === 0 ? FZ : 0) | ((v & 15) === 15 ? FH : 0);
    return res;
  }
  dec8(v) {
    const res = (v - 1) & 0xff;
    this.r[6] = (this.r[6] & FC) | FN | (res === 0 ? FZ : 0) | ((v & 15) === 0 ? FH : 0);
    return res;
  }

  addHL(v) {
    const hl = this.hl;
    const res = hl + v;
    this.r[6] = (this.r[6] & FZ) | (((hl & 0xfff) + (v & 0xfff)) > 0xfff ? FH : 0) | (res > 0xffff ? FC : 0);
    this.setHL(res & 0xffff);
    this.internal();
  }

  // SP+符号付き8bit。フラグはSPの下位8bitに対するキャリー（Pan Docs: ADD SP,e8 / LD HL,SP+e8）
  spPlus(e) {
    const sp = this.sp;
    const s = (e << 24) >> 24;
    this.r[6] = (((sp & 15) + (e & 15)) > 15 ? FH : 0) | (((sp & 0xff) + e) > 0xff ? FC : 0);
    return (sp + s) & 0xffff;
  }

  daa() {
    const r = this.r;
    let a = r[7];
    let f = r[6];
    let adj = 0;
    let carry = f & FC;
    if (f & FN) {
      if (f & FH) adj |= 0x06;
      if (carry) adj |= 0x60;
      a = (a - adj) & 0xff;
    } else {
      if ((f & FH) || (a & 15) > 9) adj |= 0x06;
      if (carry || a > 0x99) { adj |= 0x60; carry = FC; }
      a = (a + adj) & 0xff;
    }
    r[7] = a;
    r[6] = (f & FN) | carry | (a === 0 ? FZ : 0);
  }

  // CB プレフィックス命令
  cb() {
    const op = this.fetchCb();
    const i = op & 7;
    const grp = op >> 6;
    const r = this.r;
    if (grp === 0) {
      const v = this.getR(i);
      let res, c;
      switch ((op >> 3) & 7) {
        case 0: c = v >> 7; res = ((v << 1) | c) & 0xff; break;              // RLC
        case 1: c = v & 1; res = ((v >> 1) | (c << 7)) & 0xff; break;        // RRC
        case 2: c = v >> 7; res = ((v << 1) | ((r[6] >> 4) & 1)) & 0xff; break; // RL
        case 3: c = v & 1; res = ((v >> 1) | (((r[6] >> 4) & 1) << 7)) & 0xff; break; // RR
        case 4: c = v >> 7; res = (v << 1) & 0xff; break;                    // SLA
        case 5: c = v & 1; res = (v >> 1) | (v & 0x80); break;               // SRA
        case 6: c = 0; res = ((v << 4) | (v >> 4)) & 0xff; break;            // SWAP
        default: c = v & 1; res = v >> 1; break;                             // SRL
      }
      r[6] = (res === 0 ? FZ : 0) | (c ? FC : 0);
      this.setR(i, res);
    } else if (grp === 1) { // BIT（(HL)は読むだけ: 3 M-cycle）
      const v = this.getR(i);
      r[6] = (r[6] & FC) | FH | (v & (1 << ((op >> 3) & 7)) ? 0 : FZ);
    } else {
      const v = this.getR(i);
      const m = 1 << ((op >> 3) & 7);
      this.setR(i, grp === 2 ? v & ~m : v | m); // RES / SET
    }
  }
  fetchCb() { const v = this.rd(this.pc); this.pc = (this.pc + 1) & 0xffff; return v; }

  // 割り込みの受付: 5 M-cycle。上位バイトのpush後にIE/IFを再評価する
  // （Pan Docs "Interrupt Service Routine" / Mooneye ie_push の挙動。上位push中にIEが書き換わると
  // ベクタが変わる／キャンセルされて PC=0 になる）。
  interrupt() {
    const bus = this.bus;
    this.ime = false;
    this.internal();
    this.internal();
    this.sp = (this.sp - 1) & 0xffff;
    this.wr(this.sp, this.pc >> 8);
    const pending = bus.ie & bus.iflag & 0x1f;
    this.sp = (this.sp - 1) & 0xffff;
    let vec = 0;
    if (pending) {
      let bit = 0;
      while (!(pending & (1 << bit))) bit++;
      bus.iflag &= ~(1 << bit);
      vec = 0x40 + bit * 8;
    }
    this.wr(this.sp, this.pc & 0xff);
    this.pc = vec;
  }

  // 1命令（または1回の割り込み受付／HALT中の1M-cycle）を実行する
  step() {
    const bus = this.bus;
    if (this.locked) { bus.tick(); return; }
    if (bus.hdmaPending) bus.runHdma();
    if (this.halted) {
      bus.tick();
      if (bus.ie & bus.iflag & 0x1f) this.halted = false; else return;
    }
    if (this.ime && (bus.ie & bus.iflag & 0x1f)) {
      this.interrupt();
      return;
    }
    const op = this.fetch();
    this.exec(op);
    if (this.eiPend && --this.eiPend === 0) this.ime = true;
  }

  exec(op) {
    const r = this.r;
    if (op >= 0x40 && op < 0xc0) {
      if (op < 0x80) { // LD r,r'（0x76はHALT）
        if (op === 0x76) { this.halt(); return; }
        this.setR((op >> 3) & 7, this.getR(op & 7));
      } else {
        this.alu((op >> 3) & 7, this.getR(op & 7));
      }
      return;
    }
    switch (op) {
      case 0x00: return; // NOP
      case 0x01: case 0x11: case 0x21: case 0x31: // LD rr,nn
        this.setRP(op >> 4, this.imm16()); return;
      case 0x02: this.wr(this.bc, r[7]); return;
      case 0x12: this.wr(this.de, r[7]); return;
      case 0x22: { const h = this.hl; this.wr(h, r[7]); this.setHL((h + 1) & 0xffff); return; }
      case 0x32: { const h = this.hl; this.wr(h, r[7]); this.setHL((h - 1) & 0xffff); return; }
      case 0x0a: r[7] = this.rd(this.bc); return;
      case 0x1a: r[7] = this.rd(this.de); return;
      case 0x2a: { const h = this.hl; r[7] = this.rd(h); this.setHL((h + 1) & 0xffff); return; }
      case 0x3a: { const h = this.hl; r[7] = this.rd(h); this.setHL((h - 1) & 0xffff); return; }
      case 0x03: case 0x13: case 0x23: case 0x33: // INC rr
        this.setRP(op >> 4, (this.getRP(op >> 4) + 1) & 0xffff); this.internal(); return;
      case 0x0b: case 0x1b: case 0x2b: case 0x3b: // DEC rr
        this.setRP(op >> 4, (this.getRP(op >> 4) - 1) & 0xffff); this.internal(); return;
      case 0x04: case 0x0c: case 0x14: case 0x1c: case 0x24: case 0x2c: case 0x34: case 0x3c: {
        const i = (op >> 3) & 7; this.setR(i, this.inc8(this.getR(i))); return;
      }
      case 0x05: case 0x0d: case 0x15: case 0x1d: case 0x25: case 0x2d: case 0x35: case 0x3d: {
        const i = (op >> 3) & 7; this.setR(i, this.dec8(this.getR(i))); return;
      }
      case 0x06: case 0x0e: case 0x16: case 0x1e: case 0x26: case 0x2e: case 0x36: case 0x3e:
        this.setR((op >> 3) & 7, this.imm8()); return;
      case 0x07: { // RLCA
        const c = r[7] >> 7; r[7] = ((r[7] << 1) | c) & 0xff; r[6] = c ? FC : 0; return;
      }
      case 0x0f: { // RRCA
        const c = r[7] & 1; r[7] = (r[7] >> 1) | (c << 7); r[6] = c ? FC : 0; return;
      }
      case 0x17: { // RLA
        const c = r[7] >> 7; r[7] = ((r[7] << 1) | ((r[6] >> 4) & 1)) & 0xff; r[6] = c ? FC : 0; return;
      }
      case 0x1f: { // RRA
        const c = r[7] & 1; r[7] = (r[7] >> 1) | (((r[6] >> 4) & 1) << 7); r[6] = c ? FC : 0; return;
      }
      case 0x08: { // LD (nn),SP
        const a = this.imm16(); this.wr(a, this.sp & 0xff); this.wr((a + 1) & 0xffff, this.sp >> 8); return;
      }
      case 0x09: case 0x19: case 0x29: case 0x39: this.addHL(this.getRP(op >> 4)); return;
      case 0x10: // STOP（2バイト命令。CGBではKEY1の速度切替要求を実行）
        this.imm8(); this.bus.stop(); return;
      case 0x18: { const e = this.imm8(); this.pc = (this.pc + ((e << 24) >> 24)) & 0xffff; this.internal(); return; }
      case 0x20: case 0x28: case 0x30: case 0x38: {
        const e = this.imm8();
        if (this.cond((op >> 3) & 3)) { this.pc = (this.pc + ((e << 24) >> 24)) & 0xffff; this.internal(); }
        return;
      }
      case 0x27: this.daa(); return;
      case 0x2f: r[7] ^= 0xff; r[6] |= FN | FH; return; // CPL
      case 0x37: r[6] = (r[6] & FZ) | FC; return;       // SCF
      case 0x3f: r[6] = (r[6] & FZ) | ((r[6] & FC) ^ FC); return; // CCF
      case 0xc0: case 0xc8: case 0xd0: case 0xd8:
        this.internal();
        if (this.cond((op >> 3) & 3)) { this.pc = this.pop16(); this.internal(); }
        return;
      case 0xc9: this.pc = this.pop16(); this.internal(); return;
      case 0xd9: this.pc = this.pop16(); this.internal(); this.ime = true; this.eiPend = 0; return; // RETI
      case 0xc1: this.setBC(this.pop16()); return;
      case 0xd1: this.setDE(this.pop16()); return;
      case 0xe1: this.setHL(this.pop16()); return;
      case 0xf1: this.setAF(this.pop16()); return;
      case 0xc5: this.push16(this.bc); return;
      case 0xd5: this.push16(this.de); return;
      case 0xe5: this.push16(this.hl); return;
      case 0xf5: this.push16(this.af); return;
      case 0xc2: case 0xca: case 0xd2: case 0xda: {
        const a = this.imm16();
        if (this.cond((op >> 3) & 3)) { this.pc = a; this.internal(); }
        return;
      }
      case 0xc3: { const a = this.imm16(); this.pc = a; this.internal(); return; }
      case 0xe9: this.pc = this.hl; return;
      case 0xc4: case 0xcc: case 0xd4: case 0xdc: {
        const a = this.imm16();
        if (this.cond((op >> 3) & 3)) { this.push16(this.pc); this.pc = a; }
        return;
      }
      case 0xcd: { const a = this.imm16(); this.push16(this.pc); this.pc = a; return; }
      case 0xc6: case 0xce: case 0xd6: case 0xde: case 0xe6: case 0xee: case 0xf6: case 0xfe:
        this.alu((op >> 3) & 7, this.imm8()); return;
      case 0xc7: case 0xcf: case 0xd7: case 0xdf: case 0xe7: case 0xef: case 0xf7: case 0xff:
        this.push16(this.pc); this.pc = op & 0x38; return;
      case 0xcb: this.cb(); return;
      case 0xe0: this.wr(0xff00 | this.imm8(), r[7]); return;
      case 0xf0: r[7] = this.rd(0xff00 | this.imm8()); return;
      case 0xe2: this.wr(0xff00 | r[1], r[7]); return;
      case 0xf2: r[7] = this.rd(0xff00 | r[1]); return;
      case 0xea: this.wr(this.imm16(), r[7]); return;
      case 0xfa: r[7] = this.rd(this.imm16()); return;
      case 0xe8: { // ADD SP,e8（合計4 M-cycle）
        const e = this.imm8(); this.sp = this.spPlus(e); this.internal(); this.internal(); return;
      }
      case 0xf8: { const e = this.imm8(); this.setHL(this.spPlus(e)); this.internal(); return; }
      case 0xf9: this.sp = this.hl; this.internal(); return;
      case 0xf3: this.ime = false; this.eiPend = 0; return; // DI（EIの保留も取り消す）
      case 0xfb: if (this.eiPend === 0) this.eiPend = 2; return; // EI: 次の命令の後で有効
      default:
        // 未定義オペコード(D3 DB DD E3 E4 EB EC ED F4 FC FD): 実機は固まる
        this.locked = true; return;
    }
  }

  // HALT。Pan Docs "halt bug": IME=0 で割り込みが保留中のとき、HALTせず次のバイトを2回読む。
  halt() {
    const bus = this.bus;
    if (bus.ie & bus.iflag & 0x1f) {
      if (!this.ime) this.haltBug = true;
      // IME=1 の場合はHALTに入らず割り込みへ（実機はこの場合 PC が進んだ状態で割り込みを受ける）
    } else {
      this.halted = true;
    }
  }
}
