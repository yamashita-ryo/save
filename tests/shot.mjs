// GOLD_ROM（自分のROMのパス）を数百フレーム実行し、画面を tests/out/（.gitignore済み）にPNGで保存する。
// ROMの中身は出力しない。  使い方: $env:GOLD_ROM='C:\path\to\rom.gbc'; node tests/shot.mjs [フレーム数]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GameBoy } from '../js/core/gameboy.js';
import { encodePng } from './png.mjs';

const file = process.env.GOLD_ROM;
if (!file || !fs.existsSync(file)) { console.error('環境変数 GOLD_ROM にROMのパスを指定してください'); process.exit(2); }
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), 'out');
fs.mkdirSync(out, { recursive: true });
const frames = Number(process.argv[2] || 600);
const gb = new GameBoy({ rom: new Uint8Array(fs.readFileSync(file)) });
for (let i = 1; i <= frames; i++) {
  gb.runFrame();
  if (i % 100 === 0 || i === frames) fs.writeFileSync(path.join(out, `gold-${String(i).padStart(5, '0')}.png`), encodePng(gb.framebuffer, 160, 144, 3));
}
console.log(`${frames}フレーム実行。画像: tests/out/gold-*.png`);
