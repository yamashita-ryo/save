// APU（4チャンネル、フレームシーケンサ、ミキシング、リサンプリング）。
//
// 出典: Pan Docs "Audio Overview", "Audio Registers", "Audio details"（Obscure Behavior を含む）、
//       Blargg の dmg_sound / cgb_sound（合否判定に使用）。
// 時間: APUは常に 2^22 Hz で動く（倍速時もCPU側のクロックだけが2倍）。tick(clocks) の clocks は
//       1 M-cycleあたり、通常速度で4、倍速で2。フレームシーケンサはDIVのbit12（倍速はbit13）の立ち下がりで進む。
// 出力: 区間平均（ボックスフィルタ）でダウンサンプルし、ハイパスフィルタでDCを除いて、
//       ステレオ交互配置のFloat32のリングバッファに積む。
//
// 推測・未再現:
//   - エンベロープの「ゾンビモード」（動作中にNRx2を書き換える挙動）は未再現
//   - 波形チャンネルのトリガー直後の遅延、周波数タイマの下位ビットの癖は未再現
//   - 波形RAMは、ch3が動作中はCGB式（現在読み出し位置のバイトに常にアクセスできる）として扱う
//   - ミキサーのアナログ特性は単純な線形和（出力を1/4に正規化）

const DUTY = [
  [0, 0, 0, 0, 0, 0, 0, 1],
  [1, 0, 0, 0, 0, 0, 0, 1],
  [1, 0, 0, 0, 0, 1, 1, 1],
  [0, 1, 1, 1, 1, 1, 1, 0],
];
const READ_MASK = [ // FF10-FF2F
  0x80, 0x3f, 0x00, 0xff, 0xbf, 0xff, 0x3f, 0x00, 0xff, 0xbf, 0x7f, 0xff, 0x9f, 0xff, 0xbf, 0xff,
  0xff, 0x00, 0x00, 0xbf, 0x00, 0x00, 0x70, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
];
const CLOCKS = 4194304;
const RING = 1 << 15; // フレーム数

class Square {
  constructor(sweep) {
    this.hasSweep = sweep;
    this.enabled = false; this.dac = false;
    this.duty = 0; this.pos = 0; this.len = 0; this.lenEn = false;
    this.freq = 0; this.timer = 0;
    this.initVol = 0; this.envDir = 0; this.envPeriod = 0; this.envTimer = 0; this.vol = 0; this.envActive = false;
    this.swPeriod = 0; this.swNeg = false; this.swShift = 0; this.swTimer = 0; this.swEnabled = false;
    this.shadow = 0; this.negUsed = false;
  }
  reset() {
    this.enabled = this.dac = false; this.duty = 0; this.len = 0; this.lenEn = false; this.freq = 0;
    this.initVol = this.envDir = this.envPeriod = this.vol = 0;
    this.swPeriod = this.swShift = 0; this.swNeg = false; this.negUsed = false; this.swEnabled = false;
  }
  step(c) {
    this.timer -= c;
    while (this.timer <= 0) { this.timer += (2048 - this.freq) * 4; this.pos = (this.pos + 1) & 7; }
  }
  out() { return this.enabled && DUTY[this.duty][this.pos] ? this.vol : 0; }
  clockLen() { if (this.lenEn && this.len > 0 && --this.len === 0) this.enabled = false; }
  clockEnv() {
    if (--this.envTimer <= 0) {
      this.envTimer = this.envPeriod || 8;
      if (this.envPeriod && this.envActive) {
        const v = this.vol + (this.envDir ? 1 : -1);
        if (v >= 0 && v <= 15) this.vol = v; else this.envActive = false;
      }
    }
  }
  sweepCalc() {
    let nf = this.shadow >> this.swShift;
    if (this.swNeg) { nf = this.shadow - nf; this.negUsed = true; } else nf = this.shadow + nf;
    if (nf > 2047) this.enabled = false;
    return nf;
  }
  clockSweep() {
    if (--this.swTimer <= 0) {
      this.swTimer = this.swPeriod || 8;
      if (this.swEnabled && this.swPeriod) {
        const nf = this.sweepCalc();
        if (nf <= 2047 && this.swShift) { this.shadow = nf; this.freq = nf; this.sweepCalc(); }
      }
    }
  }
  trigger(skipLen) {
    this.enabled = this.dac;
    if (this.len === 0) { this.len = 64; if (this.lenEn && skipLen) this.len--; }
    this.timer = (2048 - this.freq) * 4;
    this.envTimer = this.envPeriod || 8; this.vol = this.initVol; this.envActive = true;
    if (this.hasSweep) {
      this.shadow = this.freq; this.swTimer = this.swPeriod || 8;
      this.swEnabled = this.swPeriod !== 0 || this.swShift !== 0; this.negUsed = false;
      if (this.swShift) this.sweepCalc();
    }
  }
}

