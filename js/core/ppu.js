// PPU（ライン単位のレンダリング＋モード遷移タイミング）。
//
// 出典: Pan Docs "Rendering", "LCD Status Registers", "Tile Data/Maps", "OAM", "Palettes",
//       "LCDC", "Scrolling", "CGB Registers"（BG map attributes, palettes, OBJ priority）。
//
// 方式: 1ライン=456 dot。モード2(OAM走査)=80 dot、モード3(描画)=172+α dot、残りがモード0。
// ラインの描画は「モード3の終わり」にまとめて行う（ライン途中のレジスタ変更は反映されない）。
// 推測・近似（実機と異なる可能性が高い箇所）:
//   - モード3の長さ: 172 + (SCX&7) + ウィンドウ6 + スプライト1個につき6。実機はスプライトのX位置等で変わる
//   - LCDを点けた直後の最初のラインの扱い（モード0扱いで、80dot後にモード3へ）
//   - モードの遷移は1 M-cycle(2〜4 dot)単位でしか観測できない
//   - ライン144開始時のOAM STAT割り込み等の細かい癖、STAT書き込み時の偽割り込みは未再現
//   - DMG互換モード(CGB上でCGBフラグ無しのROM)は、ブートROMの自動配色を使わず灰色4階調で表示

const W = 160, H = 144;
const DMG_SHADES = [0xffffffff, 0xffaaaaaa, 0xff555555, 0xff000000]; // 0xAABBGGRR（little endian RGBA）

export class PPU {
  constructor(bus) {
    this.bus = bus;
    this.framebuffer = new Uint8ClampedArray(W * H * 4);
    this.fb32 = new Uint32Array(this.framebuffer.buffer);
    this.fb32.fill(0xffffffff);

    this.lcdc = 0x91; this.stat = 0; // statは書き込み可能な上位ビット(3-6)だけ保持
    this.scy = 0; this.scx = 0; this.lyc = 0; this.wy = 0; this.wx = 0;
    this.bgp = 0xfc; this.obp0 = 0xff; this.obp1 = 0xff;
    this.opri = 0; // FF6C bit0: 1=座標優先(DMG式)、0=OAM順(CGB式)
    this.ly = 0; this.dot = 0; this.mode = 2; this.next = 80;
    this.winLine = 0;
    this.firstLine = false;
    this.statLine = false;
    this.frameDone = false;

    // CGBパレット
    this.bcps = 0; this.ocps = 0;
    this.bcpd = new Uint8Array(64); this.ocpd = new Uint8Array(64);
    this.bgPalC = new Uint32Array(32); this.objPalC = new Uint32Array(32);
    this.bcpd.fill(0xff); this.ocpd.fill(0xff);
    this.bgPalC.fill(0xffffffff); this.objPalC.fill(0xffffffff);
    this.dmgBg = new Uint32Array(4); this.dmgObj0 = new Uint32Array(4); this.dmgObj1 = new Uint32Array(4);
    this.updateDmgPalettes();

    // ライン作業領域（フレーム中にオブジェクトを作らない）
    this.bgc = new Uint8Array(W);     // BGの色番号
    this.bgPri = new Uint8Array(W);   // BG属性のpriorityビット
    this.sprDone = new Uint8Array(W);
    this.spr = new Uint8Array(10);    // 選ばれたスプライトのOAM番号
  }

  // モデルに応じた起動直後の位相。CGBは推測でLY=0付近、DMGはPan DocsのLY=$91（VBlank中）。
  powerOn(dmg) {
    if (dmg) { this.ly = 0x91; this.mode = 1; this.dot = 0; this.next = 456; }
    else { this.ly = 0; this.mode = 2; this.dot = 0; this.next = 80; }
  }

  get lcdOn() { return (this.lcdc & 0x80) !== 0; }

  updateDmgPalettes() {
    for (let i = 0; i < 4; i++) {
      this.dmgBg[i] = DMG_SHADES[(this.bgp >> (i * 2)) & 3];
      this.dmgObj0[i] = DMG_SHADES[(this.obp0 >> (i * 2)) & 3];
      this.dmgObj1[i] = DMG_SHADES[(this.obp1 >> (i * 2)) & 3];
    }
  }

