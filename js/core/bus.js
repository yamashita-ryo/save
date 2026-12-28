// メモリマップ、割り込みレジスタ、タイマー、シリアル、時間の進行（tick）。
// 出典: Pan Docs "Memory Map", "Timer and Divider Registers", "Serial Data Transfer", "Interrupts"。
//
// M1で実装・検証: タイマー、割り込み、シリアル（Blarggの出力取得用）、ROM/MBC1。
// M2で検証予定（構造だけ先に置いてある）: CGBのVRAM/WRAMバンク、OAM DMA、HDMA、倍速。

import { Cart } from './cart.js';
import { PPU } from './ppu.js';
import { APU } from './apu.js';

const TAC_BIT = [1 << 9, 1 << 3, 1 << 5, 1 << 7]; // TACの周波数選択とDIVの対応ビット
export const LINK_CLK = 1; // 親→子: 送ったバイト
export const LINK_ACK = 2; // 子→親: 入れ替わりに返すバイト
// 子の準備前にクロックが来たとき、準備を待つ長さ（CPUクロック。約1フレーム。実機には無い猶予で、遅延を吸収するため）
const LINK_HOLD_CYCLES = 70224;
// 子が次のバイトを受け取るまでに、前の転送の完了から最低限あける長さ（CPUクロック。通常速度の1バイト分）。
// 実機の親は1バイトごとに間をあけるので、子のゲームは割り込みの処理を終えてから次を受け取る。ここでは返事を待つ間
// 親のCPUが止まるだけで子は進まないため、この間隔がないと子が前のバイトを処理する前に次が届き、取りこぼす
const LINK_GAP_CYCLES = 4096;

export class Bus {
  constructor(rom, sram, { model = 'cgb', rtc = null, now = Date.now } = {}) {
    this.cart = new Cart(rom, sram, rtc, now);
    this.model = model;
    // CGB機能は、CGB本体かつカートリッジのCGBフラグ(0x143のbit7)が立つときだけ有効。
    // それ以外はDMG互換モード（起動ROMがパレットを設定する挙動はM3で扱う）。
    this.cgb = model === 'cgb' && (this.cart.header.cgbFlag & 0x80) !== 0;
    this.vram = new Uint8Array(0x4000); // 2バンク
    this.wram = new Uint8Array(0x8000); // 8バンク
    this.oam = new Uint8Array(0xa0);
    this.hram = new Uint8Array(0x80); // FF80-FFFF（FFFFはIEとして別扱い）
    this.io = new Uint8Array(0x80);
    this.vramBank = 0;
    this.wramBank = 1;
    this.ppu = new PPU(this);
    this.apu = new APU(this, { model });
    this.doubleSpeed = false;
    this.key1Armed = false;

    // OAM DMA（FF46）。書き込みの1 M-cycle後から、1 M-cycleに1バイトずつ160バイト転送する。
    this.dmaActive = false;
    this.dmaDelay = 0;
    this.dmaPos = 0;
    this.dmaSrc = 0;
    this.dmaReg = 0;
    // CGB HDMA/GDMA（FF51-FF55）
    this.hdmaSrc = 0;
    this.hdmaDst = 0x8000;
    this.hdmaBlocks = 0;      // 残りブロック数（16バイト単位）
    this.hdmaActive = false;  // HBlank転送が進行中
    this.hdmaPending = false; // HBlankに入ったので次の命令境界で1ブロック転送する

    this.iflag = 0xe1 & 0x1f; // IF 起動後の値 $E1（上位3bitは常に1として読む）
    this.ie = 0;

    // タイマー
    this.div = 0;         // 16bitのシステムカウンタ。DIVはその上位8bit
    this.tima = 0;
    this.tma = 0;
    this.tac = 0xf8 & 7;  // 起動後 $F8（下位3bit以外は常に1として読む）
    this.timaOverflow = false; // TIMAが溢れて、リロードまで1 M-cycle待つ間
    this.timaReloading = false;

    // ジョイパッド（FF00）。buttons: 1=押下。bit0 A, 1 B, 2 Select, 3 Start, 4 右, 5 左, 6 上, 7 下
    this.buttons = 0;
    this.p1sel = 0x30;     // bit4(方向キー選択)/bit5(ボタン選択)。0で選択
    this.joyLines = 0x0f;  // 現在の入力ライン（0=押下）。立ち下がりでJOYPAD割り込み

    // シリアル
    this.sb = 0;
    this.sc = 0x7f;
    this.serialCount = 0;
    this.serialLen = 4096;  // 1バイトの転送にかかるCPUクロック（内部クロック）
    this.serialActive = false; // 内部クロックで8bitを送っている途中
    this.onSerial = null; // (byte) => void（転送開始時。Blarggの出力取得用）
    // 通信ケーブル（js/core/link.js）。未接続なら link=null で、相手がいないときの動き（0xFFが入る）になる。
    this.link = null;        // { send(type, byte) }  type: LINK_CLK=親からの1バイト / LINK_ACK=子からの返事
    this.linkWait = false;   // 親として送り終え、子の返事を待っている（この間CPUは止まる）
    this.linkYield = false;  // 両方が親になった（衝突）とき、こちらが先に引く側か（2台のうち片方だけtrue）
    this.linkHold = -1;      // 子として受け取ったが、まだ受信準備（SC=0x80）ができていないバイト
    this.linkHoldAge = 0;
    this.linkIdle = LINK_GAP_CYCLES; // 前の転送の完了からたったCPUクロック（LINK_GAP_CYCLESで頭打ち）

    this.cycles = 0; // 経過M-cycle（デバッグ用）
    this.bootIo();
  }

