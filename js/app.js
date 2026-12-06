// セーブ管理UI。DOMはinnerHTMLを使わず、textContentで組み立てる（ROMのタイトル等は外部由来のため）。

import * as db from './db.js';
import { parseHeader, sha1Hex } from './rom.js';
import { parseSav, buildSav } from './sav.js';
import { advance, describeRtc, newRtc } from './rtc.js';
import { buildBackup, parseBackup } from './backup.js';
import { exportFile, safeFilename } from './share.js';
import { openPlay } from './play.js';

const MAX_ROM_BYTES = 8 * 1024 * 1024;
const SOURCE_LABEL = {
  import: '.savの取り込み',
  emulator: 'プレイ（エミュレーター）',
  restore: '履歴から復元',
  backup: 'バックアップから復元',
};

const state = {
  games: [],
  selectedId: null,
  savBytes: null, // 選択中ゲームの書き出し用.sav（共有シートのため事前に用意しておく）
  history: [],
  backupBytes: null,
  exportedAt: {}, // 'all' または gameId → ms
  persist: { supported: false, persisted: false },
};

// ---------- 小さなユーティリティ ----------

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el[k] = v;
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  const add = (c) => {
    if (c == null || c === false) return;
    if (Array.isArray(c)) c.forEach(add);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  };
  kids.forEach(add);
  return el;
}

const $ = (id) => document.getElementById(id);
const fmtDate = (ms) => new Date(ms).toLocaleString('ja-JP');
const nowSec = () => Math.floor(Date.now() / 1000);
const baseName = (n) => (n || 'save').replace(/\.[^.]+$/, '');

let toastTimer = null;
function toast(msg, kind = 'info') {
  const el = $('toast');
  el.textContent = msg;
  el.className = `toast ${kind} show`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), kind === 'error' ? 9000 : 5000);
}

const currentGame = () => state.games.find((g) => g.id === state.selectedId) ?? null;

// ROM未登録のゲームでも、保存済みの情報から最低限のヘッダを作る
function headerOf(g) {
  if (g.header) return g.header;
  return { hasBattery: true, ramSize: g.save?.ramSize ?? 0, hasTimer: !!g.save?.hasTimer };
}

// ---------- データ読み込み ----------

async function loadAll() {
  const [roms, saves] = await Promise.all([db.listRoms(), db.listSaves()]);
  const map = new Map();
  for (const r of roms) {
    map.set(r.id, { id: r.id, title: r.title, name: r.name, header: r.header, hasRom: true, save: null });
  }
  for (const s of saves) {
    const g = map.get(s.id) ?? { id: s.id, title: s.title, name: s.name, header: null, hasRom: false, save: null };
    g.save = s;
    map.set(s.id, g);
  }
  state.games = [...map.values()].sort((a, b) => (a.title || '').localeCompare(b.title || ''));
  if (state.selectedId && !map.has(state.selectedId)) state.selectedId = null;

  state.exportedAt = {};
  for (const k of ['all', ...state.games.map((g) => g.id)]) {
    const v = await db.getMeta(`export:${k}`);
    if (v) state.exportedAt[k] = v;
  }

  // 全体バックアップは共有シート用に事前生成しておく
  state.backupBytes = saves.length
    ? new TextEncoder().encode(JSON.stringify(buildBackup(saves)))
    : null;

  const g = currentGame();
  state.history = g ? await db.listHistory(g.id) : [];
  state.savBytes = g?.save ? buildSav(g.save.sram, g.save.rtc) : null;
  state.persist = await db.persistenceStatus();
}

async function refresh() {
  await loadAll();
  render();
}

// ---------- 操作 ----------

async function onAddRom(file) {
  if (!file) return;
  try {
    if (file.size > MAX_ROM_BYTES) throw new Error('ファイルが大きすぎます（ゲームボーイのROMは最大8MBです）');
    const data = new Uint8Array(await file.arrayBuffer());
    const header = parseHeader(data);
    const id = await sha1Hex(data);
    await db.putRom(
      { id, name: file.name, title: header.title || file.name, header, addedAt: Date.now() },
      data,
    );
    state.selectedId = id;
    await refresh();
    const warns = [];
    if (!header.headerChecksumOk) warns.push('ヘッダのチェックサムが合いません（ROMが壊れているか、ゲームボーイのROMではない可能性があります）');
    if (!header.hasBattery) warns.push('このゲームにはセーブ機能がありません');
    toast(warns.length ? `登録しました。注意: ${warns.join(' / ')}` : `「${header.title}」を登録しました`, warns.length ? 'warn' : 'ok');
    autoPersist();
  } catch (e) {
    toast(`ROMを登録できません: ${e.message}`, 'error');
  }
}

