// 音声出力（メインスレッド側）。AudioContext + AudioWorklet。
// iOS対策: AudioContextは最初のタップ（ユーザー操作）の中で start() を呼んで作り、resume する。
// バックグラウンドから戻ったときも resume() を呼ぶ。
// 非対応環境（AudioWorkletなし）では start() が例外を投げる。呼び出し側は無音で続行する。

export class AudioOut {
  constructor() {
    this.ctx = null;
    this.node = null;
    this.sampleRate = 48000;
    this.level = 0;      // Worklet側のバッファ残量（フレーム）
    this.underruns = 0;
  }

  get running() { return !!this.ctx && this.ctx.state === 'running'; }

  async start() {
    if (this.ctx) { await this.resume(); return; }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC || !('audioWorklet' in AC.prototype)) throw new Error('このブラウザはAudioWorkletに未対応です');
    // iOSのサイレントスイッチでも鳴らす（iOS 16.4+。未対応なら無視される）
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* 無視 */ }
    const ctx = new AC({ latencyHint: 'interactive' });
    ctx.resume().catch(() => {}); // ユーザー操作の中で同期的にresumeを要求しておく（iOS）
    await ctx.audioWorklet.addModule(new URL('./audio-worklet.js', import.meta.url));
    const node = new AudioWorkletNode(ctx, 'gb-audio', { outputChannelCount: [2] });
    node.port.onmessage = (e) => { this.level = e.data.level; this.underruns = e.data.underruns; };
    node.connect(ctx.destination);
    this.ctx = ctx; this.node = node; this.sampleRate = ctx.sampleRate;
    await this.resume();
  }

  async resume() {
    if (this.ctx && this.ctx.state !== 'running') { try { await this.ctx.resume(); } catch { /* ユーザー操作が必要 */ } }
  }
  async suspend() { if (this.ctx && this.ctx.state === 'running') await this.ctx.suspend(); }

  // frames分のサンプル(L,R交互)をWorkletへ送る。bufは使い回してよい（コピーして転送する）
  push(buf, frames) {
    if (!this.node || frames <= 0) return;
    const copy = buf.slice(0, frames * 2);
    this.node.port.postMessage({ samples: copy }, [copy.buffer]);
  }
  clear() { if (this.node) this.node.port.postMessage({ clear: true }); }
}