export class APU {
  // model: 'dmg' はパワーオフ中の長さカウンタの扱いが異なる（Pan Docs "Obscure Behavior"）
  constructor(bus, { rate = 48000, model = 'cgb' } = {}) {
    this.bus = bus;
    this.dmg = model === 'dmg';
    this.ch1 = new Square(true);
    this.ch2 = new Square(false);
    // ch3 波形
    this.w = { enabled: false, dac: false, len: 0, lenEn: false, vol: 0, freq: 0, timer: 0, pos: 0, sample: 0 };
    // ch4 ノイズ
    this.n = { enabled: false, dac: false, len: 0, lenEn: false, initVol: 0, envDir: 0, envPeriod: 0, envTimer: 0, vol: 0,
      envActive: false, shift: 0, width: 0, div: 0, timer: 0, lfsr: 0x7fff };
    this.waveRam = new Uint8Array(16);
    this.nr = new Uint8Array(0x30); // 書き込まれた生の値（読み出し用）
    this.power = false;
    this.fs = 0; // 次に実行するフレームシーケンサのステップ
    this.setRate(rate);
    this.ring = new Float32Array(RING * 2);
    this.rd = 0; this.wr = 0; // フレーム単位の読み書き位置（単調増加）
    this.pending = 0; this.s1 = this.s2 = this.s3 = this.s4 = 0; this.accN = 0; this.sampleClk = 0;
    this.capL = 0; this.capR = 0;
    this.setPower(true);
    this.writeReg(0xff11, 0xbf); this.writeReg(0xff12, 0xf3); this.writeReg(0xff13, 0xff); this.writeReg(0xff14, 0xbf);
    this.nr[0x14] = 0x77; this.nr[0x15] = 0xf3;
    // NR52=$F1: ch1は有効な状態で始まる（起動ROMの音の名残。音量は0とした: 推測）
    this.ch1.enabled = true; this.ch1.vol = 0; this.ch1.envActive = false; this.ch1.len = 0;
  }

  setRate(rate) {
    this.rate = rate;
    this.clocksPerSample = CLOCKS / rate;
    this.hpCharge = Math.pow(0.999958, this.clocksPerSample); // Pan Docs: CGBのHPF係数
  }

  // --- 書き出し（エミュレーター → 音声スレッド） ---
  // out: Float32Array（L,R交互）。書いたフレーム数を返す。
  drain(out) {
    this.sync();
    const n = Math.min(this.wr - this.rd, out.length >> 1);
    for (let i = 0; i < n; i++) {
      const p = ((this.rd + i) & (RING - 1)) << 1;
      out[i * 2] = this.ring[p]; out[i * 2 + 1] = this.ring[p + 1];
    }
    this.rd += n;
    return n;
  }
  get buffered() { return this.wr - this.rd; }

  push(l, r) {
    if (this.wr - this.rd >= RING) this.rd++; // あふれたら古いものを捨てる
    const p = (this.wr & (RING - 1)) << 1;
    this.ring[p] = l; this.ring[p + 1] = r; this.wr++;
  }