async function onImportSav(file) {
  const g = currentGame();
  if (!file || !g) return;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const parsed = parseSav(bytes, headerOf(g), nowSec());
    if (g.save && !confirm('このゲームの現在のセーブを、取り込む.savで置き換えます。\n現在のセーブは履歴に残るので、あとで戻せます。よろしいですか？')) {
      return;
    }
    await db.commitSave(
      {
        id: g.id, title: g.title, name: g.name,
        ramSize: parsed.sram.length, hasTimer: headerOf(g).hasTimer,
        sram: parsed.sram, rtc: parsed.rtc, rtcSynthesized: parsed.rtcSynthesized,
        updatedAt: Date.now(), source: 'import',
      },
      { reason: 'import' },
    );
    await refresh();
    toast(
      parsed.rtcSynthesized
        ? '取り込みました。この.savには時計データが無かったため、時計は新規に作成しています'
        : '取り込みました（時計データも復元しました）',
      parsed.rtcSynthesized ? 'warn' : 'ok',
    );
    autoPersist();
  } catch (e) {
    toast(`取り込めません: ${e.message}`, 'error');
  }
}

async function markExported(key) {
  const t = Date.now();
  await db.setMeta(`export:${key}`, t);
  state.exportedAt[key] = t;
}

// 共有シートの呼び出しはユーザー操作の直後に行う必要があるため、
// exportFileより前にawaitを挟まない（バイト列は事前に用意済み）。
async function onExportSav() {
  const g = currentGame();
  if (!g || !state.savBytes) return;
  const result = await exportFile(state.savBytes, `${safeFilename(baseName(g.name || g.title))}.sav`);
  if (result === 'cancelled') return;
  await markExported(g.id);
  render();
  toast(result === 'shared' ? '共有シートに渡しました。「ファイルに保存」などで保存先を選んでください' : '.savをダウンロードしました', 'ok');
}

async function onExportAll() {
  if (!state.backupBytes) return;
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const result = await exportFile(state.backupBytes, `gbc-save-backup-${stamp}.json`, 'application/json');
  if (result === 'cancelled') return;
  await markExported('all');
  render();
  toast(result === 'shared' ? '共有シートに渡しました。保存先を選んでください' : 'バックアップをダウンロードしました', 'ok');
}

async function onImportBackup(file) {
  if (!file) return;
  try {
    const recs = parseBackup(await file.text());
    const existing = new Set((await db.listSaves()).map((s) => s.id));
    const overwrites = recs.filter((r) => existing.has(r.id)).length;
    if (overwrites && !confirm(`${recs.length}件のうち${overwrites}件は、いまあるセーブを置き換えます。\n置き換え前のセーブは履歴に残ります。よろしいですか？`)) {
      return;
    }
    for (const r of recs) {
      await db.commitSave({ ...r, updatedAt: Date.now() }, { reason: 'backup-import' });
    }
    await refresh();
    toast(`${recs.length}件のセーブを復元しました。ROMが未登録のゲームは、ROMを追加するとそのまま使えます`, 'ok');
    autoPersist();
  } catch (e) {
    toast(`復元できません: ${e.message}`, 'error');
  }
}

async function onRestore(key) {
  if (!confirm('この履歴のセーブに戻します。いまのセーブは履歴に残ります。よろしいですか？')) return;
  try {
    await db.restoreHistory(key);
    await refresh();
    toast('履歴から復元しました', 'ok');
  } catch (e) {
    toast(`復元できません: ${e.message}`, 'error');
  }
}

async function onExportHistory(row) {
  const g = currentGame();
  const bytes = buildSav(row.sram, row.rtc);
  const result = await exportFile(bytes, `${safeFilename(baseName(g.name || g.title))}-${new Date(row.updatedAt).toISOString().slice(0, 10)}.sav`);
  if (result !== 'cancelled') toast('書き出しました', 'ok');
}

async function onDeleteRom() {
  const g = currentGame();
  if (!g?.hasRom) return;
  if (!confirm('ROMを削除します（セーブは残ります）。よろしいですか？')) return;
  await db.deleteRom(g.id);
  await refresh();
}

