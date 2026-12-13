# 公開前監査

**公開検討の対象は、コミット `405f5a7400f3e513f4b462a85c6c5a310c0aa8f4` の計算コア、合成試験、仕様説明の18ファイルです。** ファイル名とGit blob IDをすべて固定した。独立した一時ディレクトリにこの18ファイルだけを取り出し、Node.js 24で計算と費用の試験20件が通過した。この範囲なら市場API、利用者データ、npmパッケージの配布を要しない。公開先、利用条件、著作権者の同意は所有者判断待ち。監査時点のGitHubリポジトリは非公開。[ファイル一覧と固定したブランチ](publication-scope.json)

## 点検した範囲

| 対象 | 点検内容と扱い |
| --- | --- |
| Git | 最初の固定13ブランチ（PR頭部11件を包含）から90コミット、1,317個の異なるblobに到達した。追加のリモート照合では14ブランチ、PR頭部12件、GitHubが生成した一時マージ参照6件、計32参照の全先端も固定した。両スナップショットの和集合を重複除去し111コミット、1,379 blobを走査した。対象コミットの373ファイルを別集計した。タグ0件、GitHub Releasesとリリース添付0件。ローカルのreflog、削除済みリモート参照、ホスティング事業者のバックアップはアクセス対象外。 |
| 本文と識別子 | UTF-8テキスト1,359点、コミットのメッセージ・署名欄・author/committer欄、ファイル名を検査した。既知形式の鍵、認証値の代入、招待形式、ウォレット・署名・注文IDの候補を分類し、原文を保存しない。全111コミットのメタ情報にメール形式の文字列があり、本人の公開許諾を確認できない。全Git履歴とブランチは候補から外す。 |
| 画像・動画・ログ | 履歴のPNG全20点を画像として復号し、メタデータと英字OCRを検査した。固定コミットのPNGは取引・分析画面12点と拡張アイコン4点。旧版も含めた全画像を除外する。縮小表示、切れた口座表示、図柄の権利はOCRで確定できない。履歴にPNG以外のバイナリ、動画、ZIP、LFSポインターおよびログ拡張子のファイルを検出しなかった。 |
| 再生成できる配布物 | 固定コミットを隔離して通常ZIP、招待版ZIP、単一HTMLとチェックサムを生成した。2つのZIPは各144エントリーで、全140テキストと4画像を調査した。HTMLはインラインのスクリプトとCSSを含めて検査した。`check-release.mjs` で再ビルド、ZIPのファイル名・バイト内容、招待版差分を照合した。いずれも公開候補から外す。SHA-256は固定表に記録した。 |
| GitHub本文・添付 | 検知処理の修正後に、Issue本文63件、PR本文15件、会話コメント97件、PRレビュー0件、インラインコメント0件を検査した。Git履歴と共通のルールで43文字のbase64url招待・セッション値を検出し、単独の値、JSONの `code`、Bearer形式、日本語が左・右・両側に接する形式は合成値で確認した。42文字や44文字以上の連続したASCII base64url文字列は除外した。実際の本文175件では、これを含む全検査分類の候補が0件だった。本文・添付は全件公開候補から外す。外部添付の取得は行っていない。 |

当初の13ブランチにおける「名前付き認証値候補」は4 blob、固定コミットで1 blob。環境変数のテスト用代入3版と、ローカル負荷試験用のダミー値1版に対応する。追加参照の調査では同じ負荷試験用ダミー値の別版が1点増え、両時点の和集合は5 blobになった。候補18点と再ビルドした配布物には同じ認証値候補を検出していない。ウォレット形式の一致には、参照プール、mint、コントラクトの公開識別子や合成入力も含まれる。候補ファイルに該当した公開参照定数は `markets.js`、`spot-series.js`、`review-markets.js` の対応表と使途を確認した。実口座・注文履歴の裏付けや同意がない例を再配布しない。数値はマッチ回数ではなく、その分類に一致した重複のないファイル内容の件数である。[対象別の件数](publication-results.json)

## 権利と出典