  // RGB555 → RGBA。単純な線形拡張（色補正なし）
  static rgb555(lo, hi) {
    const c = lo | (hi << 8);
    const r = c & 31, g = (c >> 5) & 31, b = (c >> 10) & 31;
    return (0xff000000 | ((b << 3 | b >> 2) << 16) | ((g << 3 | g >> 2) << 8) | (r << 3 | r >> 2)) >>> 0;
  }

  // --- 時間の進行 ---
  tick(dots) {
    if (!(this.lcdc & 0x80)) return;
    this.dot += dots;
    while (this.dot >= this.next) this.advance();
  }

  advance() {
    const bus = this.bus;
    switch (this.mode) {
      case 2: // OAM走査 → 描画
        this.mode = 3;
        this.next = 80 + this.mode3Len();
        break;
      case 0:
        if (this.firstLine) { // LCD点灯直後のライン
          this.firstLine = false; this.mode = 3; this.next = 80 + this.mode3Len(); break;
        }
        this.dot -= 456;
        this.ly++;
        if (this.ly === 144) {
          this.mode = 1; this.next = 456;
          bus.iflag |= 1; // VBlank割り込み
          this.frameDone = true;
        } else { this.mode = 2; this.next = 80; }
        break;
      case 3:
        this.renderLine();
        this.mode = 0; this.next = 456;
        if (bus.hdmaActive) bus.hdmaPending = true; // HBlankでHDMA 1ブロック
        break;
      default: // 1: VBlank
        this.dot -= 456;
        this.ly++;
        if (this.ly === 154) {
          this.ly = 0; this.mode = 2; this.next = 80; this.winLine = 0;
        } else this.next = 456;
        break;
    }
    this.updateStat();
  }

  mode3Len() {
    let n = 172 + (this.scx & 7);
    if ((this.lcdc & 0x20) && this.wx <= 166 && this.ly >= this.wy) n += 6;
    if (this.lcdc & 2) {
      const h = (this.lcdc & 4) ? 16 : 8, oam = this.bus.oam;
      let cnt = 0;
      for (let i = 0; i < 160 && cnt < 10; i += 4) {
        const d = this.ly + 16 - oam[i];
        if (d >= 0 && d < h) { cnt++; n += 6; }
      }
    }
    return n;
  }

  // LYの読み出し値。ライン153は先頭の数dotだけ153で、その後0に見える（Pan Docs/実機の癖。dot数は近似）
  readLy() {
    if (!(this.lcdc & 0x80)) return 0;
    if (this.ly === 153 && this.dot >= 4) return 0;
    return this.ly;
  }

  // STAT割り込み: 有効な条件のORの「立ち上がり」で1回だけ要求する（Pan Docs "STAT interrupt"）
  updateStat() {
    let line = false;
    if (this.lcdc & 0x80) {
      const st = this.stat;
      if (this.readLy() === this.lyc) { if (st & 0x40) line = true; }
      const m = this.mode;
      if ((m === 0 && (st & 0x08)) || (m === 1 && (st & 0x10)) || (m === 2 && (st & 0x20))) line = true;
    }
    if (line && !this.statLine) this.bus.iflag |= 2;
    this.statLine = line;
  }

  // --- レジスタ ---
  readReg(a) {
    switch (a) {
      case 0xff40: return this.lcdc;
      case 0xff41: {
        if (!(this.lcdc & 0x80)) return 0x80 | this.stat;
        return 0x80 | this.stat | (this.readLy() === this.lyc ? 4 : 0) | this.mode;
      }
      case 0xff42: return this.scy;
      case 0xff43: return this.scx;
      case 0xff44: return this.readLy();
      case 0xff45: return this.lyc;
      case 0xff47: return this.bgp;
      case 0xff48: return this.obp0;
      case 0xff49: return this.obp1;
      case 0xff4a: return this.wy;
      case 0xff4b: return this.wx;
      case 0xff68: return this.bus.cgb ? this.bcps | 0x40 : 0xff;
      case 0xff69: return this.bus.cgb ? (this.mode === 3 && this.lcdOn ? 0xff : this.bcpd[this.bcps & 63]) : 0xff;
      case 0xff6a: return this.bus.cgb ? this.ocps | 0x40 : 0xff;
      case 0xff6b: return this.bus.cgb ? (this.mode === 3 && this.lcdOn ? 0xff : this.ocpd[this.ocps & 63]) : 0xff;
      case 0xff6c: return 0xfe | this.opri;
      default: return 0xff;
    }
  }

