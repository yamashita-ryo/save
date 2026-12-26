// 2台の端末をWebRTCのデータチャネルでつなぎ、通信ケーブルとして使う（同じWi-Fi向け）。
// サーバーは使わない: 接続に必要な情報（SDP）を「接続コード」にして、QRコードかコピー＆貼り付けで渡す。
//   ホスト: host() → 接続コードを見せる → 相手の返事コードを accept(code)
//   ゲスト: join(相手の接続コード) → 返事コードを見せる
// STUN/TURNサーバーは使わない（iceServers: []）。同じネットワーク内の候補（host候補）だけでつながる。
// 通信内容: 1バイトの交換ごとに2バイト（種類, 値）。js/core/link.js の LINK_CLK / LINK_ACK。

import { LINK_ACK } from './core/link.js';

const PREFIX = 'GBL1';         // 接続コードの先頭（形式の版）
const GATHER_MS = 4000;        // 候補の収集を待つ最大時間
const CONNECT_MS = 20000;      // 返事コードを入れてから、つながるまで待つ最大時間

// --- 接続コード（SDPから必要な行だけ取り出して圧縮する） ---

export function compactSdp(sdp) {
  const line = (k) => (sdp.match(new RegExp(`^a=${k}:(.*)$`, 'm')) || [])[1]?.trim();
  const fp = line('fingerprint');
  if (!fp) throw new Error('接続情報を作れませんでした（fingerprintがありません）');
  const [algo, hash] = fp.split(/\s+/);
  const c = [];
  for (const m of sdp.matchAll(/^a=candidate:(\S+) (\d+) (\S+) (\d+) (\S+) (\d+) typ (\S+)/gm)) {
    const [, , comp, proto, prio, addr, port, typ] = m;
    if (comp !== '1' || proto.toLowerCase() !== 'udp' || typ !== 'host') continue;
    c.push([addr, +port, +prio]);
  }
  return {
    u: line('ice-ufrag'), p: line('ice-pwd'),
    f: algo.toLowerCase() === 'sha-256' ? hash.replace(/:/g, '') : `${algo} ${hash}`,
    s: line('setup') || 'actpass', m: line('mid') ?? '0', c,
  };
}

export function expandSdp(o) {
  const fp = /\s/.test(o.f) ? o.f : `sha-256 ${o.f.match(/../g).join(':').toUpperCase()}`;
  const L = [
    'v=0',
    `o=- ${Date.now()} 2 IN IP4 127.0.0.1`,
    's=-',
    't=0 0',
    `a=group:BUNDLE ${o.m}`,
    'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    ...o.c.map(([addr, port, prio], i) => `a=candidate:${i + 1} 1 udp ${prio} ${addr} ${port} typ host generation 0`),
    'a=end-of-candidates',
    `a=ice-ufrag:${o.u}`,
    `a=ice-pwd:${o.p}`,
    `a=fingerprint:${fp}`,
    `a=setup:${o.s}`,
    `a=mid:${o.m}`,
    'a=sctp-port:5000',
    'a=max-message-size:262144',
  ];
  return L.join('\r\n') + '\r\n';
}

const b64url = (u8) => {
  let s = '';
  for (const b of u8) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const unb64url = (s) => {
  const t = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(t, (ch) => ch.charCodeAt(0));
};
async function pipe(u8, stream) {
  const out = new Response(new Blob([u8]).stream().pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer());
}

// type: 'offer' | 'answer'
export async function encodeSignal(type, sdp) {
  const json = JSON.stringify({ t: type === 'offer' ? 'o' : 'a', ...compactSdp(sdp) });
  const raw = new TextEncoder().encode(json);
  if (typeof CompressionStream === 'function') {
    return `${PREFIX}z${b64url(await pipe(raw, new CompressionStream('deflate-raw')))}`;
  }
  return `${PREFIX}j${b64url(raw)}`;
}

export async function decodeSignal(code) {
  const s = String(code).replace(/\s+/g, '');
  if (!s.startsWith(PREFIX)) throw new Error('接続コードではありません');
  let raw;
  try {
    raw = unb64url(s.slice(PREFIX.length + 1));
    if (s[PREFIX.length] === 'z') raw = await pipe(raw, new DecompressionStream('deflate-raw'));
  } catch { throw new Error('接続コードが壊れています（一部だけ貼り付けていませんか）'); }
  const o = JSON.parse(new TextDecoder().decode(raw));
  if (!o.c?.length) throw new Error('相手の端末の接続先が見つかりません。同じWi-Fiにつながっているか確かめてください');
  return { type: o.t === 'o' ? 'offer' : 'answer', sdp: expandSdp(o) };
}

function waitGathering(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); pc.removeEventListener('icegatheringstatechange', check); resolve(); };
    const check = () => { if (pc.iceGatheringState === 'complete') done(); };
    const timer = setTimeout(done, GATHER_MS);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

