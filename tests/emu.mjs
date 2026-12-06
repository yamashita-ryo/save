// エミュレーターコアのテスト（node tests/emu.mjs）。
// テストROMは tests/roms/ にあるものだけを使う（コミットしない。取得手順は README）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GameBoy } from '../js/core/gameboy.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'roms');
let pass = 0, fail = 0, skip = 0;

function report(ok, name, extra = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`);
  ok ? pass++ : fail++;
}

// Blarggのテスト: シリアル出力に "Passed" / "Failed" が出るまで実行する。
function runBlargg(rel, { maxFrames = 6000, model = 'cgb' } = {}) {
  const file = path.join(root, rel);
  if (!fs.existsSync(file)) { console.log(`skip ${rel}（ROMなし）`); skip++; return; }
  const gb = new GameBoy({ rom: new Uint8Array(fs.readFileSync(file)), model });
  let text = '';
  gb.bus.onSerial = (b) => { text += String.fromCharCode(b); };
  let f = 0;
  for (; f < maxFrames; f++) {
    gb.runFrame();
    if (/Passed|Failed/.test(text)) break;
  }
  const ok = /Passed/.test(text) && !/Failed/.test(text);
  report(ok, `${rel} [${model}]`, ok ? `${f}フレーム` : text.replace(/\s+/g, ' ').slice(-200));
}

const only = process.argv[2];
const suites = [
  ['blargg/cpu_instrs/individual/01-special.gb'],
  ['blargg/cpu_instrs/individual/02-interrupts.gb'],
  ['blargg/cpu_instrs/individual/03-op sp,hl.gb'],
  ['blargg/cpu_instrs/individual/04-op r,imm.gb'],
  ['blargg/cpu_instrs/individual/05-op rp.gb'],
  ['blargg/cpu_instrs/individual/06-ld r,r.gb'],
  ['blargg/cpu_instrs/individual/07-jr,jp,call,ret,rst.gb'],
  ['blargg/cpu_instrs/individual/08-misc instrs.gb'],
  ['blargg/cpu_instrs/individual/09-op r,r.gb'],
  ['blargg/cpu_instrs/individual/10-bit ops.gb'],
  ['blargg/cpu_instrs/individual/11-op a,(hl).gb'],
  ['blargg/cpu_instrs/cpu_instrs.gb', { maxFrames: 9000 }],
  ['blargg/instr_timing/instr_timing.gb'],
];
for (const [rel, opt] of suites) {
  if (only && !rel.includes(only)) continue;
  runBlargg(rel, opt);
  runBlargg(rel, { ...opt, model: 'dmg' });
}

console.log(`\n${pass} passed, ${fail} failed, ${skip} skipped`);
process.exit(fail ? 1 : 0);