  // CGBのブート完了直後のI/O値。出典: Pan Docs "Power-Up Sequence" の I/O レジスタ表。
  // 値を確認できなかったもの/本体差があるものは推測で、コメントに明記する。
  bootIo() {
    const io = this.io;
    io[0x00] = 0xcf; // P1
    io[0x40] = 0x91; // LCDC
    io[0x47] = 0xfc; // BGP
    io[0x48] = 0xff; // OBP0（Pan Docs: 未初期化。0xFFは推測）
    io[0x49] = 0xff; // OBP1（同上）
    this.ppu.powerOn(this.model === 'dmg');
    // DIVの初期値: CGBはブートROMの実行時間に依存し、Pan Docsでは不定扱い。0は推測。
    this.div = 0;
  }

  // 1 M-cycle（CPUクロック4つ分）進める。倍速時、PPU/APUは通常速度のまま(=CPUクロック2つで1 dot相当)。
  tick() {
    this.cycles++;
    // --- タイマー ---
    this.timaReloading = false;
    if (this.timaOverflow) {
      this.timaOverflow = false;
      this.tima = this.tma;
      this.iflag |= 4;
      this.timaReloading = true;
    }
    const old = this.timerSignal();
    const apuOld = this.div & (this.doubleSpeed ? 0x2000 : 0x1000);
    this.div = (this.div + 4) & 0xffff;
    if (old && !this.timerSignal()) this.incTima();
    if (apuOld && !(this.div & (this.doubleSpeed ? 0x2000 : 0x1000))) this.apu.fsClock();
    // --- シリアル（内部クロック: 8bit x 512クロック = 4096クロック。倍速でもCPU側のクロックで進む） ---
    if (this.serialActive) {
      this.serialCount += 4;
      if (this.serialCount >= this.serialLen) {
        this.serialActive = false;
        if (this.link) { this.linkWait = true; this.link.send(LINK_CLK, this.sb); } // 返事まで止まる（linkRecv）
        else this.serialDone(0xff); // 接続相手がいないので1が入ってくる
      }
    }
    if (this.linkIdle < LINK_GAP_CYCLES) this.linkIdle += 4;
    if (this.linkHold >= 0) {
      if (this.linkReady()) this.linkDeliver();
      else if ((this.sc & 0x81) !== 0x80 && (this.linkHoldAge += 4) >= LINK_HOLD_CYCLES) {
        // 子の準備ができないまま時間が過ぎた: 相手には0xFFを返す（実機で準備前にクロックが来た場合の近似）
        this.linkHold = -1;
        this.link?.send(LINK_ACK, 0xff);
      }
    }
    // --- OAM DMA ---
    if (this.dmaActive) {
      if (this.dmaDelay > 0) this.dmaDelay--;
      else {
        this.oam[this.dmaPos] = this.rawRead(this.dmaSrc + this.dmaPos);
        if (++this.dmaPos >= 160) this.dmaActive = false;
      }
    }
    // --- 他の周辺機器 ---
    this.ppu.tick(this.doubleSpeed ? 2 : 4);
    this.apu.pending += this.doubleSpeed ? 2 : 4; // 合成はsync()でまとめて行う
  }

