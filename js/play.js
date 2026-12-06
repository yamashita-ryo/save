// 「プレイ」画面: エミュレーターコアの駆動、描画、音、入力。
// M5時点ではセーブの読み書きはしない（M6で追加）。ROMはIndexedDBから読むだけで、外部へは送らない。

import * as db from './db.js';
import { GameBoy } from './core/gameboy.js';
import { AudioOut } from './audio.js';
import { Input } from './input.js';

// 実機のフレーム周期: 70224クロック / 4194304Hz = 約16.7427ms（約59.7275Hz）
const FRAME_MS = (70224 / 4194304) * 1000;
const FF_SPEED = 3;      // 早送りの倍率
const MAX_CATCHUP = 8;   // 1回の描画で進める最大フレーム数

const $ = (id) => document.getElementById(id);

export class Player {
  constructor() {
    this.audio = new AudioOut();
    this.input = new Input();
    this.gb = null;
    this.game = null;
    this.raf = 0;
    this.last = null;
    this.acc = 0;
    this.fast = false;
    this.opened = false;
    this.abuf = new Float32Array(4096 * 2);
    this.wakeLock = null;
    this.fpsCount = 0; this.fpsAt = 0;
    this.loop = this.loop.bind(this);
    this.wired = false;
    this.onVisibility = () => (document.hidden ? this.pause() : this.resume());
  }

  wire() {
    if (this.wired) return;
    this.wired = true;
    this.canvas = $('play-canvas');
    this.ctx = this.canvas.getContext('2d', { alpha: false });
    $('play-close').addEventListener('click', () => this.close());
    $('play-ff').addEventListener('click', () => this.setFast(!this.fast));
    $('play-sound').addEventListener('click', () => this.enableSound());
    this.input.attachTouch($('play'));
    this.input.onToggleFast = () => this.setFast(!this.fast);
    this.input.onEscape = () => this.close();
    // 最初のタップでAudioContextをresumeする（iOS対策）
    $('play').addEventListener('pointerdown', () => { if (this.opened && !this.audio.running) this.audio.resume(); }, { passive: true });
    this.ro = new ResizeObserver(() => this.fit());
    this.ro.observe($('play-screen'));
    window.addEventListener('orientationchange', () => setTimeout(() => this.fit(), 100));
  }

  setStatus(msg, kind = '') {
    const el = $('play-status');
    el.textContent = msg;
    el.className = `play-status ${msg ? kind : 'hidden'}`;
  }

  // 整数倍スケール（物理ピクセル単位）。縦横どちらの向きでも、収まる最大の整数倍にする
  fit() {
    const box = $('play-screen');
    const dpr = window.devicePixelRatio || 1;
    const w = box.clientWidth * dpr, h = box.clientHeight * dpr;
    const scale = Math.max(1, Math.floor(Math.min(w / 160, h / 144)));
    this.canvas.style.width = `${(160 * scale) / dpr}px`;
    this.canvas.style.height = `${(144 * scale) / dpr}px`;
  }

  // ユーザー操作（クリック）の中から同期的に呼ぶこと。AudioContextの生成がその中で行われる。
  open(game) {
    this.wire();
    if (this.opened) return Promise.resolve();
    this.opened = true;
    this.game = game;
    $('play').classList.remove('hidden');
    document.body.classList.add('playing');
    $('play-title').textContent = game.title || '';
    this.setStatus('読み込み中…');
    this.fit();
    // ↓ awaitより前に呼ぶ（iOSはユーザー操作の中でないと音を出せない）
    const audioReady = this.audio.start().then(() => true, (e) => {
      this.setStatus(`音を出せません: ${e.message}`, 'warn');
      return false;
    });
    return this.boot(game, audioReady);
  }

