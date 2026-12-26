// プレイ画面の「通信」パネル: 2台のスマホを同じWi-Fiでつなぐ（js/netlink.js）。
// 流れ: ホストが「部屋を作る」→ 接続コード（QR）を見せる → ゲストが読み取って返事コード（QR）を見せる
//      → ホストが返事コードを読み取る → つながる。
// QRの読み取りはBarcodeDetector（Android Chromeなど）があればカメラで行う。無い端末（iPhoneのSafari等）は
// コピー＆貼り付け（共有シート、AirDropやメッセージ）でコードを渡す。

import { NetLink } from './netlink.js';
import { makeQr, drawQr } from './qr.js';

const $ = (id) => document.getElementById(id);
const canScan = () => 'BarcodeDetector' in window && !!navigator.mediaDevices?.getUserMedia;

export class LinkPanel {
  // player: play.js の Player（pauseForPanel / resumeFromPanel / kick / gb を使う）
  constructor(player) {
    this.player = player;
    this.net = new NetLink({
      onState: (s, d) => this.onState(s, d),
      onPeer: () => this.onState(this.net.state),
      onAck: () => player.kick(),
    });
    this.mode = '';       // 'host' | 'join'
    this.stream = null;   // カメラ
    this.scanTimer = 0;
    this.wired = false;
  }

  wire() {
    if (this.wired) return;
    this.wired = true;
    $('link-close').addEventListener('click', () => this.hide());
    $('link-host').addEventListener('click', () => this.startHost());
    $('link-join').addEventListener('click', () => this.startJoin());
    $('link-go').addEventListener('click', () => this.submit());
    $('link-cut').addEventListener('click', () => { this.net.close(); this.reset(); });
    $('link-copy').addEventListener('click', () => this.copy());
    $('link-share').addEventListener('click', () => this.share());
    $('link-paste').addEventListener('click', () => this.paste());
    $('link-scan').addEventListener('click', () => (this.stream ? this.stopScan() : this.startScan()));
    $('link-share').classList.toggle('hidden', !navigator.share);
    $('link-scan').classList.toggle('hidden', !canScan());
  }

  get connected() { return this.net.state === 'open'; }

  show() {
    this.wire();
    $('link').classList.remove('hidden');
    this.player.pauseForPanel(true);
    if (!this.mode && !this.connected) this.reset();
    this.onState(this.net.state);
  }
  hide() {
    this.stopScan();
    $('link').classList.add('hidden');
    this.player.pauseForPanel(false);
  }
  get visible() { return !$('link').classList.contains('hidden'); }

  // プレイ画面を閉じるとき
  shutdown() {
    this.stopScan();
    this.net.close(true);
    this.net.detach();
    this.mode = '';
    if (this.wired) $('link').classList.add('hidden');
    this.updateButton();
  }

  reset() {
    this.mode = '';
    this.stopScan();
    $('link-menu').classList.remove('hidden');
    $('link-show').classList.add('hidden');
    $('link-read').classList.add('hidden');
    $('link-input').value = '';
    this.setMsg('');
  }

  setMsg(msg, kind = '') {
    const el = $('link-state');
    el.textContent = msg;
    el.className = `link-state ${kind}`;
  }

  info() { return { title: this.player.game?.title || '' }; }

  async startHost() {
    this.reset();
    this.mode = 'host';
    $('link-menu').classList.add('hidden');
    this.setMsg('準備しています…');
    try {
      this.net.attach(this.player.gb);
      const code = await this.net.host(this.info());
      this.showCode(code, '① 相手の端末で「部屋に入る」を押し、このコードを読み取ってもらってください。');
      this.showRead('② 相手の画面に出た「返事コード」を読み取るか、貼り付けてください。');
      this.setMsg('');
    } catch (e) { this.error(e); }
  }

  startJoin() {
    this.reset();
    this.mode = 'join';
    $('link-menu').classList.add('hidden');
    this.net.attach(this.player.gb);
    this.showRead('相手の画面に出ている「接続コード」を読み取るか、貼り付けてください。');
  }

  async submit() {
    const code = $('link-input').value.trim();
    if (!code) { this.setMsg('コードを入れてください', 'warn'); return; }
    this.stopScan();
    try {
      if (this.mode === 'host') {
        this.setMsg('接続しています…');
        await this.net.accept(code);
      } else {
        this.setMsg('準備しています…');
        const answer = await this.net.join(code, this.info());
        $('link-read').classList.add('hidden');
        this.showCode(answer, 'この「返事コード」を相手に読み取ってもらってください。つながると自動で表示が変わります。');
        this.setMsg('相手が読み取るのを待っています…');
      }
    } catch (e) { this.error(e); }
  }