  // 1バイトの転送が終わった: 受け取った値をSBに入れ、SCのbit7を下ろし、シリアル割り込みを要求する
  serialDone(v) {
    this.sb = v & 0xff;
    this.sc &= 0x7f;
    this.iflag |= 8;
    this.linkIdle = 0;
  }

  // 子として次のバイトを受け取れる: 受信準備（SC=0x80）ができていて、前の転送から間隔があいている
  linkReady() { return (this.sc & 0x81) === 0x80 && this.linkIdle >= LINK_GAP_CYCLES; }
  // 保留しているバイトと、こちらのSBを交換する
  linkDeliver() {
    const b = this.linkHold, out = this.sb;
    this.linkHold = -1;
    this.serialDone(b);
    this.link?.send(LINK_ACK, out);
  }

  // --- 通信ケーブル ---
  // 方式: 親（内部クロック）が8bitを送り終えた時点で、相手と1バイトを交換する（ビット単位では同期しない）。
  // ネット越しでは返事が届くまで親のCPUを止める（GameBoy.runFrameがlinkWaitで中断する）。
  linkConnect(link, yieldOnCollision = false) {
    this.linkDisconnect(); this.link = link; this.linkYield = !!yieldOnCollision;
  }
  linkDisconnect() {
    this.link = null;
    this.linkHold = -1;
    if (this.linkWait) { this.linkWait = false; this.serialDone(0xff); }
  }
  // 返事を待ちきれないとき（相手が応答しない）: 0xFFを受け取ったことにして再開する
  linkAbort() { if (this.linkWait) { this.linkWait = false; this.serialDone(0xff); } }

  linkRecv(type, b) {
    if (!this.link) return;
    if (type === LINK_ACK) {
      if (this.linkWait) { this.linkWait = false; this.serialDone(b); }
      return;
    }
    // 相手が親としてクロックを出してきた
    if (this.serialActive || this.linkWait) {
      // こちらも親として転送中（衝突）。実機では2台とも親になると、どちらにも子がいない状態になる。
      // ポケモンなどは「親を試す→だめなら子になって待つ」を繰り返すので、2台が同じ周期で試していると
      // （遅延があると特に、両方が同じだけ返事を待って同時に再開するため）毎回衝突してつながらない。
      // そこで2台のうち片方（linkYield。ネット越しではゲスト側）だけは、相手のクロックを
      // 「子の準備前に来たクロック」として保留する。こちらの送信には相手（ホスト）が0xFFを返すので、
      // ゲームは子になってSC=0x80を書き、その時点で保留したバイトと交換される（相手が親、こちらが子）。
      // 引かない側（ホスト）は、相手に0xFFを返す（子がいないのと同じ）。
      // （以前は引く側を即座に子とみなしていたが、子の返す値が「親として送るつもりの値」になり、
      //   ポケモン金銀では両方が自分を親と判断してつながらなかった）
      if (!this.linkYield) { this.link.send(LINK_ACK, 0xff); return; }
    }
    // 子として受け取る。準備前か、前の転送の直後なら保留し、tick() で交換する
    if (this.linkHold >= 0) this.link.send(LINK_ACK, 0xff);
    this.linkHold = b; this.linkHoldAge = 0;
    // 衝突で引く側は、こちらの送信が終わる（SCのbit7が下りる）までは交換されない
    if (this.linkReady()) this.linkDeliver();
  }

