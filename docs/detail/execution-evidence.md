# 過去の板とマーク価格の読込形式

BULK・Pacifica・PhoenixのSOL・BTC・ETHについて、1取引所・1銘柄の過去データをUTF-8のJSONファイルにまとめます。以下は形式を示す架空の1区間です。

```json
{
  "version": 1,
  "venue": "bulk",
  "symbol": "SOL",
  "source": "Example archive",
  "rows": [{
    "time": 1796083200000,
    "observedAt": 1796083199000,
    "bids": [["99.98", "7"], ["99.95", "12"]],
    "asks": [["100.02", "6"], ["100.05", "10"]],
    "markLow": 99.8,
    "markHigh": 100.3
  }]
}
```

- `venue` は `bulk`、`pacifica`、`phoenix` のいずれか、`symbol` は `SOL`、`BTC`、`ETH` のいずれかです。画面の選択と一致させます。`source` には取得元を100文字以内で記入します。拡張はファイルの出所や内容の真正性を確認できません。
- 時刻はUTCのUnixミリ秒です。`time` はすでに終了した5分足の開始時刻です。`observedAt` は板を観測した時刻で、開始5秒前から開始時刻までを含みます。1区間につき1件だけ記載します。
- `bids`（買い）と `asks`（売り）の各段は `[USD単価, 原資産数量]` です。各段単独の数量を正の10進数で記載します。小数部は30桁までとし、精度を保つため文字列を推奨します。同じ側で価格が重複する板や、最良買値が最良売値以上の板は読み込めません。
- `markLow` と `markHigh` は開始時刻から5分後の直前までに観測したマーク価格の安値と高値です。判定に使う数値へ正確に変換できる正の価格を指定してください。板の価格とマーク価格は別々に処理します。
- 8 MiB、10,000区間、売買合計250,000段までです。指定外の項目を含むファイルや不正な行はファイル全体を拒否します。口座情報、注文ID、APIキーは含めないでください。

試算には入口の板と保有中の各5分間のマーク価格が必要です。逆行幅に達する前に通常決済する場合は、出口の板も必要です。欠けた区間は前後の板で補いません。リプレイの板は合成した始値と時刻から作り、マーク価格には合成足の安値・高値を使います。実市場の板や約定を示すものではありません。

## 注文期限と成立数量の資料（version 2）

ダッシュボードの板の再試算欄に、対象市場・方向・元本に一致する匿名の注文資料を読み込めます。元の5分足形式は version 1 のままです。BULK は USD、Pacifica・Phoenix は USDC 建てです。Jupiter と GMTrade のオラクル足から注文の成立量を推定する機能はありません。

以下は架空の SOL 指値注文です。想定元本は200 USD、数量は2 SOL、期限内に1 SOLが成立しています。売り板の100 USDを1 SOL消費し、決済110 USDと費用の受払−0.2 USDを適用した純損益は+9.8 USDです。

```json
{
  "version": 2, "venue": "bulk", "symbol": "SOL", "quote": "USD",
  "source": "Example anonymized replay", "side": "long",
  "windows": [{
    "entryTime": 1796083200000, "exitTime": 1796083500000,
    "orders": [{
      "notionalUsd": "200", "sizingPriceUsd": "100", "type": "limit",
      "tick": "0.01", "lot": "0.1", "limit": "100", "trigger": null,
      "deadline": 1796083200200, "knownAt": 1796083500020,
      "entries": [{
        "at": 1796083200010, "sequence": 1, "triggerReference": null,
        "quoteUsd": "1", "levels": [["100","1"],["101","3"]]
      }],
      "terminal": {"at":1796083200200,"filledQuantity":"1"},
      "exits": [{
        "at": 1796083500010, "sequence": 2, "triggerReference": null,
        "quoteUsd": "1", "levels": [["110","1"]]
      }],
      "feeCashUsd": "-0.2"
    }]
  }]
}
```