| 資料 | 確認できた根拠 | 公開候補の扱い |
| --- | --- | --- |
| プロジェクト独自の実装と文章 | ルートにLICENSE、NOTICE、COPYINGがなく、GitHubのライセンス判定も空。選定したソースは計算、説明、ローカライズ、参照市場定数とその合成計算試験。 | 所有者が著作権を確認し、公開方法・条件を決定する対象を18点に固定した。第三者に利用条件を約束していない。 |
| 開発ツール | ロックファイルの外部139パッケージはすべて開発依存。直接依存はesbuild（MIT）、Miniflare（MIT）、Playwright（Apache-2.0）、Wrangler（MIT OR Apache-2.0）。推移依存にはLGPL-3.0-or-laterや複合条件もある。 | node_modules、Chromium等の実行ファイル、開発ツールの再配布は対象外。18ファイルの試験はNode標準機能で動く。 |
| Solana開発スキル | `skills-lock.json` に元リポジトリと固定コミットを記録。`SKILL.md` と上流のLICENSEはMIT。取り込まれたツリーに上流の著作権表示を含むLICENSEがない。 | `.agents/`、それを指す `.claude/` のシンボリックリンク、スキルのロックファイルを除外。[上流MITライセンス](https://github.com/solana-foundation/solana-dev-skill/blob/a21c280e4e4175a496169fd8c63660da1ccf724d/LICENSE) |
| GMTrade | 履歴アダプターが参照するSDK固定版のLICENSEはBusiness Source License 1.1で、将来の変更条項がある。識別子・プロトコルの参照とSDKのコードや資料の転載には異なる判断が必要。 | 参照元に依拠した箇所の独立実装または配布条件を所有者が確認するまで、GMTrade関連コードを候補から外す。オフラインHTMLにもビルド入力としてGMTradeアダプターが入る。[固定SDKのLICENSE](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/LICENSE) |
| 市場データ | 公開現物足はCoinGecko（GeckoTerminal）の参照プール。ローカル市場APIはCoinGecko、先物は各取引所。画面は `market.js` の取得元名とURLを `dashboard.js` に渡し、READMEにもCoinGeckoへの出典リンクがある。 | 明細、OHLCV、ニュース、API応答の保存コピー、実画面キャプチャーは除外。帰属とデータ再配布の許可は別に確認する。対象18点の市場定数は照会先を識別するための値。[CoinGecko](https://www.coingecko.com/)・[API条件](https://www.coingecko.com/en/api_terms)・[GeckoTerminal](https://www.geckoterminal.com/) |
| 約定・メディア | 選定したテストのケースはローカルに組み立てた数値を使う。実約定の本人同意・提供元の許諾、画面画像・アイコンの権利書を固定ツリーで確認できない。 | 実例、元ログ、実口座の識別子、画像、動画、画像を含む配布物、外部・Issue添付を除外。新たな資料は由来、許諾者、対象版、許可範囲を照合してから再監査する。 |

## Chromeで要求される権限

固定版の拡張の権限と用途を、公開候補から外したZIPに対しても記録する。選定した18ファイルの利用に拡張のインストールは不要。

| 宣言 | 実際の用途 |
| --- | --- |
| `activeTab` / `scripting` | アイコンを押したタブの文脈取得とパネル起動、対応取引画面の市場・口座・選択した注文欄の再照合に使用。 |
| `storage` | ロケール、ローカル設定・ガード、見積もり等の状態管理。データの種類によりChromeのlocal/session、IndexedDBを併用。 |
| 必須の取引画面5ホスト | `app.bulk.trade`、`app.pacifica.fi`、`www.phoenix.trade`、`jup.ag`、`gmtrade.xyz`。content scriptのmatchesには `trade.gmtrade.xyz`、`phoenix.trade`、`app.phoenix.trade` もある。対応画面で読み取り用パネルを表示する。 |
| 必須のデータ取得6ホスト | `mainnet-api1.bulk.trade`、`api.pacifica.fi`、`perp-api.phoenix.trade`、`perps-api.jup.ag`、`gmtrade-web-backend.gmtrade.xyz` と `api.geckoterminal.com`。足、公開市場や、ユーザーが選んだ公開アドレスに関する読取照会を行う。 |
| 任意のホスト | `http://127.0.0.1/*` は本人のローカル市場・解説サーバー用。`api.mainnet-beta.solana.com` と `gmx-solana-sqd.squids.live` はGMTradeの読み取り用。監査時の招待版は `perp-atlas-explanations.perp-atlas.workers.dev` を任意ホストに追加した。v0.25.1のベータ版ではファンダメンタル分析用にこのホストのみを必須に追加した。通常版は変更なし。 |

## 再現

1. 内部の監査チェックアウトで `publication-scope.json` の各SHAが手元にあることを確認する。現在のリモートブランチの先頭と異なっても、記録の再現には表のSHAを使用する。新しい公開候補を評価する場合は差分と追加履歴・配布物を新たに検査する。
2. Node 24、npm、Git、Python 3、Pillow、Tesseract英語データを用意する。たとえば下の手順で固定版のソースと配布物を一時ディレクトリに組み立てる。ビルドにAPIキーや招待は不要。
3. レビュー用のチェックアウトから集計を実行して記録と比較する。本文はGitHubへの読取権限を持つアカウントで再点検する。本文集計は再実行時点の件数になる。

```sh
audit_root=$(mktemp -d)
git archive 405f5a7400f3e513f4b462a85c6c5a310c0aa8f4 extension scripts server package.json package-lock.json | tar -x -C "$audit_root"
(cd "$audit_root" && npm ci && npm run package:release)
python3 scripts/audit-publication-snapshot.py "$audit_root/dist" > "$audit_root/counts.json"
diff -u docs/detail/publication-results.json "$audit_root/counts.json"
python3 -B test/test_publication_discussions.py
python3 scripts/audit-publication-discussions.py yukikm/trade-extension
```

候補だけの動作確認には、次のようにハッシュを検証して一時ディレクトリに取り出す。

```sh
python3 - <<'PY'
import json, pathlib, subprocess, tempfile
pin = json.loads(pathlib.Path("docs/detail/publication-scope.json").read_text())
with tempfile.TemporaryDirectory() as directory:
    for path, expected in pin["candidate_files"].items():
        oid = subprocess.check_output(["git", "rev-parse", pin["commit"] + ":" + path], text=True).strip()
        assert oid == expected
        out = pathlib.Path(directory, path)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(subprocess.check_output(["git", "cat-file", "blob", oid]))
    subprocess.run(["node", "--test", "test/analysis.test.js", "test/execution-estimate.test.js"],
                   cwd=directory, check=True)
PY
```

GitHubの可視性を変更すると、許可リスト外の過去履歴や本文も公開され得る。公開作業に進む場合は、新しい履歴を持つ配布先への18ファイルの転記など、露出範囲を特定した案を所有者が明示承認してから行う。今回の監査は配布・権限変更を行わずに終了した。

## 承認された提出先の入口とログアウト時の検証（#58）

公開先が決まったら、承認された GitHub のリポジトリ、既定ブランチ、タグ、対象ソースの40桁SHAを指定して、日英動画・通常版・体験版の案内を生成できる。`readme` は標準出力に原稿を書き出す。リンク先の公開や認証情報の設定は行わない。

```sh
node scripts/public-release-entry.mjs readme OWNER/REPO BRANCH vX.Y.Z COMMIT
node scripts/public-release-entry.mjs check OWNER/REPO BRANCH vX.Y.Z COMMIT /private/approved-release/dist
```

`check` には、#57の検証で保管した承認済みビルドのディレクトリを渡す。公開先とは独立した動画込みSHA-256一覧と、収録記録の `sourceCommit`・HTML・媒体の指紋が基準になる。内部用の `*-SHA256SUMS-with-media.txt` には通常版ZIP、招待版ZIP、体験版HTML、日英動画、代表画像4枚、収録記録の10点が必要。公開用は通常版ZIP、体験版HTML、日本語動画、英語動画の順にSHA-256を抽出し、配布ワークフローと同じ形式で `*-SHA256SUMS-public.txt` を照合する。公開添付はこの4点と一覧の計5点に限る。招待版や収録記録が添付されている場合も検査に失敗する。各添付ファイルを匿名で読み、ダウンロードしたバイトとGitHub側のダイジェストの両方を基準に照合する。新しいChromiumプロファイルで既定のリポジトリ画面を開き、描画されたREADME内でクリックできる配布リンクと、順番に読める3操作を確認する。動画を含む公開ファイルのSHA-256と確認日時を出力する。動画の内容と新規環境での3操作は #57 の同じ版で実演する。対象の版を更新した場合は、別の版として再度確認する。
