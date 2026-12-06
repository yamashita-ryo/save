// AudioWorklet: メインスレッドから届いたステレオ(L,R交互)のサンプルをリングバッファに溜め、
// 音声スレッドで再生する。あふれたら古いものを捨て（遅延を一定以下に保つ）、足りなければ無音にする。
// リング本体(GbRing)は DOM/AudioWorklet に依存しないので、Nodeの単体テストからも使う。

export class GbRing {
  constructor(capFrames = 8192) {
    this.cap = capFrames;
    this.buf = new Float32Array(capFrames * 2);
    this.rd = 0; this.wr = 0; // フレーム単位の単調増加カウンタ
  }
  get size() { return this.wr - this.rd; }
  clear() { this.rd = this.wr = 0; }
  // samples: Float32Array（L,R交互）
  write(samples) {
    const n = samples.length >> 1;
    for (let i = 0; i < n; i++) {
      if (this.wr - this.rd >= this.cap) this.rd++;
      const p = (this.wr % this.cap) << 1;
      this.buf[p] = samples[i * 2]; this.buf[p + 1] = samples[i * 2 + 1];
      this.wr++;
    }
  }
  // 最大n フレームを l, r に読み出し、読めたフレーム数を返す
  read(l, r, n) {
    const m = Math.min(n, this.wr - this.rd);
    for (let i = 0; i < m; i++) {
      const p = ((this.rd + i) % this.cap) << 1;
      l[i] = this.buf[p]; r[i] = this.buf[p + 1];
    }
    this.rd += m;
    return m;
  }
}

if (typeof AudioWorkletProcessor !== 'undefined') {
  const PRIME = 1024; // これだけ溜まるまで再生を始めない（開始直後・アンダーラン後のぶつ切り防止）
  class GbProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      this.ring = new GbRing(8192); // 48kHzで約170ms。これを超える分は古い方から捨てる
      this.primed = false;
      this.underruns = 0;
      this.calls = 0;
      this.port.onmessage = (e) => {
        if (e.data.samples) this.ring.write(e.data.samples);
        else if (e.data.clear) { this.ring.clear(); this.primed = false; }
      };
    }
    process(_inputs, outputs) {
      const out = outputs[0];
      const l = out[0], r = out[1] || out[0];
      const n = l.length;
      let got = 0;
      if (!this.primed && this.ring.size >= PRIME) this.primed = true;
      if (this.primed) {
        got = this.ring.read(l, r, n);
        if (got < n) { this.underruns++; this.primed = false; }
      }
      for (let i = got; i < n; i++) { l[i] = 0; r[i] = 0; }
      if ((++this.calls & 15) === 0) this.port.postMessage({ level: this.ring.size, underruns: this.underruns });
      return true;
    }
  }
  registerProcessor('gb-audio', GbProcessor);
}