- 各局面を確定済み試算の入口・出口時刻に合わせ、元本別に最大2注文を記録します。元本を変更した場合は一致する資料を要します。時刻はUTCのUnixミリ秒、金額・数量・価格は十進文字列です。`sizingPriceUsd` は両サイズに共通する発注時点の換算単価（USD）です。サイズごとの価格影響は実際の執行機会に反映します。発注数量は元本をその単価で割り、`lot` の倍数に切り下げます。
- `entries` は発注時から `deadline` の直前までの、注文に帰属する増分の執行機会です。各 `levels` には先行注文分を除いた、その時刻に新しく消費できる価格・数量だけを指定します。繰り返し取得した静止板や足の高安からこれらの増分を作らないでください。同時刻は取引所の順序に合わせます。価格は `tick`、数量は `lot` の倍数です。
- `market` は最良価格順に消費し、`limit` は指値内の段だけを使います。`stopMarket` の `trigger` は、たとえば `{"basis":"mark","direction":"above","price":"100"}` です。イベントの `triggerReference` に同じ種別の価格（`{"basis":"mark","price":"100"}` など）があって初めて比較します。`above` は以上、`below` は以下。参照種別は `trade`、`mark`、`oracle`。発動前の流動性は消費しません。
- `terminal` は終了時点で確認した累積成立数量と時刻です。明細がない場合は `null`。消費数量が終了記録と一致しなければ成立量を保留します。確認済みの未成立は、費用も既知ならその受払額を共通評価に含めます。現物の条件に合致した両サイズの注文が未成立だった場合、模擬出口の足が欠けていても終了明細と費用が評価時点までに確認できれば比較できます。時間指定の出口については、確定した注文資料で成立分の執行を照合できます。利確・損切の出口時点が判定できない場合、成立分の評価を保留します。
- `exits` は出口時刻に始まる5分間の同様の増分です。成立分を全量決済できたときに価格差を計上します。手入力の固定手数料、逆行幅の仮定はこの資料に加えません。`feeCashUsd` は資料で確認した当該注文の入口・保有・出口を合わせた費用の受払（支払は負、受取は正、未確定は `null`）。`quoteUsd` は各時点での建値1単位のUSD換算額で、USDCの換算不明時は `null`。線形先物では成立分の平均建値を各決済数量に配賦し、建値通貨で実現した価格差を各決済時のレートでUSDに換算します。入口での換算は指定元本の上限確認に使います。すべての根拠が利用可能になった時刻が `knownAt` です。
- 端末内の保存計画には元本別の成立状況、成立・残数量、平均価格、費用と評価可否を保存します。ウォレット・注文ID・署名などの個人識別情報を資料に含めないでください。出典と注文への帰属は資料提供者が確認してください。

## Jupiter・GMTradeのプール見積り資料

「現在の公開プール状態を取得」は Solana mainnet の公開 RPC への接続を確認した後、finalized の口座を読みます。同じ口座状態で異なる2つの元本を計算できます。「この公開状態を保存」で口座データを JSON に保存し、「保存した公開口座を再計算」で過去の slot と元の入力を再現できます。