// 開発用: エミュレーターがセーブを書く動きを模擬する。SRAMとRTCを更新して保存する。
async function onFakePlay() {
  const g = currentGame();
  if (!g) return;
  const hd = headerOf(g);
  if (!hd.hasBattery || !hd.ramSize) return toast('このゲームにはセーブ領域がありません', 'error');
  const t = nowSec();
  const sram = g.save ? g.save.sram.slice() : new Uint8Array(hd.ramSize);
  sram[0] = (sram[0] + 1) & 0xff; // プレイ回数の代わり
  new DataView(sram.buffer).setUint32(4, t, true);
  const rtc = hd.hasTimer ? advance(g.save?.rtc ?? newRtc(t), t) : null;
  await db.commitSave(
    {
      id: g.id, title: g.title, name: g.name, ramSize: hd.ramSize, hasTimer: hd.hasTimer,
      sram, rtc, rtcSynthesized: false, updatedAt: Date.now(), source: 'emulator',
    },
    { keepHistory: false },
  );
  await refresh();
  toast('擬似プレイを保存しました', 'ok');
}

async function autoPersist() {
  if (state.persist.persisted) return;
  state.persist = await db.requestPersistence();
  render();
}

// ---------- 描画 ----------

function render() {
  renderBanner();
  renderList();
  renderDetail();
  renderFooter();
}

function renderBanner() {
  const el = $('banner');
  el.replaceChildren();
  const saves = state.games.filter((g) => g.save);
  if (!saves.length) {
    el.className = 'banner hidden';
    return;
  }
  const dirty = saves.filter((g) => {
    const last = Math.max(state.exportedAt[g.id] ?? 0, state.exportedAt.all ?? 0);
    return g.save.updatedAt > last;
  });
  if (!dirty.length) {
    el.className = 'banner ok';
    el.append('すべてのセーブは、最後の書き出し以降に変更されていません');
    return;
  }
  const never = !Object.keys(state.exportedAt).length;
  el.className = 'banner warn';
  el.append(
    never
      ? 'まだバックアップを書き出していません。ブラウザの保存領域は消えることがあります。'
      : `${dirty.length}件のセーブが、最後の書き出し以降に変更されています。`,
    ' ',
    h('button', { class: 'link', onclick: onExportAll }, '全部まとめて書き出す'),
  );
}