// --- 接続 ---
// state: idle → (host) offering → connecting → open / (join) answering → open。切れたら closed、失敗は failed
export class NetLink {
  constructor({ onState = () => {}, onPeer = () => {}, onAck = () => {} } = {}) {
    this.onState = onState; this.onPeer = onPeer; this.onAck = onAck;
    this.pc = null; this.dc = null; this.gb = null;
    this.isHost = false; this.state = 'idle'; this.peer = null; this.myInfo = {};
    this.timer = 0;
  }

  setState(s, detail = '') {
    this.state = s;
    this.onState(s, detail);
  }

  newPc() {
    this.close(true);
    const pc = new RTCPeerConnection({ iceServers: [] });
    this.pc = pc;
    pc.addEventListener('connectionstatechange', () => {
      if (pc !== this.pc) return;
      if (pc.connectionState === 'failed') this.fail('つながりませんでした。2台が同じWi-Fiにいるか確かめてください');
      else if (pc.connectionState === 'disconnected' || pc.connectionState === 'closed') { if (this.state === 'open') this.drop(); }
    });
    return pc;
  }

  // ホスト: 接続コードを作る
  async host(info = {}) {
    this.myInfo = info;
    const pc = this.newPc();
    this.isHost = true;
    this.setState('offering');
    this.wire(pc.createDataChannel('gblink', { ordered: true }));
    await pc.setLocalDescription(await pc.createOffer());
    await waitGathering(pc);
    return encodeSignal('offer', pc.localDescription.sdp);
  }

  // ゲスト: 相手の接続コードから、返事コードを作る
  async join(code, info = {}) {
    this.myInfo = info;
    const sig = await decodeSignal(code);
    if (sig.type !== 'offer') throw new Error('これは返事コードです。相手の画面の「接続コード」を読み取ってください');
    const pc = this.newPc();
    this.isHost = false;
    this.setState('answering');
    pc.addEventListener('datachannel', (e) => this.wire(e.channel));
    await pc.setRemoteDescription({ type: 'offer', sdp: sig.sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await waitGathering(pc);
    // ここでは制限時間を始めない。相手が返事コードを読み取る（貼り付ける）までの時間は人の操作次第なので、待ち続ける
    return encodeSignal('answer', pc.localDescription.sdp);
  }

  // ホスト: 相手の返事コードを受け取る
  async accept(code) {
    const sig = await decodeSignal(code);
    if (sig.type !== 'answer') throw new Error('これは接続コードです。相手が表示している「返事コード」を読み取ってください');
    if (!this.pc || !this.isHost) throw new Error('先に「部屋を作る」を押してください');
    this.setState('connecting');
    await this.pc.setRemoteDescription({ type: 'answer', sdp: sig.sdp });
    this.armTimeout();
  }

  armTimeout() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.state !== 'open') this.fail('時間内につながりませんでした。2台が同じWi-Fiにいるか確かめてください');
    }, CONNECT_MS);
  }

  wire(dc) {
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.addEventListener('open', () => {
      if (dc !== this.dc) return;
      clearTimeout(this.timer);
      dc.send(JSON.stringify({ t: 'hello', v: 1, ...this.myInfo }));
      this.setState('open');
      this.plug();
    });
    dc.addEventListener('close', () => { if (dc === this.dc && this.state === 'open') this.drop(); });
    dc.addEventListener('message', (e) => {
      if (typeof e.data === 'string') {
        try {
          const m = JSON.parse(e.data);
          if (m.t === 'hello') { this.peer = m; this.onPeer(m); }
        } catch { /* 無視 */ }
        return;
      }
      const u = new Uint8Array(e.data);
      if (u.length < 2 || !this.gb) return;
      this.gb.linkRecv(u[0], u[1]);
      if (u[0] === LINK_ACK) this.onAck();
    });
  }

  // エミュレーターをつなぐ（接続前に呼んでもよい。つながった時点で差し込む）
  attach(gb) {
    if (this.gb && this.gb !== gb) this.gb.disconnectLink();
    this.gb = gb;
    this.plug();
  }
  detach() { this.gb?.disconnectLink(); this.gb = null; }
  plug() {
    if (!this.gb || this.state !== 'open') return;
    const dc = this.dc;
    const buf = new Uint8Array(2);
    this.gb.connectLink({
      send: (t, v) => {
        if (dc.readyState !== 'open') return;
        buf[0] = t; buf[1] = v;
        dc.send(buf);
      },
    }, { yieldOnCollision: !this.isHost });
  }

  drop() {
    this.gb?.disconnectLink();
    this.setState('closed', '相手との接続が切れました');
  }
  fail(msg) {
    this.close(true);
    this.setState('failed', msg);
  }

  // silent: 状態の通知をしない（作り直すときなど）
  close(silent = false) {
    clearTimeout(this.timer);
    this.gb?.disconnectLink();
    const { pc, dc } = this;
    this.pc = null; this.dc = null; this.peer = null;
    try { dc?.close(); } catch { /* 無視 */ }
    try { pc?.close(); } catch { /* 無視 */ }
    if (!silent) this.setState('idle');
  }
}
