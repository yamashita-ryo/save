// 「プレイ」画面: エミュレーターコアの駆動、描画、音、入力。
// セーブ連携: 起動時に db.getSave() のSRAM/RTCを読み（RTCは advance() で経過時間を足す）、
// 書き換えがあれば js/savesync.js が db.commitSave() で保存する。ROMも端末外へは送らない。

import * as db from './db.js';
import { GameBoy } from './core/gameboy.js';
import { AudioOut } from './audio.js';
import { Input } from './input.js';
import { advance } from './rtc.js';
import { SaveSync } from './savesync.js';
import { LinkPanel } from './linkui.js';

// 実機のフレーム周期: 70224クロック / 4194304Hz = 約16.7427ms（約59.7275Hz）
const FRAME_MS = (70224 / 4194304) * 1000;
const FF_SPEED = 3;      // 早送りの倍率
const MAX_CATCHUP = 8;   // 1回の描画で進める最大フレーム数
const LINK_TIMEOUT_MS = 4000; // 通信の返事がこれ以上来なければ、0xFFを受け取ったことにして再開する
const KICK_FRAMES = 4;   // 通信の返事が届いた瞬間に、遅れを取り戻すため進める最大フレーム数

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
    this.muted = false;
    this.opened = false;
    this.abuf = new Float32Array(4096 * 2);
    this.wakeLock = null;
    this.sync = null;
    this.closing = false;
    this.fpsCount = 0; this.fpsAt = 0;
    this.loop = this.loop.bind(this);
    this.wired = false;
    this.panelOpen = false; // 通信パネルを開いている間はゲームを止める
    this.dirty = false;     // 描画していない完成フレームがある
    this.waitSince = 0;     // 通信の返事を待ち始めた時刻
    this.link = new LinkPanel(this);
    this.onVisibility = () => {
      if (document.hidden) { this.sync?.flushNow(); this.pause(); } else this.resume();
    };
    // iOSはバックグラウンドで強制終了されることがあるので、隠れる・離れる時点で即保存する
    this.onPageHide = () => { this.sync?.flushNow(); };
  }

  wire() {
    if (this.wired) return;
    this.wired = true;
    this.canvas = $('play-canvas');
    this.ctx = this.canvas.getContext('2d', { alpha: false });
    $('play-close').addEventListener('click', () => this.close());
    window.addEventListener('pagehide', this.onPageHide);
    $('play-ff').addEventListener('click', () => this.setFast(!this.fast));
    $('play-sound').addEventListener('click', () => this.enableSound());
    $('play-link').addEventListener('click', () => this.link.show());
    this.input.attachTouch($('play'));
    // 連続タップ（ダブルタップ）やピンチで画面が拡大されるのを止める（iOS Safari / ホーム画面アプリ）。
    // touch-action のCSSに加えて、iOS固有のgesture系イベントと、300ms以内の2回目のタッチ終了も抑止する。
    const root = $('play');
    for (const t of ['gesturestart', 'gesturechange', 'gestureend']) root.addEventListener(t, (e) => e.preventDefault());
    let lastEnd = 0;
    root.addEventListener('touchend', (e) => {
      const now = Date.now();
      if (now - lastEnd < 350) e.preventDefault();
      lastEnd = now;
    }, { passive: false });
    root.addEventListener('touchmove', (e) => { if (e.touches.length > 1 || e.scale > 1) e.preventDefault(); }, { passive: false });
    root.addEventListener('dblclick', (e) => e.preventDefault());
    this.input.onToggleFast = () => this.setFast(!this.fast);
    this.input.onEscape = () => this.close();
    // 最初のタップでAudioContextをresumeする（iOS対策）
    $('play').addEventListener('pointerdown', () => { if (this.opened && !this.audio.running) this.audio.resume(); }, { passive: true });
    this.ro = new ResizeObserver(() => this.fit());
    this.ro.observe($('play-screen'));
    window.addEventListener('orientationchange', () => setTimeout(() => this.fit(), 100));
  }

  // プレイ中だけ、ページの拡大を禁止する（すでに拡大されていた場合も、倍率1に戻る）
  lockZoom(on) {
    const m = document.querySelector('meta[name="viewport"]');
    if (!m) return;
    if (!this.baseViewport) this.baseViewport = m.getAttribute('content');
    m.setAttribute('content', on ? `${this.baseViewport}, maximum-scale=1, minimum-scale=1, user-scalable=no` : this.baseViewport);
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
    this.lockZoom(true);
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
      // 保存済みのセーブとRTCを読む。RTCは、閉じていた間の経過時間を足してから渡す
      const saved = await db.getSave(game.id);
      const gb = new GameBoy({
        rom,
        sram: saved?.sram ?? null,
        rtc: saved?.rtc ? advance(saved.rtc) : null,
        now: () => Date.now(),
      });
      const ramLen = gb.getSram().length;
      if (saved && saved.sram.length !== ramLen) {
        this.setStatus(`セーブのサイズ(${saved.sram.length}バイト)がROMの想定(${ramLen}バイト)と違います。`, 'warn');
      }
      const audioOk = await audioReady;
      if (!this.opened) return; // 読み込み中に閉じられた
      if (audioOk) gb.setAudioRate(this.audio.sampleRate);
      this.audioOk = audioOk;
      this.gb = gb;
      this.link.net.attach(gb); // 起動が終わる前に通信パネルでつないでいても、起動したコアにつなぐ
      this.sync = new SaveSync({ gb, game, store: db, onStatus: (s) => this.onSaveStatus(s) });
      this.img = new ImageData(gb.framebuffer, 160, 144); // コアのバッファを直接見る（コピーなし）
      if (!$('play-status').textContent.length || $('play-status').textContent.startsWith('読み込み中')) this.setStatus('');
      this.input.attachKeyboard();
      document.addEventListener('visibilitychange', this.onVisibility);
      this.updateSoundButton();
      this.resume();
    } catch (e) {
      this.setStatus(`起動できません: ${e.message}`, 'error');
    }
  }

  onSaveStatus(s) {
    if (s.kind === 'ok') {
      $('play-saved').textContent = `保存 ${new Date(s.at).toLocaleTimeString('ja-JP')}`;
      if (this.saveErr) { this.saveErr = false; this.setStatus(''); }
    } else {
      this.saveErr = true;
      this.setStatus(`セーブを保存できません（${s.message}）。自動で再試行します。このまま閉じると直近の変更が失われるおそれがあります`, 'error');
    }
  }

  // 音ボタン: 鳴っていればミュートの切り替え、鳴っていない（未起動・ブラウザに止められた）ときは起動する
  enableSound() {
    if (this.audioOk && this.audio.running) {
      this.muted = !this.muted;
      if (this.muted) this.audio.clear(); // 溜まっている分を捨てて、すぐ無音にする
      this.updateSoundButton();
      return;
    }
    this.audio.start().then(() => {
      if (this.gb) this.gb.setAudioRate(this.audio.sampleRate);
      this.audioOk = true;
      this.muted = false;
      this.updateSoundButton();
    }, (e) => this.setStatus(`音を出せません: ${e.message}`, 'warn'));
  }
  updateSoundButton() {
    const b = $('play-sound');
    const on = this.audioOk && !this.muted && this.audio.running;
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
    if (!this.gb || this.raf || document.hidden || this.panelOpen) return;
    this.last = null; this.acc = 0; this.fpsAt = 0; this.fpsCount = 0;
    this.raf = requestAnimationFrame(this.loop);
    this.audio.resume().then(() => this.updateSoundButton());
    this.requestWakeLock();
  }

  pause() {
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
    this.input.resetAll();
    this.audio.suspend().then(() => this.updateSoundButton());
    this.releaseWakeLock();
  }

  // 通信パネルの開閉（開いている間はゲームを止める。画面の消灯は防ぐ）
  pauseForPanel(on) {
    this.panelOpen = on;
    if (on) { this.pause(); this.requestWakeLock(); } else this.resume();
  }
  notify(msg) { this.setStatus(msg, 'warn'); setTimeout(() => { if ($('play-status').textContent === msg) this.setStatus(''); }, 5000); }

  // 通信の返事が届いたとき（js/netlink.js から）: 次の描画を待たずに、溜まっている時間の分だけ進める。
  // 1バイトごとに描画1回分（最大16ms）待つと、交換に何倍も時間がかかるため。
  kick() {
    const gb = this.gb;
    if (!gb || !this.raf) return;
    this.waitSince = 0;
    let n = 0;
    while (this.acc >= FRAME_MS && n < KICK_FRAMES) {
      if (!gb.runFrame()) break;
      this.acc -= FRAME_MS; n++;
      this.pumpAudio();
    }
    if (n) { this.dirty = true; this.fpsCount += n; }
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
    this.sync?.poll(ts);
    gb.setButtons(this.input.mask);
    let n = 0, stalled = false;
    while (this.acc >= FRAME_MS && n < MAX_CATCHUP) {
      if (!gb.runFrame()) { stalled = true; break; } // 通信の返事待ち
      this.acc -= FRAME_MS;
      n++;
      this.pumpAudio();
    }
    if (stalled) {
      // 返事待ちの間の時間は取っておき、返事が来たら kick() で進める（上限あり）
      if (this.acc > FRAME_MS * MAX_CATCHUP) this.acc = FRAME_MS * MAX_CATCHUP;
      if (!this.waitSince) this.waitSince = ts;
      else if (ts - this.waitSince > LINK_TIMEOUT_MS) { gb.linkAbort(); this.waitSince = 0; }
    } else {
      this.waitSince = 0;
      if (this.acc > FRAME_MS * 2) this.acc = FRAME_MS; // 処理が追いつかないときは遅れを溜めない
    }
    this.fpsCount += n;
    if (n || this.dirty) {
      this.ctx.putImageData(this.img, 0, 0);
      this.dirty = false;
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
      if (!this.fast && this.audioOk && !this.muted) this.audio.push(this.abuf, f);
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

  async close() {
    if (!this.opened || this.closing) return;
    this.closing = true;
    this.pause(); // まずゲームを止める（以降の書き込みを止めてから保存する）
    if (this.sync) {
      const ok = await this.sync.flushNow();
      if (!ok && !confirm('セーブを保存できませんでした。このまま閉じると、直近の変更が失われます。閉じますか？')) {
        this.closing = false;
        this.resume();
        return;
      }
    }
    this.opened = false;
    this.closing = false;
    this.link.shutdown();
    this.panelOpen = false;
    this.input.detach();
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.gb = null; this.img = null; this.game = null; this.sync = null; this.saveErr = false;
    $('play-saved').textContent = '';
    this.setFast(false);
    $('play').classList.add('hidden');
    document.body.classList.remove('playing');
    this.lockZoom(false);
    window.dispatchEvent(new CustomEvent('gbc-play-closed')); // 一覧・セーブ情報の再読み込み用
  }
}

export const player = new Player();
export const openPlay = (game) => player.open(game);
