// sw.js のキャッシュ対象が、アプリのファイルと過不足なく一致するか確認する（node tests/sw.mjs）。
// 新しいファイルを足したのに sw.js に書き忘れると、オフライン起動やPWAの更新が壊れるため。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
const listed = new Set([...sw.matchAll(/'\.\/([^']+)'/g)].map((m) => m[1]).filter((p) => p !== '' ));
const walk = (d) => fs.readdirSync(path.join(root, d), { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name).split(path.sep).join('/')]);
const actual = new Set(['index.html', 'manifest.webmanifest', ...walk('js'), ...walk('css'), ...walk('icons')]);
let bad = 0;
for (const f of actual) if (!listed.has(f)) { console.log(`FAIL sw.js に無い: ${f}`); bad++; }
for (const f of listed) if (!actual.has(f)) { console.log(`FAIL 実在しない: ${f}`); bad++; }
const m = sw.match(/const CACHE = '([^']+)'/);
console.log(`${bad ? 'FAIL' : 'ok  '} sw.js のキャッシュ対象 ${listed.size}件（${m?.[1]}）`);
process.exit(bad ? 1 : 0);
