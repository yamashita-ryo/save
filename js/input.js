// 入力: キーボード、タッチ（Pointer Events・マルチタッチ）、Gamepad API。
// ボタンのビット割り当ては js/core/gameboy.js の setButtons と同じ。

export const BTN = { A: 1, B: 2, SELECT: 4, START: 8, RIGHT: 16, LEFT: 32, UP: 64, DOWN: 128 };

const KEYS = {
  ArrowRight: BTN.RIGHT, ArrowLeft: BTN.LEFT, ArrowUp: BTN.UP, ArrowDown: BTN.DOWN,
  KeyD: BTN.RIGHT, KeyA: BTN.LEFT, KeyW: BTN.UP, KeyS: BTN.DOWN,
  KeyX: BTN.A, KeyK: BTN.A, KeyZ: BTN.B, KeyJ: BTN.B,
  Enter: BTN.START, ShiftLeft: BTN.SELECT, ShiftRight: BTN.SELECT, Backspace: BTN.SELECT,
};
const TOUCH_BTN = { a: BTN.A, b: BTN.B, start: BTN.START, select: BTN.SELECT };

export class Input {
  constructor() {
    this.touch = 0;
    this.keys = 0;
    this.pad = 0;
    this.padName = '';
    this.pointers = new Map(); // pointerId → ビット
    this.onToggleFast = null;
    this.onEscape = null;
    this.cleanups = [];
    this.keysDown = new Set();
  }

  get mask() { return this.touch | this.keys | this.pad; }

  resetAll() {
    this.touch = 0; this.keys = 0; this.pad = 0;
    this.pointers.clear(); this.keysDown.clear();
    for (const el of document.querySelectorAll('#play [data-btn].on')) el.classList.remove('on');
    const dp = document.getElementById('dpad');
    if (dp) dp.dataset.dir = '';
  }

  // --- キーボード ---
  attachKeyboard() {
    // 入力欄（通信パネルのコード欄など）での文字入力は、ゲームの操作として扱わない
    const typing = (e) => !!e.target?.closest?.('input, textarea, select');
    const down = (e) => {
      if (typing(e)) return;
      if (e.repeat) { if (KEYS[e.code] || e.code === 'Space') e.preventDefault(); return; }
      if (e.code === 'Space') { e.preventDefault(); this.onToggleFast?.(); return; }
      if (e.code === 'Escape') { this.onEscape?.(); return; }
      const b = KEYS[e.code];
      if (!b) return;
      e.preventDefault();
      this.keysDown.add(e.code);
      this.recalcKeys();
    };
    const up = (e) => {
      if (typing(e) || !KEYS[e.code]) return;
      e.preventDefault();
      this.keysDown.delete(e.code);
      this.recalcKeys();
    };
    const blur = () => this.resetAll();
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    this.cleanups.push(() => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
    });
  }
  recalcKeys() {
    let m = 0;
    for (const c of this.keysDown) m |= KEYS[c];
    this.keys = m;
  }

  // --- タッチ（Pointer Events。ボタンごとに独立して複数同時押しできる） ---
  attachTouch(root) {
    const recalc = () => {
      let m = 0;
      for (const v of this.pointers.values()) m |= v;
      this.touch = m;
    };
    for (const el of root.querySelectorAll('[data-btn]')) {
      const bit = TOUCH_BTN[el.dataset.btn];
      const press = (e) => {
        e.preventDefault();
        try { el.setPointerCapture(e.pointerId); } catch { /* 無視 */ }
        this.pointers.set(e.pointerId, bit); el.classList.add('on'); recalc();
      };
      const release = (e) => {
        this.pointers.delete(e.pointerId); recalc();
        // 同じボタンを別の指がまだ押していなければ見た目を戻す
        if (![...this.pointers.values()].some((v) => v === bit)) el.classList.remove('on');
      };
      el.addEventListener('pointerdown', press);
      el.addEventListener('pointerup', release);
      el.addEventListener('pointercancel', release);
      el.addEventListener('lostpointercapture', release);
      el.addEventListener('contextmenu', (e) => e.preventDefault());
    }
    // 十字キー: 1つの領域として扱い、指の位置から8方向を決める（指を滑らせて方向を変えられる）
    const dp = root.querySelector('#dpad');
    if (dp) {
      const dirOf = (e) => {
        const r = dp.getBoundingClientRect();
        const dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
        const len = Math.hypot(dx, dy);
        if (len < r.width * 0.12) return 0; // 中央の不感帯
        let m = 0;
        if (dx / len > 0.38) m |= BTN.RIGHT;
        if (dx / len < -0.38) m |= BTN.LEFT;
        if (dy / len > 0.38) m |= BTN.DOWN;
        if (dy / len < -0.38) m |= BTN.UP;
        return m;
      };
      const show = (m) => {
        dp.dataset.dir = [m & BTN.UP ? 'u' : '', m & BTN.DOWN ? 'd' : '', m & BTN.LEFT ? 'l' : '', m & BTN.RIGHT ? 'r' : ''].join('');
      };
      const set = (e) => {
        e.preventDefault();
        const m = dirOf(e);
        this.pointers.set(e.pointerId, m); recalc(); show(m);
      };
      const end = (e) => {
        this.pointers.delete(e.pointerId); recalc();
        show(0);
      };
      dp.addEventListener('pointerdown', (e) => { try { dp.setPointerCapture(e.pointerId); } catch { /* 無視 */ } set(e); });
      dp.addEventListener('pointermove', (e) => { if (this.pointers.has(e.pointerId)) set(e); });
      dp.addEventListener('pointerup', end);
      dp.addEventListener('pointercancel', end);
      dp.addEventListener('lostpointercapture', end);
      dp.addEventListener('contextmenu', (e) => e.preventDefault());
    }
  }

  // --- Gamepad（standardマッピング）。毎フレーム呼ぶ ---
  // 任天堂の配置に合わせ、右の面ボタン(1)=A、下(0)=B。上(3)もA、左(2)もBに割り当てる。
  pollGamepad() {
    if (!navigator.getGamepads) return;
    let m = 0, name = '';
    for (const p of navigator.getGamepads()) {
      if (!p || !p.connected) continue;
      name = p.id;
      const b = (i) => !!p.buttons[i]?.pressed;
      if (b(1) || b(3)) m |= BTN.A;
      if (b(0) || b(2)) m |= BTN.B;
      if (b(8)) m |= BTN.SELECT;
      if (b(9)) m |= BTN.START;
      if (b(12)) m |= BTN.UP;
      if (b(13)) m |= BTN.DOWN;
      if (b(14)) m |= BTN.LEFT;
      if (b(15)) m |= BTN.RIGHT;
      const x = p.axes[0] ?? 0, y = p.axes[1] ?? 0;
      if (x > 0.5) m |= BTN.RIGHT; else if (x < -0.5) m |= BTN.LEFT;
      if (y > 0.5) m |= BTN.DOWN; else if (y < -0.5) m |= BTN.UP;
    }
    this.pad = m; this.padName = name;
  }

  detach() {
    for (const f of this.cleanups) f();
    this.cleanups = [];
    this.resetAll();
  }
}