- **Jupiter** は Solana Clock、JLP、対象銘柄の custody と Doves oracle を1回の `getMultipleAccounts` で読み、ショートでは担保 USDC の custody と oracle も同じ要求に含めます。プログラム、JLPの所属、mint、oracleアドレス、価格の期限と Clock の slot を照合します。画面には oracle の公表時刻、担保口座の未ロック資産の時価、各サイズの新規手数料とその内数の価格影響手数料を表示します。価格影響は同じ bank の60秒間の建玉差分と料率から計算します。非整数または8を超える動的指数は未対応です。HTTP見積りには計算元slotがないため、oracle値は参照価格に留め、実際の執行価格の照合件数には含めません。[Jupiter公式の口座仕様](https://developers.jup.ag/docs/perps/custody-account)・[固定版のIDLと計算例](https://github.com/julianfssen/jupiter-perps-anchor-idl-parsing/tree/630cfd72cad499f45453a53383d7ac6d3e09e022/src)
- **GMTrade** は対象市場のプールと担保を指定します。取得できたプール条件で計算した価格影響・費用と、執行価格を確定するために不足したデータを元本別に表示します。
- **現在取得と再生の時刻**　現在取得は、Jupiter・GMTradeともに応答受領から2分未満の過去の確定済みバンクに限ります。保存した公開口座は、その時点のチェーン時刻と市場状態で再生できます。
- **同じslotの計算と実明細の比較**　各元本の「照合する入口明細」で本人が取込済みの入口を選びます。口座・建玉・イベント・市場・担保・方向・元本・時点の照合後、試算、実明細、実明細から試算を引いた差を項目別に表示します。Jupiterの比較は借入料を除く新規手数料が対象です。GMTradeは執行単価、価格影響、USD・担保最小単位の費用、成立数量を照合します。割引前の試算と支払額の差には割引や換算・丸めの差が含まれます。数値のない項目は未確認です。選択した口座・明細識別子は公開状態の保存ファイルに含めません。
- **実明細の件数**　過去の入口シグナル全件を見積りペアの母数、その2倍を元本別の実明細照合の母数にします。参照用の出口足が欠けたシグナルも対象です。見積り不足、未指定・未取込、担保不明、候補競合、金額不一致などの除外理由を件数と一緒に確認できます。

分析画面で取引所、銘柄、売買方向と大小2つのUSD元本を選び、「2サイズのプール見積りを照合」を開きます。2 MiBまでのUTF-8 JSONを端末内で読みます。対象は、残高ゼロから新規建玉を作るときに同じプール状態で得たサイズ別の見積りです。過去の入口は観測時刻が一致したものだけを数え、足の参照時刻以前の観測も個別に選べます。実約定の照合は本人が取り込んだ履歴を使います。計画の期待純損益には加算しません。

次の数値は形式を示す架空の例です。取得元・時刻・状態は持込資料の申告で、APIを再照会した結果ではありません。

```json
{
  "version": 1, "venue": "jupiter", "symbol": "SOL", "pool": "JLP",
  "marketMint": "So11111111111111111111111111111111111111112",
  "collateral": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "side": "long", "operation": "open", "source": "Synthetic fixture",
  "snapshots": [{
    "at": 1796083200000, "slot": 100, "oracleUsdPerUnit": "100", "availableLiquidityUsd": "500",
    "quotes": [
      {"slot":100,"side":"long","sizeUsdDelta":"100000000","positionSizeUsd":"100000000","averagePriceUsd":"100100000","openFeeUsd":"60000","priceImpactFeeUsd":"10000"},
      {"slot":100,"side":"long","sizeUsdDelta":"200000000","positionSizeUsd":"200000000","averagePriceUsd":"100200000","openFeeUsd":"120000","priceImpactFeeUsd":"40000"}
    ]
  }]
}
```

- `at` は観測時点のUTCミリ秒、`slot` は固定したプール状態のスロットです。各見積りにも同一スロットを記録します。スロットが不明な応答を組み合わせることはできません。`availableLiquidityUsd` はその方向の利用可能流動性です。記録のない時点・サイズと流動性不足は別々に数えます。
- Jupiter は通常のプール `JLP`、市場mintと担保mintを指定します。サイズ、平均新規価格、費用はネイティブのmicro-USD整数文字列です。`positionSizeUsd` と `sizeUsdDelta` が異なる増玉見積りの平均建値は採用しません。`priceImpactFeeUsd` は提供元の開示額として表示し、`openFeeUsd` との包含関係が不明な合計費用・純損益を生成しません。[Jupiter CLIの見積り型](https://github.com/jup-ag/cli/blob/d8d7386691535469f7d17705ebfc5f432b96feba/src/clients/PerpsClient.ts#L130-L144)
- GMTrade は `pool` に市場トークンアドレス、`collateral` にプールを構成する担保トークンの名称を指定します。観測には `oracleUsdPerUnit` の代わりに `indexMinPerAtom`、`indexMaxPerAtom`、各見積りには `slot, side, beforeSizeUsd, beforeSizeInTokens, sizeDeltaUsd, sizeDeltaInTokens, executionPrice, priceImpactValue, feeCollateralAtoms, collateralPricePerAtom` を記録します。金額はUSDの小数20桁固定点、価格は最小トークン単位あたりの同じ固定点です。トークン数量と担保建て手数料は整数の最小単位です。新規のため `beforeSizeUsd` と `beforeSizeInTokens` はともに `"0"` です。プールモデルが算出した符号付き `priceImpactValue` から、方向別の丸めで数量と執行単価を再計算し、保存された値と照合します。USD手数料は担保価格と数量から求めます。[GMTradeの固定版増玉モデル](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/model/src/action/increase_position.rs#L277-L355)
- 許諾済みの実約定と比べる場合は、該当見積りに `receipt` オブジェクトを追加し、`account` に口座、`position` に建玉アドレス、`event` に保存済みの入口明細IDを指定します。ローカル履歴の口座・建玉・市場・方向・担保・USDサイズを照合できた場合に価格と費用を表示します。複数候補、旧データの担保欠落、GMTradeのファイル取込は未照合になります。識別子のあるファイルは公開資料から除いてください。
