// 全テストを順に実行する（node tests/all.mjs）。ROMが無いテストはskipとして扱われる。
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
let failed = 0;
for (const f of ['test', 'core', 'link', 'savesync', 'sw', 'scan', 'emu', 'acid2']) {
  console.log(`\n=== ${f}.mjs ===`);
  const r = spawnSync(process.execPath, [path.join(dir, `${f}.mjs`)], { stdio: 'inherit' });
  if (r.status !== 0) { failed++; console.log(`>>> ${f}.mjs は失敗しました`); }
}
console.log(failed ? `\n${failed}個のテストが失敗` : '\nすべて合格');
process.exit(failed ? 1 : 0);
