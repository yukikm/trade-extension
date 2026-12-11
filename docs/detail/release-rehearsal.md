# v0.24.0 提出版の予行検証

2026年12月11日（日本時間）、アプリを `cca94b53b67ac199b988298e9c50d16477e1123f` に固定してクリーンチェックアウトから `npm ci` を実行した。検証スクリプトを含む収録コミットは `c54e4bb039082ffeb3462945bdafbcfc507c547c`。両者の拡張ソースツリーは `fa7ddbce189a6a237646be844536c860133b472f`。最終提出コミットの決定後に同じ検証を行う。

| 成果物 | 照合結果 |
| --- | --- |
| 通常版ZIP | 隔離ビルドと179ファイルの内容が一致。SHA-256 `98690b43ada5bab1d53aa20c9c6d28d50126b5e54e129c8a92fb17225c596948` |
| 招待版ZIP | 通常版との差はmanifest・接続先の2ファイル。SHA-256 `b49ef62cd1b2dcd60aed86383971b636c30dce2652cb28ae257a488c74002a6b` |
| 単一HTML | 隔離ビルドと一致。SHA-256 `fbe628b45fd943ebfb45197a747be43595439f9375c044fbce860bb2f90711d9` |
| 日本語・英語の動画 | 配布HTMLをChromiumで操作して収録。日本語73.00秒、英語66.88秒、各1600×900・無音H.264。合成相場、模擬約定、端末内の解説例を使用 |
| 代表画面 | 各言語で確定足と計画比較をPNG保存。HTML、動画、画像を収録の記録と突合。配布10ファイルのチェックサム検査成功。変更を加えた動画のコピーは検査で不一致を検出 |

**ブラウザ検証**　通常版と招待版をそれぞれ展開したバイトから別々の新規Chromiumコンテキストでダッシュボードを表示した。確定足を1本戻す、類似履歴を開く、比較元本を400 USDに変える、計画を保存して再表示する操作が通った。外部要求は0件。単一HTMLは `node scripts/check-portable-demo.mjs --memory` でオフラインコンテキストに元のバイトだけを渡し、5会場×3銘柄・日英切替・計画保存・追加リクエスト0件を確認した。

**導入試験の残り**　この環境ではChromiumの管理ポリシーが未パッケージ拡張の読み込みと `file://` のナビゲーションを禁じる。ファイルの直開きは `ERR_BLOCKED_BY_ADMINISTRATOR`、通常版の新規導入試験はサービスワーカー待ちで終了した。個人用Chromeへの初回インストール、拡張権限・別IDの確認、HTMLの直開きは、これらを許可した別環境で実行する。招待版への実接続や外部配布はこの予行の対象外。

**再現**　Node.js 24.22.3、npm 11.19.1、Chromium、FFmpegを使用。収録コミットから `npm ci`、`npm run package:release`、`npm run record:demo`、`npm run check:release -- --media` の順に実行し、`dist` で `sha256sum -c perp-atlas-0.24.0-SHA256SUMS-with-media.txt` を実行する。録画のフレーム時刻は収録ごとに変わるため、各回の記録に含まれるチェックサムを使う。

[日本語の収録画面](../images/replay-candle-ja.png)・[English recording still](../images/replay-candle-en.png)

### 動画の収録元を固定する

収録・検査するリリースの完全なコミットIDを、承認済みのチェックアウトで選ぶ。通常版・招待版ZIPのパッケージ入力、拡張一式、録画コード、依存のロックファイルを対象に、Gitオブジェクトの内容と実ファイルのバイト・実行属性を突合する。対象コミット、Gitツリー、入力のSHA-256を動画・画像の収録記録に含める。チェックアウトでピンを省略した場合は、そのチェックアウトのHEADを検査対象とする。以前の形式の収録記録は新形式で撮り直す。

承認済みコミットを別環境に渡す場合は、以下のように確認者がソースピンを作成・保管する。受領者はソースや配布物の外にあるこのファイルを指定する。

```sh
node scripts/release-source.mjs pin <承認済みの完全なコミットID> /private/approved-release-source.json
git archive --format=tar --output=/private/approved-source.tar <同じコミットID>
```

展開先で `PERP_ATLAS_RELEASE_SOURCE_PIN=/private/approved-release-source.json` を環境変数に設定して、`npm ci`、`npm run package:release`、`npm run record:demo`、`npm run check:release -- --media` を実行する。アーカイブには Git が書き込んだコミット・ツリーを含む。展開先は独立に受け取ったピンとアーカイブの識別子・ビルド入力を検査する。対象が異なる場合、ピン・アーカイブのメタデータがない場合、収録記録のコミットが空・ゼロ・別のコミットである場合は検査に失敗する。

### 提出候補の初回導入を再検証する

`npm ci` と `npx playwright install chromium` を実行した新規環境で、`npm run package:release`、`npm run check:release -- --browser` の順に実行する。通常版・招待版のZIPを別々に再ビルドしてバイト単位で照合し、その内容を新規プロファイルに導入する。拡張ID・版、公開前監査で定めた必須・任意権限と取引画面の範囲、初回導入で有効な権限を照合する。起動時からオフラインに設定し、HTTP(S)要求の計数はブラウザーコンテキスト取得直後の監視登録から操作終了までとする。合成相場で足の選択、類似履歴、サイズ比較と計画保存を日英画面で操作する。単一HTMLは別のブラウザーでファイルを直接開き、オフラインで同じ版を検証する。同じチェックアウトで `npm run record:demo` と `npm run check:release -- --media` を実行し、合成デモの日英動画2本（各3分以内）と代表画面4枚を録画元のコミット・単一HTMLに照合する。GitHub Actions の「Release browser acceptance」のログには対象コミット、Chromeの版、ZIP・HTML・動画・画像・収録記録のSHA-256が残る。
