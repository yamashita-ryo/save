# GBCセーブ管理（PWA試作）

ゲームボーイカラーのセーブ（SRAM）と時計（RTC）を、ブラウザの中で管理する試作です。
ポケットモンスター金・銀・クリスタル（MBC3+TIMER+RAM+BATTERY、SRAM 32KB）を想定しています。
エミュレーター本体はまだ含まれていません。保存・書き出し・取り込み・バックアップの部分だけです。

## できること

- ROMを追加（ヘッダを解析し、SHA-1でゲームを識別）。ROMは端末内のIndexedDBにだけ保存され、外部には送信されません
- `.sav`の取り込み（RTCなし／44バイト／48バイトのRTC付きに対応。サイズを検証）
- `.sav`の書き出し（RTCは48バイト形式で末尾に付与。共有シート対応、だめならダウンロード）
- 上書き前のセーブを履歴に自動退避（ゲームごとに最新10件）。履歴からの復元・書き出し
- 全ゲームのセーブ＋RTCを1ファイル（JSON）にまとめて書き出し／復元（ROMは含まない）
- 復元はROM未登録でも可能。あとからROMを追加すると同じゲームに紐づきます
- 「最後の書き出し以降に変更があるセーブ」をバナーで警告
- ストレージの永続化を要求（`navigator.storage.persist()`）
- オフライン起動（Service Worker）

## 時計（RTC）の扱い

- `.sav`末尾のRTCは、現在値5つ＋ラッチ値5つ（各uint32、リトルエンディアン）＋保存時刻（UNIX時間）です。
  読み込みは44バイト（32bit時刻）と48バイト（64bit時刻）の両方、書き出しは48バイトに統一します。
- 保存済みRTCは「保存した時刻」を保ったまま持ちます。読み込み側が経過時間を足します（`advance()`）。
  実機の電池式クロックと同じく、アプリを閉じている間も時間が進んだことになります。
- 停止ビット(DH bit6)が立っていれば進めません。日数は9bitで、511を超えると桁あふれフラグ(DH bit7)を立てます。
- RTCなしの`.sav`（吸い出し機で取ったものなど）を取り込むと、時計は新規作成します。
  その旨を画面に表示します（ゲーム内で時刻の再設定を求められることがあります）。

## 公開のしかた（スマホで使うにはHTTPSが必要）

ファイル一式を静的ホスティングに置くだけです。サーバー側の処理はありません。

- GitHub Pages: リポジトリにこのフォルダの中身を置き、Settings → Pages で公開
- Cloudflare Pages / Netlify などでも可

公開したURLをスマホのブラウザで開き、
iPhone: Safariの共有 → 「ホーム画面に追加」／Android: Chromeのメニュー → 「アプリをインストール」。
**必ずホーム画面から起動して使ってください**（Safariのタブとホーム画面アプリでは、保存領域が別になります）。

手元で試すだけなら:

```
python3 -m http.server 8000
# → http://localhost:8000/
```

（`localhost`以外のhttpでは、Service Workerなどが動きません）

## ファイル構成

```
index.html / css/style.css     画面
js/app.js                      UI（描画と操作）
js/db.js                       IndexedDBの保存層（エミュレーターからもここを呼ぶ）
js/rom.js                      ROMヘッダ解析、SHA-1
js/rtc.js                      RTCの状態、44/48バイトの読み書き、時間経過
js/sav.js                      .savの解析と生成
js/backup.js                   全体バックアップ（JSON）
js/share.js                    共有シート／ダウンロード
sw.js / manifest.webmanifest   PWA
tests/test.mjs                 単体テスト（node tests/test.mjs）
```

## エミュレーターとつなぐときの入口

```js
import * as db from './js/db.js';
import { advance, newRtc } from './js/rtc.js';

// 起動時: セーブとRTCを読む。RTCは経過時間を足してからエミュレーターに渡す
const save = await db.getSave(gameId);
const rtc = save?.rtc ? advance(save.rtc) : null;

// SRAMへの書き込みがあったら（まとめて・間引いて）:
await db.commitSave(
  { id: gameId, title, name, ramSize: 32768, hasTimer: true,
    sram, rtc, rtcSynthesized: false, updatedAt: Date.now(), source: 'emulator' },
  { keepHistory: false },   // 頻繁な保存では履歴を増やさない
);
```

## 検証したこと／していないこと

検証済み:
- 単体テスト19件（ヘッダ、RTCのバイト配置と時間計算、.savの往復一致、バックアップ）
- ヘッドレスChrome（モバイル幅）での通しテスト26件
  （ROM追加→擬似プレイ→書き出し→取り込み→履歴復元→バックアップ→DB消去→復元→オフライン起動）

未検証（実機・実データでの確認が必要）:
- **実際のmGBA・Delta等が出力した.savとの互換**: RTCの配置は、一般に知られている形式に合わせた実装ですが、
  実データでの突き合わせはしていません。手元の金銀クリスタルの.savで、取り込み→書き出し→別のエミュレーターで読み込み、を試してください
- iPhone・Androidの実機での、共有シート・永続化の許可・ホーム画面追加後の保存領域の挙動
- 金銀クリスタルのセーブ内容そのものの検証（チェックサム等）は行っていません。バイト列は一切加工せず、そのまま保管します

## エミュレーターコア（開発中）

`js/core/` にDOM非依存のコアを作っています（Nodeでヘッドレス実行できます）。進捗: M1（CPU・タイマー・割り込み）まで。

```
js/core/cpu.js       LR35902（全命令、割り込み、EI遅延、HALTバグ）
js/core/bus.js       メモリマップ、タイマー(DIV/TIMA)、シリアル、時間の進行
js/core/cart.js      ヘッダ解析、ROMのみ/MBC1（MBC3/5はM2）
js/core/ppu.js       スタブ（LYとVBlankのみ。M3で実装）
js/core/gameboy.js   公開インターフェース
tests/emu.mjs        コアのテスト（node tests/emu.mjs）
```

### テストROMの取得（コミットしません）

`tests/roms/` は `.gitignore` 済みです。Blarggのテストは次で取得します
（元の配布元は http://blargg.8bitalley.com/parodius/gb-tests/ 。下はそのミラーです。
リポジトリ内にライセンス文書は見当たりませんでした。コミットせず、手元のテストにだけ使います）。

```
git clone --depth 1 https://github.com/retrio/gb-test-roms.git tests/roms/blargg
node tests/emu.mjs
```

### 既知の未対応（M1時点）

- PPU描画・STAT、APU、MBC3/MBC5、OAM DMA、HDMA、倍速、RTC、画面・操作、セーブ連携
- 起動直後のDIV初期値は推測（0）