  async boot(game, audioReady) {
    try {
      const rom = await db.getRomData(game.id);
      if (!rom) throw new Error('ROMが見つかりません');
      const gb = new GameBoy({ rom, now: () => Date.now() });
      const audioOk = await audioReady;
      if (!this.opened) return; // 読み込み中に閉じられた
      if (audioOk) gb.setAudioRate(this.audio.sampleRate);
      this.audioOk = audioOk;
      this.gb = gb;
      this.img = new ImageData(gb.framebuffer, 160, 144); // コアのバッファを直接見る（コピーなし）
      if (audioOk) this.setStatus(''); else if (!$('play-status').textContent) this.setStatus('');
      this.input.attachKeyboard();
      document.addEventListener('visibilitychange', this.onVisibility);
      this.updateSoundButton();
      this.resume();
    } catch (e) {
      this.setStatus(`起動できません: ${e.message}`, 'error');
    }
  }

  enableSound() {
    this.audio.start().then(() => {
      if (this.gb) this.gb.setAudioRate(this.audio.sampleRate);
      this.audioOk = true;
      this.updateSoundButton();
    }, (e) => this.setStatus(`音を出せません: ${e.message}`, 'warn'));
  }
  updateSoundButton() {
    const b = $('play-sound');
    const on = this.audioOk && this.audio.running;
    b.textContent = on ? '音 ON' : '音 OFF';
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  setFast(on) {
    this.fast = on;
    $('play-ff').setAttribute('aria-pressed', on ? 'true' : 'false');
    $('play-ff').classList.toggle('on', on);
    if (!on) this.audio.clear(); // 早送り中に溜まった分を捨てて、通常速度に戻す
  }

  // --- ループ ---
  resume() {
    if (!this.gb || this.raf || document.hidden) return;
    this.last = null; this.acc = 0; this.fpsAt = 0; this.fpsCount = 0;
    this.raf = requestAnimationFrame(this.loop);
    this.audio.resume().then(() => this.updateSoundButton());
    this.requestWakeLock();
  }

  pause() {
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
    this.input.resetAll();
    this.audio.suspend();
    this.releaseWakeLock();
    this.updateSoundButton();
  }

  loop(ts) {
    this.raf = requestAnimationFrame(this.loop);
    if (this.last === null) { this.last = ts; return; }
    let dt = ts - this.last;
    this.last = ts;
    if (dt > 100) dt = FRAME_MS; // 長い停止の後に早送りで追いつこうとしない
    this.acc += dt * (this.fast ? FF_SPEED : 1);
    const gb = this.gb;
    this.input.pollGamepad();
    gb.setButtons(this.input.mask);
    let n = 0;
    while (this.acc >= FRAME_MS && n < MAX_CATCHUP) {
      gb.runFrame();
      this.acc -= FRAME_MS;
      n++;
      this.pumpAudio();
    }
    if (this.acc > FRAME_MS * 2) this.acc = FRAME_MS; // 処理が追いつかないときは遅れを溜めない
    if (n) {
      this.ctx.putImageData(this.img, 0, 0);
      this.fpsCount += n;
    }
    if (!this.fpsAt) this.fpsAt = ts;
    if (ts - this.fpsAt >= 1000) {
      $('play-fps').textContent = `${Math.round((this.fpsCount * 1000) / (ts - this.fpsAt))}fps`;
      this.fpsCount = 0; this.fpsAt = ts;
    }
  }

  pumpAudio() {
    // 早送り中は音を捨てる（ピッチが上がるため）
    for (;;) {
      const f = this.gb.drainAudio(this.abuf);
      if (!f) break;
      if (!this.fast && this.audioOk) this.audio.push(this.abuf, f);
      if (f < this.abuf.length >> 1) break;
    }
  }

  async requestWakeLock() {
    try {
      if ('wakeLock' in navigator && !this.wakeLock) {
        this.wakeLock = await navigator.wakeLock.request('screen');
        this.wakeLock.addEventListener('release', () => { this.wakeLock = null; });
      }
    } catch { /* 取得できなくても続行 */ }
  }
  releaseWakeLock() { try { this.wakeLock?.release(); } catch { /* 無視 */ } this.wakeLock = null; }

  close() {
    if (!this.opened) return;
    this.pause();
    this.opened = false;
    this.input.detach();
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.gb = null; this.img = null; this.game = null;
    this.setFast(false);
    $('play').classList.add('hidden');
    document.body.classList.remove('playing');
  }
}

export const player = new Player();
export const openPlay = (game) => player.open(game);
