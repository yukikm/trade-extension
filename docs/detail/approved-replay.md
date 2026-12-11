# 許諾済みの実約定から作る匿名リプレイ

実例の配布には、本人・市場データの権利者の許諾、加工後の再識別点検、別の人による検算が必要です。現在は配布可能な実約定を確認できていません。既存の単体HTMLは合成デモです。[公開前監査](publication-audit.md)

## 私的な作業用ファイル

次のコマンドをリポジトリのルートで実行します。本人と照合した原資料や許諾書、元ID・仮IDの対応をたどれるファイル、公開前の候補はリポジトリ・Issue・配布フォルダーの外に置いてください。既存ファイルには上書きしません。

```sh
npm run package:approved-replay -- prepare /private/source.json /private/candidate.json
npm run package:approved-replay -- package /private/source.json /private/approval.json /private/replay.html
```

`prepare` は候補JSONと、非公開の入力・加工後の候補それぞれのSHA-256を出します。公開許諾を確認する前には配布しません。`package` は確認済みの証跡と検算結果を照合して単体HTMLを生成します。配布は別の操作です。通常版・合成デモのビルドにこのファイルを含める処理はありません。

### 入力の範囲

`source.json` は、権利範囲内の同一口座・取引所・銘柄に絞った私的な抜粋です。現版はUSDで確定額を照合できた線形取引を扱います。元通貨の費用や決済時換算が未確認の建玉は対象から外してください。

| 項目 | 形式 |
| --- | --- |
| `kind`, `version`, `basis` | 実資料は `actual`、版は `v1` など、損益の基準は `linear-usd`。試験用の `synthetic-test` から配布物を作る操作は拒否されます。 |
| `venue`, `symbol`, `marketSource` | `bulk` / `pacifica` / `phoenix` / `jupiter` / `gmtrade`、`SOL` / `BTC` / `ETH`、`venue-candles` または `geckoterminal`。出典の組合せ・資産・引用範囲は市場データ許諾と照合します。 |
| `bars` | UTCの30分境界から連続する確定足。各行は整数Unixミリ秒 `time` と十進文字列 `open, high, low, close`。 |
| `positions` | 元の一意な `id`、`side`（`long` / `short`）、`fills`、USDの十進文字列 `fundingUsd, borrowUsd, netUsd`。受取の費用は負。 |
| `fills` | 各行に一意な元の `id`、`phase`（`entry` / `exit`）、`time`、十進文字列 `quantity, price, feeUsd`。各建玉で約定順がミリ秒単位で一意に確定し、新規から全決済までを照合できるものに限ります。 |

原本に任意の `checkInputs` を指定できます。`bar` は0始まりの比較足、`principalCents` は1〜100,000,000セントの異なる元本2件です。省略すると、類似する決済済み建玉がある最後の足と100 USD・200 USDを使います。どちらの場合も、選んだ足と元本を加工後の候補に含めて全担当者が確認します。検算の条件を変更するときは新しい候補の許諾を取得します。

余分な列、重複ID、数量の過不足、市場足の欠損、取引所の純損益と約定・費用の不一致では生成を中止します。保管する私的な原資料には元取引の来歴、費用の単位や換算、元の市場足の提供元・取得方法・利用条件を残してください。

### 匿名化と権利確認

公開候補の建玉IDは `P1`、約定IDは建玉ごとの `P1-F1` のように割り振ります。絶対日時を相対30分区間、公開期間を四半期、価格を先頭始値100の整数指数、入口・出口それぞれの累積数量を全入口量に対する5ポイント刻みの割合へ丸め、その差を各約定に示します。小さな約定で差が0%になる場合を含めて、各側の合計は100%です。損益・費用は入口元本に対する整数bpで公開し、丸め差も独立して表示します。

公開候補には銘柄、方向、取引所、足と約定の相対的な並びが残ります。本人・権利者とこの候補を確認し、公開台帳などとの突合で取引を推定できないか点検してください。特異な期間、金額・時間・約定回数の組合せなどが識別につながる場合は対象から除き、候補を作り直して新しい版で確認します。原本の権利・本人性は人が確認します。ハッシュは確認したファイルとの一致を検証します。

`approval.json` のトップレベルに `schema: 1`、`distribution: "public-offline-html"`、非公開の `preparedBy`、`sourceSha256`、`candidateSha256`、`approvals` を指定します。`approvals` の各記録には次表の `scope`、その権限を確認した `approvedBy`、同じ2つのSHA-256、`evidenceFile`（このJSONからの相対パスまたは非公開の絶対パス）、そのファイルの `evidenceSha256` を含めます。氏名・証跡・原本のハッシュはHTMLに含めません。

| 記録 | scope | 非公開で確認する内容 |
| --- | --- | --- |
| `participant` | `public-anonymized-executions` | 本人・該当原本・候補版、公開する加工項目、第三者へHTMLを配布する許可 |
| `market` | `public-transformed-market-data` | データ提供元、対象市場と期間、加工と再配布の許諾 |
| `privacy` | `residual-reidentification-reviewed` | 加工後の値と外部情報の組合せ、自由記述・アドレス・署名等の流出点検 |
| `independent` | `independent-recalculation` | 作成者以外が計算した結果JSON。個別の純損益と費用、類似取引と元本2通りを照合 |

検算JSONには `candidateSha256`、`positions`（各建玉の `id, gross, fees, funding, borrow, rounding, net` の整数bp）、`journey` を含めます。`journey.bar` は0始まりの選択足、`principalCents` は異なる元本2つの整数セント、`results` はそれぞれの `ids` と `meanCents` です。選択足以前に決済した建玉のうち、入口直前の30分足が選択足と同じ方向に動いたものを採用します。方向は公開価格指数の始値・終値で判定します。試算は加工後の純損益bpに比較元本を掛け、標本数で割り、最後にセントへ四捨五入します。

HTMLでは「市場足を選ぶ」→「この足に似た取引を見る」→「比較元本」→「再試算」で結果を確認できます。日英の切替、各約定の加工後明細、費用、第三者の検算結果を同じファイルに含めます。ローカル保存領域、ネットワーク、署名、注文への接続を持ちません。この操作を試すブラウザーテストは `node scripts/check-approved-replay.mjs` です。試験用合成資料での所要時間は、実例を初めて使う第三者の実測とは別に記録します。
