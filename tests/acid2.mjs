// dmg-acid2 / cgb-acid2 の結果を公式の参照画像と比較する（node tests/acid2.mjs）。
// 出力画像は tests/out/（.gitignore済み）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GameBoy } from '../js/core/gameboy.js';
import { encodePng, decodePng } from './png.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const roms = path.join(dir, 'roms', 'acid2'), out = path.join(dir, 'out');
fs.mkdirSync(out, { recursive: true });
let fail = 0;

for (const [name, rom, ref, model, gray] of [
  ['dmg-acid2', 'dmg-acid2.gb', 'ref-dmg.png', 'dmg', true],
  ['cgb-acid2', 'cgb-acid2.gbc', 'ref-cgb.png', 'cgb', false],
]) {
  if (!fs.existsSync(path.join(roms, rom))) { console.log(`skip ${name}（ROMなし）`); continue; }
  const gb = new GameBoy({ rom: new Uint8Array(fs.readFileSync(path.join(roms, rom))), model });
  for (let i = 0; i < 120; i++) gb.runFrame();
  fs.writeFileSync(path.join(out, `${name}.png`), encodePng(gb.framebuffer, 160, 144, 3));
  const r = decodePng(fs.readFileSync(path.join(roms, ref)));
  // 参照画像が160x144以外の場合や色が違う場合に備え、DMGは輝度の順位で比較する
  const fb = gb.framebuffer;
  let diff = 0;
  const lum = (d, i) => d[i] * 3 + d[i + 1] * 6 + d[i + 2];
  const refLums = [...new Set(Array.from({ length: r.w * r.h }, (_, i) => lum(r.data, i * 4)))].sort((a, b) => b - a);
  const myLums = [...new Set(Array.from({ length: 160 * 144 }, (_, i) => lum(fb, i * 4)))].sort((a, b) => b - a);
  for (let i = 0; i < 160 * 144; i++) {
    const same = gray
      ? refLums.indexOf(lum(r.data, i * 4)) === myLums.indexOf(lum(fb, i * 4))
      : fb[i * 4] === r.data[i * 4] && fb[i * 4 + 1] === r.data[i * 4 + 1] && fb[i * 4 + 2] === r.data[i * 4 + 2];
    if (!same) diff++;
  }
  const ok = r.w === 160 && r.h === 144 && diff === 0;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} — 参照${r.w}x${r.h}、相違画素 ${diff}、出力 tests/out/${name}.png`);
  if (!ok) fail++;
}
process.exit(fail ? 1 : 0);