  // --- フレームシーケンサ（DIVの立ち下がりから呼ばれる） ---
  fsClock() {
    this.sync();
    if (!this.power) return;
    const s = this.fs;
    if ((s & 1) === 0) {
      this.ch1.clockLen(); this.ch2.clockLen();
      const w = this.w; if (w.lenEn && w.len > 0 && --w.len === 0) w.enabled = false;
      const n = this.n; if (n.lenEn && n.len > 0 && --n.len === 0) n.enabled = false;
    }
    if (s === 2 || s === 6) this.ch1.clockSweep();
    if (s === 7) {
      this.ch1.clockEnv(); this.ch2.clockEnv();
      const n = this.n;
      if (--n.envTimer <= 0) {
        n.envTimer = n.envPeriod || 8;
        if (n.envPeriod && n.envActive) {
          const v = n.vol + (n.envDir ? 1 : -1);
          if (v >= 0 && v <= 15) n.vol = v; else n.envActive = false;
        }
      }
    }
    this.fs = (s + 1) & 7;
  }

  // --- 時間の進行 ---
  // 速度のため、バスは tick のたびに pending へクロック数を足すだけにして、実際の合成は sync() でまとめて行う。
  // sync() は「レジスタの読み書き」「フレームシーケンサの進行」「音声の取り出し」の直前に呼ばれるので、
  // チャンネルの状態が変わる瞬間は常に正確なクロック位置で処理される。
  // 合成はイベント駆動: 各チャンネルは出力が変わる時刻（タイマー満了）ごとに進め、出力×時間を積算する
  // （＝サンプル区間の平均値。ボックスフィルタ）。
  sync() {
    let n = this.pending;
    this.pending = 0;
    const cps = this.clocksPerSample;
    while (n > 0) {
      let chunk = Math.ceil(cps - this.sampleClk);
      if (chunk < 1) chunk = 1;
      if (chunk > n) chunk = n;
      n -= chunk;
      if (this.power) this.advance(chunk);
      this.accN += chunk;
      this.sampleClk += chunk;
      if (this.sampleClk >= cps) { this.sampleClk -= cps; this.emit(); }
    }
  }

  advance(n) {
    const c1 = this.ch1, c2 = this.ch2, w = this.w, nz = this.n;
    // 方形波
    let o = c1.out(), t = c1.timer, rem = n;
    while (rem > 0) {
      if (t > rem) { this.s1 += o * rem; t -= rem; break; }
      this.s1 += o * t; rem -= t;
      c1.pos = (c1.pos + 1) & 7; t = (2048 - c1.freq) * 4; o = c1.out();
    }
    c1.timer = t;
    o = c2.out(); t = c2.timer; rem = n;
    while (rem > 0) {
      if (t > rem) { this.s2 += o * rem; t -= rem; break; }
      this.s2 += o * t; rem -= t;
      c2.pos = (c2.pos + 1) & 7; t = (2048 - c2.freq) * 4; o = c2.out();
    }
    c2.timer = t;
    // 波形
    const shift = w.vol === 0 ? 4 : w.vol - 1; // 音量0は4bit右シフトで0になる
    o = w.enabled ? w.sample >> shift : 0; t = w.timer; rem = n;
    while (rem > 0) {
      if (t > rem) { this.s3 += o * rem; t -= rem; break; }
      this.s3 += o * t; rem -= t;
      w.pos = (w.pos + 1) & 31;
      const b = this.waveRam[w.pos >> 1];
      w.sample = (w.pos & 1) ? b & 15 : b >> 4;
      t = (2048 - w.freq) * 2; o = w.enabled ? w.sample >> shift : 0;
    }
    w.timer = t;
    // ノイズ（シフト量14,15ではLFSRが止まる）
    o = nz.enabled && !(nz.lfsr & 1) ? nz.vol : 0;
    if (nz.shift >= 14) this.s4 += o * n;
    else {
      const period = (nz.div ? nz.div * 16 : 8) << nz.shift;
      t = nz.timer; rem = n;
      while (rem > 0) {
        if (t > rem) { this.s4 += o * rem; t -= rem; break; }
        this.s4 += o * t; rem -= t;
        const x = (nz.lfsr & 1) ^ ((nz.lfsr >> 1) & 1);
        nz.lfsr = (nz.lfsr >> 1) | (x << 14);
        if (nz.width) nz.lfsr = (nz.lfsr & ~0x40) | (x << 6);
        t = period; o = nz.enabled && !(nz.lfsr & 1) ? nz.vol : 0;
      }
      nz.timer = t;
    }
  }

