// 速度計測（node tests/bench.mjs）。ROMが無ければ skip。実機スマホでは数分の一になる前提で見る。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GameBoy } from '../js/core/gameboy.js';
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'roms');
const targets = [['blargg/cpu_instrs/cpu_instrs.gb', 'cpu_instrs(CPU負荷大)'], ['acid2/cgb-acid2.gbc', 'cgb-acid2(描画)']];
if (process.env.GOLD_ROM) targets.push([null, 'GOLD_ROM']);
for (const [rel, label] of targets) {
  const file = rel ? path.join(dir, rel) : process.env.GOLD_ROM;
  if (!fs.existsSync(file)) { console.log(`skip ${label}`); continue; }
  const gb = new GameBoy({ rom: new Uint8Array(fs.readFileSync(file)) });
  for (let i = 0; i < 60; i++) gb.runFrame(); // ウォームアップ(JIT)
  const N = 1500, t0 = performance.now();
  for (let i = 0; i < N; i++) gb.runFrame();
  const sec = (performance.now() - t0) / 1000;
  console.log(`${label}: ${(N / sec).toFixed(0)} fps相当（${(N / sec / 59.7).toFixed(1)}倍速）`);
}