  timerSignal() { return (this.tac & 4) !== 0 && (this.div & TAC_BIT[this.tac & 3]) !== 0; }
  incTima() {
    if (this.tima === 0xff) { this.tima = 0; this.timaOverflow = true; } else this.tima++;
  }

  // STOP命令。KEY1のbit0が立っていれば速度を切り替える（CGBのみ）。
  stop() {
    if (this.cgb && this.key1Armed) {
      this.doubleSpeed = !this.doubleSpeed;
      this.key1Armed = false;
      this.div = 0; // 速度切替でDIVはリセットされる（Pan Docs "KEY1"。厳密なタイミングは未検証）
      // 切替中CPUは止まる。Pan Docs: 約2050 M-cycle（詳細な挙動は未検証）
      for (let i = 0; i < 2050; i++) this.tick();
    }
  }

  // HDMA/GDMAの1ブロック(16バイト)転送。CPUは転送中止まる（通常速度で8 M-cycle、倍速で16）。
  // 出典: Pan Docs "VRAM DMA transfers"。
  hdmaBlock() {
    for (let i = 0; i < 16; i++) {
      this.vram[(this.vramBank << 13) | (this.hdmaDst & 0x1fff)] = this.rawRead(this.hdmaSrc);
      this.hdmaSrc = (this.hdmaSrc + 1) & 0xffff;
      this.hdmaDst = 0x8000 | ((this.hdmaDst + 1) & 0x1fff);
    }
    this.hdmaBlocks--;
    const n = this.doubleSpeed ? 16 : 8;
    for (let i = 0; i < n; i++) this.tick();
    if (this.hdmaBlocks <= 0) { this.hdmaActive = false; this.hdmaBlocks = 0; }
  }
  runHdma() {
    this.hdmaPending = false;
    if (this.hdmaActive && this.hdmaBlocks > 0) this.hdmaBlock();
  }

  // CPUからのアクセス。OAM DMA中はHRAM/IO以外が使えない
  // （Pan Docs "OAM DMA transfer": CPUはHRAMしか使えない。読みは0xFFを返すとして近似。バス競合の詳細は未再現）
  read(a) {
    if (this.dmaActive && a < 0xff00) return 0xff;
    if (a >= 0x8000 && a < 0xff00 && this.ppu.lcdOn) {
      // モード3はVRAMとOAM、モード2はOAMがCPUから見えない（Pan Docs "Accessing VRAM and OAM"）。読みは0xFF
      const m = this.ppu.mode;
      if (a < 0xa000 ? m === 3 : (a >= 0xfe00 && m >= 2)) return 0xff;
    }
    return this.rawRead(a);
  }
  write(a, v) {
    if (this.dmaActive && a < 0xff00) return;
    if (a >= 0x8000 && a < 0xff00 && this.ppu.lcdOn) {
      const m = this.ppu.mode;
      if (a < 0xa000 ? m === 3 : (a >= 0xfe00 && (m === 2 || m === 3))) return;
    }
    this.rawWrite(a, v);
  }

  rawRead(a) {
    switch (a >> 12) {
      case 0: case 1: case 2: case 3: case 4: case 5: case 6: case 7:
        return this.cart.read(a);
      case 8: case 9:
        return this.vram[(this.vramBank << 13) | (a & 0x1fff)];
      case 10: case 11:
        return this.cart.readRam(a);
      case 12: case 14:
        return this.wram[a & 0xfff];
      case 13:
        return this.wram[(this.wramBank << 12) | (a & 0xfff)];
      default:
        if (a < 0xfe00) return this.rawRead(a - 0x2000); // エコーRAM（0xF000-0xFDFF）
        if (a < 0xfea0) return this.oam[a - 0xfe00];
        if (a < 0xff00) return 0xff; // 使用不可領域（実機はモデル依存。推測で0xFF）
        if (a === 0xffff) return this.ie;
        if (a >= 0xff80) return this.hram[a - 0xff80];
        return this.readIo(a);
    }
  }