  // 1サンプル出力する（区間平均 → DAC変換 → パン/音量 → ハイパス）
  emit() {
    let ol = 0, or = 0;
    if (this.power) {
      const N = this.accN;
      // 各チャンネルのデジタル平均(0-15)を、DACが有効なら -1..1 に、無効なら0にする
      const a1 = this.ch1.dac ? this.s1 / N / 7.5 - 1 : 0;
      const a2 = this.ch2.dac ? this.s2 / N / 7.5 - 1 : 0;
      const a3 = this.w.dac ? this.s3 / N / 7.5 - 1 : 0;
      const a4 = this.n.dac ? this.s4 / N / 7.5 - 1 : 0;
      const pan = this.nr[0x15], v = this.nr[0x14];
      if (pan & 0x10) ol += a1; if (pan & 0x20) ol += a2; if (pan & 0x40) ol += a3; if (pan & 0x80) ol += a4;
      if (pan & 0x01) or += a1; if (pan & 0x02) or += a2; if (pan & 0x04) or += a3; if (pan & 0x08) or += a4;
      ol *= (((v >> 4) & 7) + 1) / 32; or *= ((v & 7) + 1) / 32; // 4ch x 8段階 → 最大±1
      if (this.ch1.dac || this.ch2.dac || this.w.dac || this.n.dac) { // ハイパスフィルタ（DC除去）
        const hl = ol - this.capL; this.capL = ol - hl * this.hpCharge; ol = hl;
        const hr = or - this.capR; this.capR = or - hr * this.hpCharge; or = hr;
      } else { this.capL = this.capR = 0; ol = or = 0; }
    } else { this.capL = this.capR = 0; }
    this.s1 = this.s2 = this.s3 = this.s4 = 0; this.accN = 0;
    this.push(ol, or);
  }

  // --- レジスタ ---
  readReg(a) {
    this.sync();
    if (a >= 0xff30) {
      const w = this.w;
      if (!w.enabled) return this.waveRam[a & 15];
      return this.waveRam[w.pos >> 1]; // 動作中は現在位置のバイト（CGB式。DMGの「読み出し直後の窓」は未再現）
    }
    const i = a - 0xff10;
    if (a === 0xff26) {
      return 0x70 | (this.power ? 0x80 : 0) | (this.ch1.enabled ? 1 : 0) | (this.ch2.enabled ? 2 : 0) |
        (this.w.enabled ? 4 : 0) | (this.n.enabled ? 8 : 0);
    }
    return this.nr[i] | READ_MASK[i];
  }

