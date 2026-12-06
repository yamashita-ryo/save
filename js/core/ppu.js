// PPU。M1時点ではライン／フレームのタイミング（LY、VBlank割り込み）だけのスタブ。
// 描画・STAT・モード遷移の正確な実装はM3で行う。
// 1ライン = 456 dot、1フレーム = 154ライン = 70224 dot（Pan Docs "Rendering"）。

export class PPU {
  constructor(bus) {
    this.bus = bus;
    this.framebuffer = new Uint8ClampedArray(160 * 144 * 4);
    this.lcdc = 0x91; // 起動後の値
    this.ly = 0;
    this.dot = 0;
    this.frameDone = false;
  }
  tick(dots) {
    if (!(this.lcdc & 0x80)) return;
    this.dot += dots;
    // HDMA用の近似: M3まで、各可視ラインのdot 252（標準的なモード0開始位置）でHBlankとみなす
    if (this.ly < 144 && this.dot >= 252 && this.dot - dots < 252 && this.bus.hdmaActive) this.bus.hdmaPending = true;
    if (this.dot >= 456) {
      this.dot -= 456;
      this.ly++;
      if (this.ly === 144) { this.bus.iflag |= 1; this.frameDone = true; }
      else if (this.ly === 154) this.ly = 0;
    }
  }
  readReg(a) {
    if (a === 0xff40) return this.lcdc;
    if (a === 0xff44) return this.ly;
    return 0xff;
  }
  writeReg(a, v) {
    if (a === 0xff40) {
      if (!(v & 0x80)) { this.ly = 0; this.dot = 0; }
      this.lcdc = v;
    }
  }
}