function renderList() {
  const ul = $('games');
  ul.replaceChildren();
  if (!state.games.length) {
    ul.append(h('li', { class: 'empty' }, 'ROMを追加すると、ここに表示されます'));
    return;
  }
  for (const g of state.games) {
    ul.append(
      h(
        'li',
        {},
        h(
          'button',
          {
            class: `game ${g.id === state.selectedId ? 'selected' : ''}`,
            onclick: async () => {
              state.selectedId = g.id;
              await refresh();
              $('detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
            },
          },
          h('span', { class: 'gtitle' }, g.title || '(無題)'),
          h(
            'span',
            { class: 'tags' },
            g.save ? h('span', { class: 'tag ok' }, 'セーブあり') : h('span', { class: 'tag' }, 'セーブなし'),
            headerOf(g).hasTimer && h('span', { class: 'tag' }, 'RTC'),
            !g.hasRom && h('span', { class: 'tag warn' }, 'ROM未登録'),
          ),
        ),
      ),
    );
  }
}

function row(k, v) {
  return h('tr', {}, h('th', {}, k), h('td', {}, v));
}

function renderDetail() {
  const el = $('detail');
  el.replaceChildren();
  const g = currentGame();
  if (!g) {
    el.className = 'card hidden';
    return;
  }
  el.className = 'card';
  const hd = headerOf(g);
  const s = g.save;

  el.append(h('h2', {}, g.title || '(無題)'), h('p', { class: 'sub' }, g.hasRom ? g.name : 'ROM未登録（セーブのみ保存されています）'));

  if (g.header) {
    el.append(
      h(
        'table',
        {},
        row('カートリッジ', `${hd.cartTypeName}（${hd.cgb}）`),
        row('セーブ容量', hd.ramSize ? `${hd.ramSize / 1024}KB` : 'なし'),
        row('時計（RTC）', hd.hasTimer ? 'あり' : 'なし'),
        row('ヘッダ検査', hd.headerChecksumOk ? 'OK' : 'NG（ROMが壊れている可能性）'),
      ),
    );
  }

  // --- セーブ ---
  el.append(h('h3', {}, 'セーブ'));
  if (!s) {
    el.append(h('p', {}, 'まだセーブがありません。.savを取り込むか、エミュレーターでプレイすると作られます。'));
  } else {
    const rows = [
      row('更新日時', fmtDate(s.updatedAt)),
      row('更新元', SOURCE_LABEL[s.source] ?? s.source),
      row('サイズ', `${s.sram.length}バイト`),
    ];
    if (s.rtc) {
      rows.push(row('時計（保存時点）', describeRtc(s.rtc)));
      rows.push(row('時計（いま）', describeRtc(advance(s.rtc))));
    }
    el.append(h('table', {}, rows));
    if (s.rtc) {
      el.append(h('p', { class: 'note' }, '時計は、実機の電池と同じく、アプリを閉じている間も進んだものとして扱います（読み込み時に経過時間を足します）。'));
    }
    if (s.rtcSynthesized) {
      el.append(h('p', { class: 'note warn' }, 'この.savには時計データが無かったため、時計は新規に作成しています。ゲーム内で時刻の再設定を求められることがあります。'));
    }
  }

  el.append(
    h(
      'div',
      { class: 'actions' },
      g.hasRom && h('button', { class: 'btn primary', onclick: () => openPlay({ id: g.id, title: g.title, name: g.name }) }, '▶ プレイ'),
      h('button', { class: 'btn', disabled: !state.savBytes, onclick: onExportSav }, '.savを書き出す'),
      h('label', { class: 'btn' }, '.savを取り込む', h('input', { type: 'file', hidden: true, onchange: (e) => { onImportSav(e.target.files[0]); e.target.value = ''; } })),
    ),
  );

  // --- 履歴 ---
  if (state.history.length) {
    el.append(h('h3', {}, `履歴（上書き前のセーブ・最新${state.history.length}件）`));
    const ul = h('ul', { class: 'history' });
    for (const row_ of state.history) {
      ul.append(
        h(
          'li',
          {},
          h('div', {}, h('b', {}, fmtDate(row_.savedAt)), ' に退避 ', h('span', { class: 'sub' }, `（元のセーブ: ${fmtDate(row_.updatedAt)}）`)),
          h(
            'div',
            { class: 'actions small' },
            h('button', { class: 'btn', onclick: () => onRestore(row_.key) }, 'これに戻す'),
            h('button', { class: 'btn', onclick: () => onExportHistory(row_) }, '書き出す'),
          ),
        ),
      );
    }
    el.append(ul);
  }

  // --- その他 ---
  el.append(
    h(
      'details',
      {},
      h('summary', {}, 'その他'),
      h(
        'div',
        { class: 'actions' },
        h('button', { class: 'btn', onclick: onFakePlay }, '擬似プレイ（開発用: セーブを書き換えて保存）'),
        g.hasRom && h('button', { class: 'btn danger', onclick: onDeleteRom }, 'ROMを削除（セーブは残る）'),
      ),
    ),
  );
}

function renderFooter() {
  const el = $('persist');
  el.replaceChildren();
  const { supported, persisted } = state.persist;
  if (!supported) {
    el.append('この環境では保存領域の永続化を要求できません。こまめに書き出してください。');
  } else if (persisted) {
    el.append('保存領域の永続化: 許可されています');
  } else {
    el.append(
      '保存領域の永続化: 未許可（ブラウザが容量不足などで消すことがあります） ',
      h('button', { class: 'link', onclick: async () => { state.persist = await db.requestPersistence(); render(); } }, '要求する'),
    );
  }
}

// ---------- 起動 ----------

function init() {
  $('rom-input').addEventListener('change', (e) => {
    onAddRom(e.target.files[0]);
    e.target.value = '';
  });
  $('backup-import').addEventListener('change', (e) => {
    onImportBackup(e.target.files[0]);
    e.target.value = '';
  });
  $('backup-export').addEventListener('click', () => {
    if (!state.backupBytes) return toast('書き出すセーブがありません', 'warn');
    onExportAll();
  });

  window.addEventListener('gbc-play-closed', () => refresh().catch(() => {}));

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('SW登録に失敗', e));
  }
  refresh().catch((e) => toast(`起動に失敗しました: ${e.message}`, 'error'));
}

init();