  writeReg(a, v) {
    this.sync();
    if (a >= 0xff30) {
      const w = this.w;
      this.waveRam[w.enabled ? w.pos >> 1 : a & 15] = v;
      return;
    }
    if (a === 0xff26) { this.setPower((v & 0x80) !== 0); return; }
    if (!this.power) {
      // 電源オフ中は書き込み無視。DMGだけは長さカウンタ(NRx1)が書ける（Pan Docs）
      if (this.dmg) {
        if (a === 0xff11) this.ch1.len = 64 - (v & 63);
        else if (a === 0xff16) this.ch2.len = 64 - (v & 63);
        else if (a === 0xff1b) this.w.len = 256 - v;
        else if (a === 0xff20) this.n.len = 64 - (v & 63);
      }
      return;
    }
    const i = a - 0xff10;
    this.nr[i] = v;
    const skip = (this.fs & 1) === 1; // 次のステップが長さをクロックしない
    switch (a) {
      case 0xff10: {
        const c = this.ch1, neg = (v & 8) !== 0;
        if (c.swNeg && !neg && c.negUsed) c.enabled = false; // 減算を使った後に加算へ戻すとch1が止まる
        c.swPeriod = (v >> 4) & 7; c.swNeg = neg; c.swShift = v & 7;
        return;
      }
      case 0xff11: this.ch1.duty = v >> 6; this.ch1.len = 64 - (v & 63); return;
      case 0xff16: this.ch2.duty = v >> 6; this.ch2.len = 64 - (v & 63); return;
      case 0xff12: this.env(this.ch1, v); return;
      case 0xff17: this.env(this.ch2, v); return;
      case 0xff13: this.ch1.freq = (this.ch1.freq & 0x700) | v; return;
      case 0xff18: this.ch2.freq = (this.ch2.freq & 0x700) | v; return;
      case 0xff14: this.nrx4(this.ch1, v, 64, skip); return;
      case 0xff19: this.nrx4(this.ch2, v, 64, skip); return;
      case 0xff1a:
        this.w.dac = (v & 0x80) !== 0; if (!this.w.dac) this.w.enabled = false; return;
      case 0xff1b: this.w.len = 256 - v; return;
      case 0xff1c: this.w.vol = (v >> 5) & 3; return;
      case 0xff1d: this.w.freq = (this.w.freq & 0x700) | v; return;
      case 0xff1e: this.nrx4(this.w, v, 256, skip); return;
      case 0xff20: this.n.len = 64 - (v & 63); return;
      case 0xff21: this.env(this.n, v); return;
      case 0xff22: this.n.shift = v >> 4; this.n.width = (v >> 3) & 1; this.n.div = v & 7; return;
      case 0xff23: this.nrx4(this.n, v, 64, skip); return;
      default: return; // NR50/NR51は nr[] に保存済み
    }
  }

  env(c, v) {
    c.initVol = v >> 4; c.envDir = (v >> 3) & 1; c.envPeriod = v & 7;
    c.dac = (v & 0xf8) !== 0;
    if (!c.dac) c.enabled = false;
  }

  // NRx4: 周波数上位・長さ有効・トリガー。長さカウンタの「余分なクロック」を再現する。
  nrx4(c, v, max, skip) {
    const wasEn = c.lenEn;
    c.lenEn = (v & 0x40) !== 0;
    if (c !== this.n) c.freq = (c.freq & 0xff) | ((v & 7) << 8);
    if (!wasEn && c.lenEn && skip && c.len > 0) {
      if (--c.len === 0 && !(v & 0x80)) c.enabled = false;
    }
    if (v & 0x80) this.trigger(c, max, skip);
  }

  trigger(c, max, skip) {
    if (c === this.ch1 || c === this.ch2) { c.trigger(skip); return; }
    c.enabled = c.dac;
    if (c.len === 0) { c.len = max; if (c.lenEn && skip) c.len--; }
    if (c === this.w) { c.timer = (2048 - c.freq) * 2 + 6; c.pos = 0; }
    else { c.timer = (c.div ? c.div * 16 : 8) << c.shift; c.lfsr = 0x7fff; c.envTimer = c.envPeriod || 8; c.vol = c.initVol; c.envActive = true; }
  }

  setPower(on) {
    if (on === this.power) return;
    if (!on) {
      // 電源を切るとレジスタが全て0になる（NR52と波形RAMを除く）
      for (let i = 0; i < 0x16; i++) this.nr[i] = 0;
      const keepLen = this.dmg ? [this.ch1.len, this.ch2.len, this.w.len, this.n.len] : null;
      this.ch1.reset(); this.ch2.reset(); // reset()は長さも0にする
      Object.assign(this.w, { enabled: false, dac: false, lenEn: false, vol: 0, freq: 0 });
      Object.assign(this.n, { enabled: false, dac: false, lenEn: false, initVol: 0, envDir: 0, envPeriod: 0, vol: 0, shift: 0, width: 0, div: 0 });
      if (!this.dmg) { this.w.len = 0; this.n.len = 0; }
      else { this.ch1.len = keepLen[0]; this.ch2.len = keepLen[1]; this.w.len = keepLen[2]; this.n.len = keepLen[3]; }
      this.power = false;
    } else {
      this.power = true;
      this.fs = 0; this.ch1.pos = 0; this.ch2.pos = 0; this.w.sample = 0;
    }
  }
}