  writeReg(a, v) {
    switch (a) {
      case 0xff40: {
        const was = this.lcdc & 0x80;
        this.lcdc = v;
        if (was && !(v & 0x80)) { // LCD消灯: LY=0、画面は白
          this.ly = 0; this.dot = 0; this.mode = 0; this.statLine = false; this.winLine = 0;
          this.fb32.fill(0xffffffff);
        } else if (!was && (v & 0x80)) {
          this.ly = 0; this.dot = 0; this.mode = 0; this.next = 80; this.firstLine = true; this.winLine = 0;
          this.updateStat();
        }
        return;
      }
      case 0xff41: this.stat = v & 0x78; this.updateStat(); return;
      case 0xff42: this.scy = v; return;
      case 0xff43: this.scx = v; return;
      case 0xff45: this.lyc = v; this.updateStat(); return;
      case 0xff47: this.bgp = v; this.updateDmgPalettes(); return;
      case 0xff48: this.obp0 = v; this.updateDmgPalettes(); return;
      case 0xff49: this.obp1 = v; this.updateDmgPalettes(); return;
      case 0xff4a: this.wy = v; return;
      case 0xff4b: this.wx = v; return;
      case 0xff68: if (this.bus.cgb) this.bcps = v & 0xbf; return;
      case 0xff69: this.writePal(this.bcpd, this.bgPalC, 'bcps', v); return;
      case 0xff6a: if (this.bus.cgb) this.ocps = v & 0xbf; return;
      case 0xff6b: this.writePal(this.ocpd, this.objPalC, 'ocps', v); return;
      case 0xff6c: this.opri = v & 1; return;
      default: return;
    }
  }

  writePal(data, tbl, spec, v) {
    if (!this.bus.cgb) return;
    const idx = this[spec] & 63;
    if (!(this.mode === 3 && this.lcdOn)) { // モード3中はパレットRAMに書けない（Pan Docs）
      data[idx] = v;
      const c = idx >> 1;
      tbl[c] = PPU.rgb555(data[c * 2], data[c * 2 + 1] & 0x7f);
    }
    if (this[spec] & 0x80) this[spec] = 0x80 | ((idx + 1) & 63); // 自動インクリメント
  }

  // --- 描画 ---
  renderLine() {
    const ly = this.ly;
    if (ly >= H) return;
    const off = ly * W;
    const fb = this.fb32;
    const lcdc = this.lcdc;
    const cgb = this.bus.cgb;
    const bgc = this.bgc, bgPri = this.bgPri;
    bgc.fill(0); bgPri.fill(0);

    const bgOn = cgb || (lcdc & 1);
    if (!bgOn) {
      const c = this.dmgBg[0];
      for (let x = 0; x < W; x++) fb[off + x] = c;
    } else {
      // 背景。CGBではLCDC bit0はBG表示ではなく「優先度の有効化」で、BG自体は常に描く
      const y = (ly + this.scy) & 255;
      this.drawTiles(off, 0, this.scx, (lcdc & 8) ? 0x1c00 : 0x1800, (y >> 3) << 5, y & 7);
    }
    // ウィンドウ（DMGではBG表示ビットが0だとウィンドウも出ない）
    if ((lcdc & 0x20) && bgOn && (cgb || (lcdc & 1)) && ly >= this.wy && this.wx <= 166) {
      const x0 = this.wx - 7;
      const wl = this.winLine++;
      if (x0 < 160) {
        const startX = x0 < 0 ? 0 : x0;
        this.drawTiles(off, startX, startX - x0, (lcdc & 0x40) ? 0x1c00 : 0x1800, (wl >> 3) << 5, wl & 7);
      }
    }
    if (lcdc & 2) this.drawSprites(off, ly);
  }

