// 通信ケーブル: 2台のGameBoyをつなぐ。DOM非依存（Nodeでも動く）。
// 方式は js/core/bus.js の linkRecv を参照（親が送り終えた時点で1バイトを交換する）。
//   connectLocal(a, b)   同じ実行環境の2台を直接つなぐ（返事は即座に届く）
//   runPair(a, b, n)     2台を走査線くらいの単位で交互に進める
// ネット越しの接続は js/netlink.js（同じ connectLink / linkRecv を使う）。

export { LINK_CLK, LINK_ACK } from './bus.js';

export function connectLocal(a, b) {
  a.connectLink({ send: (t, v) => b.linkRecv(t, v) }, { winner: true });
  b.connectLink({ send: (t, v) => a.linkRecv(t, v) }, { winner: false });
}

// 2台をおよそ n M-cycle ずつ進める（1回の区切りは1走査線=114 M-cycle）。
// 片方が返事待ちで止まっても、もう片方は進む。
export function runPair(a, b, n, slice = 114) {
  for (let done = 0; done < n; done += slice) {
    a.runCycles(slice);
    b.runCycles(slice);
  }
}