  rawWrite(a, v) {
    switch (a >> 12) {
      case 0: case 1: case 2: case 3: case 4: case 5: case 6: case 7:
        this.cart.write(a, v); return;
      case 8: case 9:
        this.vram[(this.vramBank << 13) | (a & 0x1fff)] = v; return;
      case 10: case 11:
        this.cart.writeRam(a, v); return;
      case 12: case 14:
        this.wram[a & 0xfff] = v; return;
      case 13:
        this.wram[(this.wramBank << 12) | (a & 0xfff)] = v; return;
      default:
        if (a < 0xfe00) { this.rawWrite(a - 0x2000, v); return; }
        if (a < 0xfea0) { this.oam[a - 0xfe00] = v; return; }
        if (a < 0xff00) return;
        if (a === 0xffff) { this.ie = v; return; }
        if (a >= 0xff80) { this.hram[a - 0xff80] = v; return; }
        this.writeIo(a, v);
    }
  }

  // 選択されているラインの下位4bit（0=押下）。Pan Docs "Joypad Input"
  joyCompute() {
    let v = 0x0f;
    if (!(this.p1sel & 0x20)) v &= ~(this.buttons & 0x0f);
    if (!(this.p1sel & 0x10)) v &= ~((this.buttons >> 4) & 0x0f);
    return v & 0x0f;
  }
  joyUpdate() {
    const v = this.joyCompute();
    if (this.joyLines & ~v) this.iflag |= 0x10; // 1→0 になったラインがあれば割り込み
    this.joyLines = v;
  }
  setButtons(mask) { this.buttons = mask & 0xff; this.joyUpdate(); }

  readIo(a) {
    if (a >= 0xff10 && a <= 0xff3f) return this.apu.readReg(a);
    if (a === 0xff00) return 0xc0 | this.p1sel | this.joyCompute();
    switch (a) {
      case 0xff01: return this.sb;
      case 0xff02: return this.sc | (this.cgb ? 0x7c : 0x7e); // 未使用ビットは1。CGBではbit1(高速クロック)が読める
      case 0xff04: return this.div >> 8;
      case 0xff05: return this.tima;
      case 0xff06: return this.tma;
      case 0xff07: return this.tac | 0xf8;
      case 0xff0f: return this.iflag | 0xe0;
      case 0xff46: return this.dmaReg;
      case 0xff4d: return this.cgb ? 0x7e | (this.doubleSpeed ? 0x80 : 0) | (this.key1Armed ? 1 : 0) : 0xff;
      case 0xff4f: return this.cgb ? 0xfe | this.vramBank : 0xff;
      case 0xff55: // 進行中: bit7=0・残り-1。中止後: bit7=1・残り-1。完了: 0xFF（Pan Docs "VRAM DMA transfers"）
        return this.cgb ? (this.hdmaActive ? 0 : 0x80) | ((this.hdmaBlocks - 1) & 0x7f) : 0xff;
      case 0xff70: return this.cgb ? 0xf8 | this.wramBank : 0xff;
      case 0xff40: case 0xff41: case 0xff42: case 0xff43: case 0xff44: case 0xff45: case 0xff47:
      case 0xff48: case 0xff49: case 0xff4a: case 0xff4b: case 0xff68: case 0xff69: case 0xff6a:
      case 0xff6b: case 0xff6c:
        return this.ppu.readReg(a);
      default:
        return this.io[a - 0xff00];
    }
  }

