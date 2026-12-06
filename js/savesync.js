// エミュレーターのSRAM/RTCを IndexedDB（js/db.js の commitSave）へ保存する。DOM非依存（Nodeでテストできる）。
//
// 方針:
//  - 変更の検知: コアの sramDirty / rtcDirty を毎フレーム poll() で見る。
//  - デバウンス: 最後の変更から debounceMs（既定3秒）たったら保存。変更が続く場合も最初の変更から
//    maxWaitMs（既定15秒）以内には保存する。
//  - 即時保存: flushNow() を、画面が隠れたとき・pagehide・閉じるときに呼ぶ（iOSはバックグラウンドで強制終了されることがある）。
//  - 履歴: 1回のプレイで最初の保存だけ履歴に退避する（プレイ前のセーブを残すため）。以降は増やさない。
//  - 失敗: 保存が失敗したら onStatus({kind:'error'}) で知らせ、retryMs ごとに再試行する。成功すると kind:'ok'。
//  - RTC: 保存するのは実時間まで進めた値（gb.getRtc()）。閉じている間の経過は、次回の読み込み時に advance() で足される。
//    ラッチ（0→1の書き込み）だけでは保存しない（ゲームが頻繁にラッチするため）。時計レジスタへの書き込みは保存する。

export class SaveSync {
  constructor({ gb, game, store, now = Date.now, onStatus = () => {}, debounceMs = 3000, maxWaitMs = 15000, retryMs = 5000 }) {
    this.gb = gb;
    this.game = game; // { id, title, name }
    this.store = store; // { commitSave(rec, opts) }
    this.now = now;
    this.onStatus = onStatus;
    this.debounceMs = debounceMs; this.maxWaitMs = maxWaitMs; this.retryMs = retryMs;
    this.pending = false;
    this.firstAt = 0; this.lastAt = 0;
    this.failedAt = null;
    this.inflight = null;
    this.sessionSaved = false;
    this.failing = false;
    this.saveCount = 0;
    this.t = 0; // 最後に poll() に渡された時刻
  }

  // 毎フレーム呼ぶ。t: 単調増加するミリ秒（rAFの時刻でよい）
  poll(t) {
    this.t = t;
    const gb = this.gb;
    if (gb.sramDirty || gb.rtcDirty) {
      gb.clearDirty();
      if (!this.pending) this.firstAt = t;
      this.pending = true; this.lastAt = t;
    }
    if (!this.pending || this.inflight) return;
    if (this.failedAt !== null && t - this.failedAt < this.retryMs) return;
    if (t - this.lastAt >= this.debounceMs || t - this.firstAt >= this.maxWaitMs) this.flush();
  }

  // 未保存の変更があればすぐ保存する。完了（または失敗）で解決するPromiseを返す。
  async flushNow() {
    // 隠れる直前の変更も拾う
    if (this.gb.sramDirty || this.gb.rtcDirty) {
      this.gb.clearDirty();
      if (!this.pending) this.firstAt = this.t;
      this.pending = true; this.lastAt = this.t;
    }
    if (this.inflight) await this.inflight;
    if (this.pending) await this.flush();
    return !this.pending; // 保存できていればtrue
  }

  flush() {
    if (this.inflight) return this.inflight;
    const gb = this.gb;
    // スナップショットは同期的に取る（awaitの間にゲームが進んでも、ここで取った内容が保存される）
    const sram = gb.getSram().slice();
    const rtc = gb.getRtc();
    const rec = {
      id: this.game.id, title: this.game.title, name: this.game.name,
      ramSize: sram.length, hasTimer: rtc !== null,
      sram, rtc, rtcSynthesized: false,
      updatedAt: this.now(), source: 'emulator',
    };
    const keepHistory = !this.sessionSaved;
    this.pending = false; // この後に変更があれば再び立つ
    this.inflight = (async () => {
      try {
        await this.store.commitSave(rec, { reason: 'play', keepHistory });
        this.sessionSaved = true; this.failedAt = null; this.saveCount++;
        this.failing = false;
        this.onStatus({ kind: 'ok', at: rec.updatedAt });
      } catch (e) {
        this.pending = true; this.failedAt = this.t; // 再試行は次のpollから retryMs 後
        this.failing = true;
        this.onStatus({ kind: 'error', message: e?.message || String(e) });
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }
}
