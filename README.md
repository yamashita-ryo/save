# GBCセーブ管理（PWA試作）

ゲームボーイカラーのセーブ（SRAM）と時計（RTC）を、ブラウザの中で管理する試作です。
ポケットモンスター金・銀・クリスタル（MBC3+TIMER+RAM+BATTERY、SRAM 32KB）を想定しています。
ブラウザの中で動くエミュレーター（`js/core/`）も含み、「プレイ」画面でそのまま遊べます。セーブ（SRAM）と時計（RTC）は、このアプリの保存層（IndexedDB）に自動で保存されます。

## できること

- ROMを追加（ヘッダを解析し、SHA-1でゲームを識別）。ROMは端末内のIndexedDBにだけ保存され、外部には送信されません
- `.sav`の取り込み（RTCなし／44バイト／48バイトのRTC付きに対応。サイズを検証）
- `.sav`の書き出し（RTCは48バイト形式で末尾に付与。共有シート対応、だめならダウンロード）
- 上書き前のセーブを履歴に自動退避（ゲームごとに最新10件）。履歴からの復元・書き出し
- 全ゲームのセーブ＋RTCを1ファイル（JSON）にまとめて書き出し／復元（ROMは含まない）
- 復元はROM未登録でも可能。あとからROMを追加すると同じゲームに紐づきます
- 「最後の書き出し以降に変更があるセーブ」をバナーで警告
- **プレイ**: エミュレーターで遊べます（タッチ・キーボード・Bluetoothコントローラー、音、早送り）。セーブと時計は自動保存されます
- **通信**: 同じWi-Fiにいる2台のスマホで、通信ケーブルの代わりにつないで通信交換などができます（下記）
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
index.html / css/style.css     画面（セーブ管理とプレイ画面）
js/app.js                      セーブ管理UI
js/play.js                     プレイ画面（canvas描画、rAFで約59.7Hz、早送り、音、画面の切替）
js/input.js                    入力（タッチ=Pointer Events / キーボード / Gamepad）
js/audio.js                    音声出力（AudioContext + AudioWorklet。最初のタップで start()）
js/audio-worklet.js            AudioWorklet本体とリングバッファ（GbRing）
js/savesync.js                 SRAM/RTCの保存（デバウンス・即時保存・失敗時の再試行）
js/db.js                       IndexedDBの保存層（エミュレーターも必ずここ経由で保存する）
js/rom.js / sav.js / rtc.js    ROMヘッダとSHA-1 / .savの解析と生成 / RTCの状態と時間経過
js/backup.js / share.js        全体バックアップ（JSON） / 共有シート・ダウンロード
js/core/                       エミュレーターコア（DOM非依存。Nodeでヘッドレス実行できる）
  gameboy.js                   公開インターフェース
  cpu.js                       LR35902（全命令、割り込み、EI遅延、HALTバグ）
  bus.js                       メモリマップ、タイマー、シリアル、OAM DMA/HDMA、倍速、ジョイパッド
  cart.js                      ヘッダ解析、ROMのみ/MBC1/MBC3(+RTC)/MBC5
  ppu.js                       PPU（モード遷移、STAT/LYC、BG/ウィンドウ/スプライト、CGB属性）
  apu.js                       APU（4ch、フレームシーケンサ、ミキシング、リングバッファ）