  writeIo(a, v) {
    if (a >= 0xff10 && a <= 0xff3f) { this.apu.writeReg(a, v); return; }
    if (a === 0xff00) { this.p1sel = v & 0x30; this.joyUpdate(); return; }
    switch (a) {
      case 0xff01: this.sb = v; return;
      case 0xff02:
        this.sc = v;
        if (v & 0x80 && v & 1) {
          // 内部クロックで開始。CGBのbit1=1は高速（262144Hz、通常の32倍）
          if (this.linkHold >= 0) { this.linkHold = -1; this.link?.send(LINK_ACK, 0xff); } // 待たせていた相手には0xFF
          this.serialActive = true; this.serialCount = 0;
          this.serialLen = this.cgb && v & 2 ? 128 : 4096;
          if (this.onSerial) this.onSerial(this.sb);
        } else if (this.linkHold >= 0 && this.linkReady()) {
          this.linkDeliver(); // 子として準備できた: 待たせていたバイトと交換する
        }
        return;
      case 0xff04: { // DIV書き込みでシステムカウンタ全体をリセット（立ち下がりでTIMAが進むことがある）
        const old = this.timerSignal();
        const apuOld = this.div & (this.doubleSpeed ? 0x2000 : 0x1000);
        this.div = 0;
        if (old && !this.timerSignal()) this.incTima();
        if (apuOld) this.apu.fsClock();
        return;
      }
      case 0xff05:
        if (this.timaReloading) return; // リロードのM-cycleでの書き込みは無視される
        this.tima = v; this.timaOverflow = false; return;
      case 0xff06:
        this.tma = v;
        if (this.timaReloading) this.tima = v;
        return;
      case 0xff07: {
        const old = this.timerSignal();
        this.tac = v & 7;
        if (old && !this.timerSignal()) this.incTima();
        return;
      }
      case 0xff0f: this.iflag = v & 0x1f; return;
      case 0xff46:
        this.dmaReg = v; this.dmaActive = true; this.dmaDelay = 1; this.dmaPos = 0;
        // 0xE000以上の転送元はWRAM(0xC000-0xDFFF)として扱う（Pan Docs）
        this.dmaSrc = (v >= 0xe0 ? v - 0x20 : v) << 8;
        return;
      case 0xff4d: if (this.cgb) this.key1Armed = (v & 1) !== 0; return;
      case 0xff4f: if (this.cgb) this.vramBank = v & 1; return;
      case 0xff51: if (this.cgb) this.hdmaSrc = (this.hdmaSrc & 0x00ff) | (v << 8); return;
      case 0xff52: if (this.cgb) this.hdmaSrc = (this.hdmaSrc & 0xff00) | (v & 0xf0); return;
      case 0xff53: if (this.cgb) this.hdmaDst = 0x8000 | ((this.hdmaDst & 0x00ff) | ((v & 0x1f) << 8)); return;
      case 0xff54: if (this.cgb) this.hdmaDst = 0x8000 | ((this.hdmaDst & 0x1f00) | (v & 0xf0)); return;
      case 0xff55:
        if (!this.cgb) return;
        if (this.hdmaActive && !(v & 0x80)) { this.hdmaActive = false; return; } // 進行中のHDMAを中止
        this.hdmaBlocks = (v & 0x7f) + 1;
        if (v & 0x80) { this.hdmaActive = true; }
        else { while (this.hdmaBlocks > 0) this.hdmaBlock(); } // GDMA: 即時転送
        return;
      case 0xff70: if (this.cgb) this.wramBank = (v & 7) || 1; return;
      case 0xff40: case 0xff41: case 0xff42: case 0xff43: case 0xff45: case 0xff47:
      case 0xff48: case 0xff49: case 0xff4a: case 0xff4b: case 0xff68: case 0xff69: case 0xff6a:
      case 0xff6b: case 0xff6c:
        this.ppu.writeReg(a, v); return;
      default:
        this.io[a - 0xff00] = v;
    }
  }
}
