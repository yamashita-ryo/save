// エミュレーターコアのテスト（node tests/emu.mjs）。
// テストROMは tests/roms/ にあるものだけを使う（コミットしない。取得手順は README）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GameBoy } from '../js/core/gameboy.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'roms');
let pass = 0, fail = 0, skip = 0, xfail = 0;
// 既知の未対応（READMEに理由を記載）。DMGの波形RAMは、ch3の読み出し直後の2クロックの窓でしか読み書きできない
// 挙動を要求するが、このコアは1 M-cycle(4クロック)単位のため再現できない。対象機はCGBなので未対応のままにする。
const KNOWN = new Set(['blargg/dmg_sound/rom_singles/09-wave read while on.gb', 'blargg/dmg_sound/rom_singles/10-wave trigger while on.gb', 'blargg/dmg_sound/rom_singles/12-wave write while on.gb']);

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
  // 新しいBlarggテスト(sound等)は、シリアルに加えて SRAM $A000 にも結果を書く:
  //   $A000=状態(0x80=実行中, 0=合格, それ以外=失敗コード)、$A001-3=DE B0 61、$A004〜=テキスト
  const sramResult = () => {
    const r = gb.getSram();
    if (r.length < 8 || r[1] !== 0xde || r[2] !== 0xb0 || r[3] !== 0x61 || r[0] === 0x80) return null;
    let t = ''; for (let i = 4; i < r.length && r[i]; i++) t += String.fromCharCode(r[i]);
    return { code: r[0], text: t };
  };
  let f = 0, res = null;
  for (; f < maxFrames; f++) {
    gb.runFrame();
    res = sramResult();
    if (res || /Passed|Failed/.test(text)) break;
  }
  if (res) text += res.text + (res.code === 0 ? 'Passed' : 'Failed');
  const ok = /Passed/.test(text) && !/Failed/.test(text);
  if (!ok && KNOWN.has(rel)) { console.log(`xfail ${rel} [${model}]（既知の未対応）`); xfail++; return; }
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

// APU: CGB本体向けは cgb_sound、DMG向けは dmg_sound（それぞれのモデルで実行）
const sndDir = (d) => {
  const p = path.join(root, 'blargg', d, 'rom_singles');
  return fs.existsSync(p) ? fs.readdirSync(p).filter((f) => f.endsWith('.gb')).sort() : [];
};
for (const [d, model] of [['cgb_sound', 'cgb'], ['dmg_sound', 'dmg']]) {
  for (const f of sndDir(d)) {
    const rel = `blargg/${d}/rom_singles/${f}`;
    if (only && !rel.includes(only)) continue;
    runBlargg(rel, { model, maxFrames: 1500 });
  }
}

console.log(`\n${pass} passed, ${fail} failed, ${skip} skipped, ${xfail} 既知の未対応`);
process.exit(fail ? 1 : 0);