  // xStartからライン右端まで、マップ上のpx位置から始まるタイル列を描く
  drawTiles(off, xStart, px, mapBase, rowOff, tileRow) {
    const vram = this.bus.vram, fb = this.fb32, bgc = this.bgc, bgPri = this.bgPri;
    const cgb = this.bus.cgb;
    const signed = !(this.lcdc & 0x10);
    const dmgBg = this.dmgBg, bgPalC = this.bgPalC;
    let x = xStart;
    while (x < W) {
      const col = (px >> 3) & 31;
      let fine = px & 7;
      const mapAddr = mapBase + rowOff + col;
      const tile = vram[mapAddr];
      const attr = cgb ? vram[0x2000 + mapAddr] : 0;
      const idx = signed ? 0x1000 + ((tile << 24) >> 24) * 16 : tile * 16;
      const r = (attr & 0x40) ? 7 - tileRow : tileRow;
      const a = ((attr & 8) ? 0x2000 : 0) + idx + r * 2;
      const lo = vram[a], hi = vram[a + 1];
      const pal = (attr & 7) << 2;
      const pri = attr & 0x80;
      for (; fine < 8 && x < W; fine++, x++, px++) {
        const bit = (attr & 0x20) ? fine : 7 - fine;
        const c = (((hi >> bit) & 1) << 1) | ((lo >> bit) & 1);
        bgc[x] = c; bgPri[x] = pri;
        fb[off + x] = cgb ? bgPalC[pal + c] : dmgBg[c];
      }
    }
  }

  drawSprites(off, ly) {
    const bus = this.bus, oam = bus.oam, vram = bus.vram, fb = this.fb32;
    const cgb = bus.cgb;
    const h = (this.lcdc & 4) ? 16 : 8;
    const spr = this.spr;
    let n = 0;
    for (let i = 0; i < 40 && n < 10; i++) {
      const d = ly + 16 - oam[i * 4];
      if (d >= 0 && d < h) spr[n++] = i;
    }
    if (!n) return;
    // 優先順位: DMG式（座標が小さい方、同じならOAM番号）／CGB式（OAM番号順）。OPRI(FF6C)で選ぶ。
    // DMG互換モードではOPRI=1相当（ブートROMが設定する）として扱う。
    if (!cgb || this.opri) {
      for (let i = 1; i < n; i++) { // 挿入ソート（安定）
        const s = spr[i], sx = oam[s * 4 + 1];
        let j = i - 1;
        while (j >= 0 && oam[spr[j] * 4 + 1] > sx) { spr[j + 1] = spr[j]; j--; }
        spr[j + 1] = s;
      }
    }
    const done = this.sprDone, bgc = this.bgc, bgPri = this.bgPri;
    done.fill(0);
    const masterPri = !cgb || (this.lcdc & 1); // CGBでBGビット0=0なら、BG側の優先指定を無視してスプライトが常に前
    for (let k = 0; k < n; k++) {
      const o = spr[k] * 4;
      const attr = oam[o + 3];
      let row = ly + 16 - oam[o];
      if (attr & 0x40) row = h - 1 - row;
      let tile = oam[o + 2];
      if (h === 16) tile &= 0xfe;
      const a = ((cgb && (attr & 8)) ? 0x2000 : 0) + tile * 16 + row * 2;
      const lo = vram[a], hi = vram[a + 1];
      const sx0 = oam[o + 1] - 8;
      const tbl = cgb ? this.objPalC : ((attr & 0x10) ? this.dmgObj1 : this.dmgObj0);
      const pbase = cgb ? (attr & 7) << 2 : 0;
      for (let p = 0; p < 8; p++) {
        const sx = sx0 + p;
        if (sx < 0 || sx >= W || done[sx]) continue;
        const bit = (attr & 0x20) ? p : 7 - p;
        const c = (((hi >> bit) & 1) << 1) | ((lo >> bit) & 1);
        if (c === 0) continue;
        done[sx] = 1; // 透明でない最優先スプライトがここを占有（BGに隠れても下位スプライトは出ない）
        if (masterPri && bgc[sx] !== 0 && ((attr & 0x80) || bgPri[sx])) continue;
        fb[off + sx] = tbl[pbase + c];
      }
    }
  }
}