sw.js / manifest.webmanifest   PWA（ファイルを足したら sw.js のASSETSとCACHEの版を更新する）
tests/                         テスト（下記）
```

コアの公開インターフェース（ビルド工程なし。後でWASMに差し替える場合もこの境界を保つ）:

```js
const gb = new GameBoy({ rom, sram, rtc, now: () => Date.now(), model: 'cgb' });
gb.runFrame();            // 次のVBlankまで進める（約70224クロック、倍速時は2倍のCPUクロック）
gb.framebuffer            // Uint8ClampedArray(160*144*4) RGBA。コアが持つバッファそのもの
gb.setButtons(mask)       // bit0 A, 1 B, 2 Select, 3 Start, 4 右, 5 左, 6 上, 7 下
gb.drainAudio(out)        // out(Float32Array, L/R交互)へ生成済みサンプルを書き、フレーム数を返す
gb.setAudioRate(rate)     // AudioContextのsampleRateに合わせる
gb.sramDirty / gb.rtcDirty / gb.clearDirty()
gb.getSram() / gb.getRtc()   // getRtc()は実時間まで進めた js/rtc.js 形式
```

起動時のレジスタ・I/O値は、ブートROMを使わず、CGBのブート完了後の値で初期化しています
（根拠はPan Docsの "Power-Up Sequence"。推測した値はコードのコメントに明記）。

## セーブ連携のしくみ

- 起動時に `db.getSave()` でSRAMとRTCを読み、RTCは `advance()` で閉じていた間の時間を足してからコアに渡します
- SRAMが書き換わると、最後の変更から3秒（変更が続いても最初の変更から15秒以内）で `db.commitSave()` します
- 画面が隠れた（`visibilitychange`）・`pagehide`・「戻る」では即時保存します
- 保存に失敗したら画面に警告を出し、5秒ごとに再試行します。失敗したまま「戻る」を押すと確認を出します
- 履歴は、1回のプレイで最初の保存だけ退避します（プレイ前のセーブを残すため）。以降は増やしません
- RTCは実時間（`Date.now()`）で進みます。時計レジスタへの書き込みは保存対象で、ラッチ（0→1の書き込み）だけでは保存しません
  （保存時刻から経過時間を復元できるため）
- 同じゲームを2つのタブで同時に遊ぶと、後から保存した方が勝ちます（排他制御なし）

## 通信（同じWi-Fiの2台）

ポケモン金銀などの通信交換を、2台のスマホ（それぞれでこのアプリを起動）で行うための機能です。
サーバーは使わず、WebRTCで2台が直接つながります（STUN/TURNも使わないので、同じネットワーク内でだけつながります）。

1. 2台とも同じWi-Fiにつなぎ、それぞれでゲームを起動して、プレイ画面の「通信」を押す
2. 片方（ホスト）が「部屋を作る」→ 接続コード（QRコード）が出る
3. もう片方（ゲスト）が「部屋に入る」→ そのコードを読み取る（カメラ、または「コードをコピー」「共有」で送って貼り付け）→ 返事コードが出る
4. ホストが返事コードを読み取る → 「つながりました」と出たら、ゲーム内でポケモンセンター2階のコーナーへ

- カメラでの読み取りは、ブラウザがBarcodeDetectorを持っていればそれを使い、無ければ（iPhoneのSafariなど）同梱の
  jsQRを使います。カメラを使えないときは、AirDropやメッセージでコードを送ってもらい、貼り付けてください
- 通信中は2台ともプレイ画面を開いたままにしてください。ホーム画面に戻る・画面を消すと切れます
- 相手のゲームのセーブは送受信しません。それぞれの端末のセーブが、ゲームの通信の結果として普通に書き換わります
  （交換前のセーブは、プレイを始めたときに履歴へ退避されています）

しくみ:
- コア（`js/core/bus.js`）: 親（内部クロック）が8bitを送り終えた時点で、相手と1バイトを交換します。ビット単位では同期しません。
  返事が届くまで親のCPUは止まり（`GameBoy.runFrame` がfalseを返す）、子は受信準備（SC=0x80）ができていればすぐ返事をします。
  準備前に来たクロックは約1フレーム待ち、間に合わなければ0xFFを返します（実機には無い猶予。遅延の吸収用）
- 両方が同時に親になったとき（衝突）: ホスト側は相手に0xFF（子がいない）を返します。ゲスト側は相手のクロックを
  「子の準備前に来たクロック」として保留し、自分の送信が0xFFで終わってゲームが子になった（SC=0x80）時点で交換します。
  ポケモン金銀は「親を試す→だめなら子になって待つ」を毎フレーム繰り返すため、遅延があると2台が同じ周期で衝突し続けて
  つながらないことが、実際のセーブでの検証で分かりました（この保留で1回の衝突で決着します）
- 返事が4秒来なければ0xFFを受け取ったことにして再開します。返事待ちの間の時間は取っておき、返事が届いた瞬間に進めます
- 接続コード（`js/netlink.js`）: SDPから ice-ufrag/pwd・fingerprint・setup・host候補だけを取り出してJSONにし、
  deflate-raw＋base64urlにしたもの（約300文字）。受け取った側で最小限のSDPに組み立て直します
- QRコード（`js/qr.js`）: 自前の生成（バイトモード、誤り訂正M）。読み取り（`js/scan.js`）はブラウザのBarcodeDetector、
  無い端末では同梱の [jsQR](https://github.com/cozmo/jsQR) 1.4.0（`js/vendor/`、Apache-2.0）
- 2台を同じ実行環境で直接つなぐ `connectLocal()`（`js/core/link.js`）もあり、テストで使っています

## 操作

- タッチ: 十字キー（指を滑らせて8方向）、A/B/START/SELECT（マルチタッチ）。縦横どちらの向きでも使えます
- キーボード: 矢印/WASD=十字、X/K=A、Z/J=B、Enter=START、Shift/Backspace=SELECT、Space=早送り、Esc=戻る
- Gamepad（standardマッピング）: 右面ボタン=A、下面=B、Select/Start、十字キー、左スティック
- 早送り: 3倍速。その間は音を止めます

## テスト

```
node tests/all.mjs        # 下の全部を順に実行
node tests/test.mjs       # 既存: ヘッダ・RTC・.sav・バックアップ（19件）
node tests/link.mjs       # 通信ケーブル（合成ROMの2台で交換・衝突・遅延・切断。GOLD_ROMで実ROMの2台接続も）
node tests/core.mjs       # コアの単体テスト（合成ROM。RTC・MBC・DMA・CGBバンク・倍速・PPU・APU・ジョイパッド）
node tests/savesync.mjs   # セーブ連携（SRAM書き込み→commitSave、再起動での読み込み、失敗と再試行）
node tests/sw.mjs         # sw.js のキャッシュ対象がファイルと一致するか
node tests/emu.mjs        # Blarggのテストの合否判定（要ROM）
node tests/acid2.mjs      # dmg-acid2 / cgb-acid2 を公式の参照画像と画素単位で比較（要ROM。出力は tests/out/）
node tests/bench.mjs      # 速度計測
node tests/shot.mjs       # GOLD_ROMを数百フレーム実行してスクリーンショットを tests/out/ に出す
```

Node 20以上が必要です（開発はv26）。ROMが無いテストはskipになります。

### テストROMの取得（コミットしません）

`tests/roms/` は `.gitignore` 済みです。

Blargg（cpu_instrs, instr_timing, cgb_sound, dmg_sound）。元の配布元は
http://blargg.8bitalley.com/parodius/gb-tests/ で、下はそのミラーです。
リポジトリ内にライセンス文書は見当たりませんでした。コミットせず、手元のテストにだけ使います。

```
git clone --depth 1 https://github.com/retrio/gb-test-roms.git tests/roms/blargg
```

dmg-acid2 / cgb-acid2（MIT、Matt Currie）は公式リリースから取得します:

```
mkdir tests/roms/acid2
curl -fsSL -o tests/roms/acid2/dmg-acid2.gb https://github.com/mattcurrie/dmg-acid2/releases/download/v1.0/dmg-acid2.gb
curl -fsSL -o tests/roms/acid2/cgb-acid2.gbc https://github.com/mattcurrie/cgb-acid2/releases/download/v1.1/cgb-acid2.gbc
curl -fsSL -o tests/roms/acid2/ref-dmg.png https://raw.githubusercontent.com/mattcurrie/dmg-acid2/master/img/reference-dmg.png
curl -fsSL -o tests/roms/acid2/ref-cgb.png https://raw.githubusercontent.com/mattcurrie/cgb-acid2/master/img/reference.png
```

自分のROMでの確認（ROMの中身は出力されません。画像は `tests/out/`）:

```
$env:GOLD_ROM='C:\path\to\rom.gbc'; node tests/shot.mjs 600
```

### 検証できていること（Nodeでの自動テスト、2026年12月時点）

- Blargg cpu_instrs（個別11本＋統合）、instr_timing: CGB/DMGの両モードで合格
- Blargg cgb_sound 12本合格。dmg_sound 9本合格＋3本は既知の未対応（下記）
- dmg-acid2 / cgb-acid2: 公式参照画像と画素単位で一致
- コアの単体テスト、セーブ連携のテスト、既存テストすべて合格
- ブラウザ（モバイル幅エミュレーション）で、プレイ画面の縦横レイアウト、タッチ/キーボード入力、早送り、
  実際のIndexedDBへの保存・再起動での読み込み・`pagehide`での即時保存・.sav書き出しの往復を確認

- 通信: 合成ROMの2台で、親子・両方が親・遅延（最大300走査線）・相手が準備しない・切断のそれぞれで交換が成立する（`tests/link.mjs`）。
  ポケモン金を2台つないで600フレーム動かしても止まらない。ブラウザ（Chrome、同じPCの2タブ）で、プレイ画面の「通信」パネルから
  接続コード→返事コードの手順でつながり、動いているゲームどうしでバイトが交換できること、相手を閉じると切断が表示されることを確認した
- 通信（実際のセーブ）: ポケモン金のセーブを2台に読み込み、入力を自動再生してポケモンセンター2階のトレードセンターで交換した。
  遅延なしでは、交換後に両方の手持ちが入れ替わり（ホーホー⇔ニョロモ）、部屋を出た後のセーブを読み直しても残っていることを確認した。
  片道約10ms（同じWi-Fiの目安）の遅延を入れても、接続→着席→交換→「こうかんしゅうりょう」まで進んだ。
  片道約33msでは接続・着席までは進んだが、入力の自動再生がずれて交換までは確認できていない
- QRコード: 型番1〜40・全マスクで生成したものを、別実装のデコーダー（jsQR）で読み取り、元のデータに戻ることを確認した（リポジトリには含めない）

## 既知の未対応・推測

- ポケモン金（日本版）: ヘッドレスで、GAME FREAKのロゴ→オープニング→タイトル画面まで正しく描画され、STARTとAの入力で
  「はじめから」の会話に進むこと、BGMが生成されること（無音ではない）を確認した。その先（冒険の進行、セーブ、時計イベント）は未確認
- 速度（ポケモン金、開発機のNode）: 約23倍速。スマホ実機は未計測
- 通信: ポケモンの通信交換は、PC上の2台（遅延なし・片道10ms）で確認済み（上記）。実際のスマホ2台での交換は未確認。
  2台のスマホ間（Safari⇔Chrome、iPhoneのホーム画面アプリ）での接続も未確認。mDNS（.local）の候補が相手から解決できない
  Wi-Fi（端末どうしの通信を禁止した公衆Wi-Fiなど）ではつながらない。SC準備前のクロックの扱い（約1フレーム待つ）は実機と異なる近似
- 実機（iPhone/Android）では未確認: タッチ感、音、Gamepad、バックグラウンド復帰、強制終了時の保存、速度
- 実際のmGBA・Delta等が出力した.savとの互換は、実データでの突き合わせをしていません
- APU: エンベロープのゾンビモード、波形チャンネルのトリガー直後の細かい遅延は未再現。
  DMGの波形RAMアクセス（読み出し直後の2クロックだけ読める）は、1 M-cycle単位のため再現できず、dmg_soundの09/10/12は既知の未対応
- 音: AudioWorklet未対応のブラウザでは無音。iOSのサイレントスイッチは `navigator.audioSession.type='playback'`（iOS 16.4以降）で回避する想定。
  ミキシングは線形和・区間平均なので、高音域に軽いエイリアシングが残る可能性がある（耳での確認は未実施）
- PPUの近似: モード3の長さ（172+SCX&7+ウィンドウ6+スプライト毎6）、LCD点灯直後のライン、ライン内でのレジスタ変更は未反映（ライン単位で描画）、
  STAT書き込み時の偽割り込み・ライン144のOAM STAT・OAMバグは未再現、LY=153の「0に見える」タイミングは近似
- DMG互換モード（CGB上のCGBフラグ無しROM）はブートROMの自動配色を使わず、灰色4階調。CGBの色は単純な5bit→8bit拡張（色補正なし）
- 起動直後のDIV初期値とCGBのLY/STAT位相は推測
- OAM DMA中のバス競合は近似（HRAM/IO以外は読み0xFF・書き無視）
- HDMAはモード3終了ごとに1ブロック。倍速切替の停止期間(2050 M-cycle)とDIVのリセットは実機照合なし
- メモリアクセスのタイミング（M-cycleの中でどの時点で読み書きするか）は、Mooneye等の精度テストでは未確認
- MBC3: 0x08-0x0C以外のレジスタ選択時は0xFF（推測）。MBC2/MBC1マルチカート/HuC等は未対応
- 速度（開発機のNode、`node tests/bench.mjs`）: 計測のたびに2倍以上ぶれる環境。目安は cpu_instrs 約9倍速、cgb-acid2 約12倍速。
  スマホ実機は未計測（遅い場合は、命令ディスパッチの比較、またはコアのRust→WASM化を検討。インターフェースは上の境界のまま）
- 命令ディスパッチは `switch`（0x40〜0xBFはビットでデコード）。関数テーブルとの比較は行っていない

## 実機チェックリスト（iPhone / Android）

事前: GitHub Pagesなどにファイル一式を公開 → スマホのブラウザで開く → ホーム画面に追加 → **ホーム画面のアイコンから起動**。
ROMを追加（ファイルアプリ等から）。初回は、念のため「全部まとめて書き出す」でバックアップを取っておく。

- [ ] 起動: 「▶ プレイ」でタイトル画面が出る。画面が整数倍で、にじまず表示される（縦・横の両方）
- [ ] 速度: 右上のfps表示が約60で安定する（早送りで約180）。音が途切れない。遅いときはfpsと機種を控える
- [ ] 音（iPhone）: 最初のタップ後に鳴る。「音 OFF」と出たらタップで鳴る。サイレントスイッチがオンでも鳴るか（iOS 16.4以降）。別アプリに切り替えて戻っても鳴る
- [ ] 音（Android）: 同様に鳴る。BGMの音程・ノイズ（ポケモンの鳴き声）に違和感がないか
- [ ] タッチ: 十字キーを指を滑らせて方向を変えられる。AとBの同時押し、十字キー+Aの同時押しができる。誤タッチで画面が拡大・スクロールしない。長押しでメニューが出ない
- [ ] Bluetoothコントローラー（持っていれば）: ペアリング後、ボタンが効く（A/Bの左右が逆なら教えてください）
- [ ] セーブ: ゲーム内でレポートを書く → 数秒待つ（画面上部に「保存 hh:mm:ss」が出る）→ 「戻る」→ もう一度「プレイ」でコンティニューできる
- [ ] セーブ（強制終了）: レポートを書いて「保存」表示を待たずに、ホーム画面に戻る/アプリを切り替える → アプリを完全に終了 → 再起動して、直前のセーブが残っている
- [ ] 時計: 金銀の時刻を設定 → 「戻る」で閉じて数分〜数時間後に再開 → ゲーム内の時刻が進んでいる。時刻帯で変わるもの（昼夜の背景・イベント）が合っている
- [ ] バックグラウンド: プレイ中にホームへ戻る/別アプリへ → 戻ると続きから再開できる。音が復帰する。長時間放置後に戻っても画面・操作が生きている
- [ ] 書き出し: 詳細の「.savを書き出す」で共有シート/ダウンロードが動く。履歴に「プレイ前のセーブ」が残っている
- [ ] オフライン: 機内モードにして、ホーム画面から起動 → プレイできる
- [ ] 画面を消灯させない（Wake Lock）。しばらく放置しても画面が暗くならない
- [ ] 通信: 2台を同じWi-Fiにつなぎ、「通信」→「部屋を作る」/「部屋に入る」でつながる（iPhone同士、iPhone⇔Android）。ポケモンセンター2階で交換できる。交換後に両方のセーブが保存される
