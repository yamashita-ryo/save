// 自前で生成したQRコード（js/qr.js）を、同梱の jsQR で読めることを確かめる。node tests/scan.mjs
import { createRequire } from 'node:module';
import { makeQr } from '../js/qr.js';

const jsQR = createRequire(import.meta.url)('../js/vendor/jsQR.js');

let fail = 0;
// 接続コードの長さは約300文字。前後の長さも確かめる
for (const len of [200, 300, 450]) {
  const text = `GBL1z${'AbCdEfGh0123-_'.repeat(40)}`.slice(0, len);
  const qr = makeQr(new TextEncoder().encode(text));
  const scale = 4, quiet = 4, side = (qr.size + quiet * 2) * scale;
  const px = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const mx = Math.floor(x / scale) - quiet, my = Math.floor(y / scale) - quiet;
      if (mx >= 0 && my >= 0 && mx < qr.size && my < qr.size && qr.get(mx, my)) px.fill(0, (y * side + x) * 4, (y * side + x) * 4 + 3);
    }
  }
  const got = jsQR(px, side, side)?.data;
  console.log(got === text ? 'ok  ' : 'FAIL', `${len}文字のQRを読める`);
  if (got !== text) fail++;
}
process.exit(fail ? 1 : 0);