  error(e) {
    this.setMsg(e.message || String(e), 'error');
  }

  showCode(code, msg) {
    this.code = code;
    $('link-show').classList.remove('hidden');
    $('link-show-msg').textContent = msg;
    $('link-code').value = code;
    const qr = makeQr(new TextEncoder().encode(code));
    const canvas = $('link-qr');
    const dpr = window.devicePixelRatio || 1;
    const css = Math.min(280, window.innerWidth - 64);
    const scale = Math.max(2, Math.floor((css * dpr) / (qr.size + 8)));
    drawQr(canvas, qr, scale);
    canvas.style.width = `${canvas.width / dpr}px`;
    canvas.style.height = `${canvas.height / dpr}px`;
  }

  showRead(msg) {
    $('link-read').classList.remove('hidden');
    $('link-read-msg').textContent = msg;
    $('link-input').value = '';
  }

  async copy() {
    try { await navigator.clipboard.writeText(this.code); this.setMsg('コピーしました'); }
    catch { $('link-code').closest('details').open = true; $('link-code').select(); this.setMsg('コードを選択しました。コピーしてください', 'warn'); }
  }
  async share() {
    try { await navigator.share({ text: this.code }); } catch { /* キャンセル */ }
  }
  async paste() {
    try {
      const s = await navigator.clipboard.readText();
      if (s) { $('link-input').value = s.trim(); this.submit(); }
    } catch { this.setMsg('貼り付けできませんでした。入力欄を長押しして貼り付けてください', 'warn'); }
  }

  // --- カメラでQRを読む（BarcodeDetectorのある端末だけ） ---
  async startScan() {
    try {
      const det = new window.BarcodeDetector({ formats: ['qr_code'] });
      this.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      const v = $('link-video');
      v.srcObject = this.stream;
      v.classList.remove('hidden');
      await v.play();
      $('link-scan').textContent = '読み取りをやめる';
      const tick = async () => {
        if (!this.stream) return;
        try {
          const found = await det.detect(v);
          const hit = found.find((f) => f.rawValue?.startsWith('GBL1'));
          if (hit) { $('link-input').value = hit.rawValue; this.stopScan(); this.submit(); return; }
        } catch { /* 次のフレームで再試行 */ }
        this.scanTimer = setTimeout(tick, 200);
      };
      tick();
    } catch (e) {
      this.stopScan();
      this.setMsg(`カメラを使えません（${e.message}）。コードを貼り付けてください`, 'warn');
    }
  }
  stopScan() {
    clearTimeout(this.scanTimer);
    if (this.stream) for (const tr of this.stream.getTracks()) tr.stop();
    this.stream = null;
    if (!this.wired) return;
    const v = $('link-video');
    v.srcObject = null;
    v.classList.add('hidden');
    $('link-scan').textContent = 'カメラで読み取る';
  }

  onState(s, detail = '') {
    this.updateButton();
    if (!this.wired) return;
    const peer = this.net.peer?.title ? `（相手: ${this.net.peer.title}）` : '';
    // 参加側は相手が返事コードを読み取るまで制限時間なしで待つので、途中でやめられるようにする
    const waiting = s === 'answering';
    $('link-cut').classList.toggle('hidden', s !== 'open' && !waiting);
    $('link-cut').textContent = waiting ? 'やめる' : '切断する';
    if (s === 'open') {
      this.stopScan();
      $('link-menu').classList.add('hidden');
      $('link-show').classList.add('hidden');
      $('link-read').classList.add('hidden');
      this.setMsg(`つながりました${peer}。ゲーム内で通信を始めてください。`, 'ok');
      if (this.visible && !this.autoHide) this.autoHide = setTimeout(() => { this.autoHide = 0; if (this.connected) this.hide(); }, 1500);
    } else if (s === 'closed' || s === 'failed') {
      this.reset();
      this.setMsg(detail || '切断しました', s === 'failed' ? 'error' : 'warn');
      if (!this.visible) this.player.notify(detail || '通信が切れました');
    }
  }

  updateButton() {
    const b = document.getElementById('play-link');
    if (!b) return;
    const on = this.net.state === 'open';
    b.textContent = on ? '通信中' : '通信';
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
}
