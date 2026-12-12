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

## 公開APIの板を端末で記録する

公開市場を選び「板での再試算・注文記録の照合」から記録を開始します。選択中の取引所・銘柄について、その場で一度、以降は5分境界の4秒前を目安に公開市場の板を取得します。市場の切替、ページの再読み込み、ブラウザ終了で記録を停止します。記録済みの区間は同じブラウザの IndexedDB に残り、再度市場を開くと読み込まれます。スリープ・回線断・タイマーの遅延で取り逃した板の時刻は欠損として表示します。

| 市場 | 記録する資料 | 再生で検証できる範囲 |
| --- | --- | --- |
| BULK | L2スナップショットの各段、取引所時刻、取得時刻、ティッカーのマーク観測値 | 境界直前のUSD建て板。単発のマーク観測では5分間の高安を確認できないため、保有区間は保留。 |
| Pacifica | L2板の各段、取引所時刻、取得時刻、マーク観測値、マーク専用の確定5分足 | USDC建ての板と確定マーク足を別々に照合。両方のUSDC元本を入力するとネイティブ建てで再生。USDへの換算根拠がないため注文計画には転記しない。 |
| Phoenix | L2 WebSocketの全スナップショット（UTC秒、slot、任意のslotIndex、各段）、確定5分足のマーク専用OHLC | USDC建て。表示した執行可能な板を使い、取引所時刻が境界をまたぐ場合・時刻のない旧REST記録は保留。マーク足はPhoenixの確定した自市場の行を使用。 |

入口と通常出口では、取引所の観測と取得をともに境界までに完了し、観測が直前5秒以内の板を使います。BULKのナノ秒時刻は元の桁で保存し、同じミリ秒の更新順と境界を照合します。取引所の元時刻が残っていない旧記録は、そのミリ秒内の順序や境界を特定できない場合に保留します。同一価格の複数段、逆転板・同値の板、同一観測時刻の値の矛盾は保留します。保有中は全5分区間のマーク高安が必要です。「記録を再読込・確定マーク足を照会」で、取得した板の期間についてPacifica・Phoenixの確定マーク足を再照会できます。後に高安が変わった区間は矛盾として保留します。パネルには取得元・観測時刻、未収録・保留区間、試算できた局面と母数が表示されます。持込JSONと合成リプレイはそれぞれの出典を維持します。USD建ての自動記録を使って計画を保存すると、観測時刻・取得時刻・未収録区間を含む当初の資料と指紋を保存します。USDC建ての自動記録にUSD基準の時点別費用資料を指定した場合は純損益を保留します。

Pacificaはマーク価格専用エンドポイントを使います。公式の応答例と実際の応答には正の出来高もあり、出来高をマーク足の判定根拠にはしません。Phoenixでは `candles_v2` の `markOpen / markLow / markHigh / markClose` と `isFinal` を確認し、外部市場の補完足を除外します。L2配信の時刻は秒単位なので、その秒全体が境界の直前5秒に収まる場合に使います。同じ秒の複数更新はslotとslotIndexを比較し、同一slotで順序が不明かつ板が相違する場合は保留します。記録した秒の前後とslot・slotIndexの順序が矛盾する境界も保留します。[Pacificaマーク足](https://docs.pacifica.fi/api-documentation/api/rest-api/markets/get-mark-price-candle-data)・[Phoenix L2](https://docs.phoenix.trade/api/websocket#l2-orderbook)・[Phoenix確定足](https://docs.phoenix.trade/api/exchange/get-candles-v2)

### 公開SOL板の実記録を再生する

2026年12月11日 18:50・18:55・19:00 UTCの5分境界で取得した原文、送信開始・受信完了時刻、配信元を保存しています。BULKは各側5段、PacificaとPhoenixは各応答で配信された全段が対象です。未収録の18:45を入口とする1局面と、18:50・18:55を入口とする連続2局面を比較します。各局面を5分後の境界で手仕舞いする、費用ゼロのロングの比較条件です。2社の確定マーク足を19:00と19:05 UTCに再取得し、出口の足も終了した19:05:05.145 UTC時点を評価時刻としました。[固定した公開応答](../../test/fixtures/public-books-sol.json)・[再生試験](../../test/public-book-source.test.js)

| SOL市場 | 時刻を検証できた入口・出口の板 | 保有中の確定マーク足 | 100 / 200で再試算できた局面 |
| --- | --- | --- | --- |
| BULK（USD） | 3 / 3 | 0 / 2 | 0 / 3。各境界のtickerのマーク価格は取得済み。 |
| Pacifica（USDC） | 3 / 3 | 2 / 2 | 2 / 3。18:50と18:55の入口を再生。 |
| Phoenix（USDC） | 2 / 3 | 2 / 2 | 1 / 3。18:50のREST板はslotのみで時刻不明。18:55の入口を再生。 |

`node --test test/public-book-source.test.js` は、実際に受信したJSONを使って公開API用のパーサー、重複保存、シリアライズと復元、両元本の試算を再実行します。損益の期待値は板の段を独立に歩いて計算した値です。BULKのティッカーにある24時間の高安と個々のマーク観測には、5分内の全マーク更新を表す保証がありません。該当する保有区間は試算対象から外します。[BULKティッカーの仕様](https://docs.bulk.trade/api-reference/ws-market-data/ticker)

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
- **同時点の両サイズの照合**　保存済みの見積りでは、同じ入口で両サイズの約定価格まで揃った件数も表示します。別々の時点で片方ずつ見つかった場合は、元本別の実約定が2件でも両方が揃った入口は0件です。金額差の有無や費用の確認は件数の条件に含めません。
- **実明細から見積りを引いた差**　選択した観測時点で、Jupiterは執行単価と借入除外後の新規手数料を比較します。実明細の借入込みの総額と、見積りの価格影響手数料も別々に表示します。GMTradeは指数最小単位あたりの執行価格・成立数量、価格影響額、注文手数料のUSD額と担保最小単位数を比較します。片方の値が不明な差は「—」です。価格影響やこれらの差を取引損益から控除しません。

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

## GMTradeの証拠金条件

ダッシュボードの「取引所の証拠金・清算条件で再生」は、公開市場のGMTrade SOL・BTC・ETHの11プールで独立建玉を扱います。BULK・Pacifica・Phoenixの[クロス口座の時点資料と部分清算](venue-margin.md)には別形式を使います。取引所の固定版モデルに、指定期間の建玉・オラクル・費用を入力して、利確・損切・清算条件のどれが先に成立したかを表示します。清算条件に達した建玉の実際の清算約定価格は推定しません。固定逆行幅の試算は別のパネルで引き続き使用できます。[GMTradeの清算判定](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/model/src/position.rs#L465)・[清算注文が選ぶ検証引数](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/model/src/action/decrease_position/mod.rs#L356)

SOLは WSOL-WSOL、WSOL-USDC、USDC-USDC、BTCは WBTC-WBTC、WBTC-USDC、WSOL-USDC、USDC-USDC、ETHは WETH-WETH、WETH-USDC、WSOL-USDC、USDC-USDC の[市場ID](../../extension/gmtrade-pools.js)に対応します。`market` は資産名ではなく対象プールの市場トークン、`collateralMint` はそのプールが受け付ける実際の建玉の担保mintを指定します。担保数量・費用はWSOLなら9桁、USDCなら6桁、WBTC・WETHなら8桁の最小単位で、`collateralMinPrice` はその1単位の最低価格（USD20）です。担保オラクルの最低価格が変わる時刻でも区間を分割してください。[プール別のmint](https://github.com/gmx-io/gmx-interface/blob/aec4960c1ddb802cd5895054eed394d5c2953c2a/src/config/gmsol/markets.ts)・[担保の桁数](https://github.com/gmx-io/gmx-interface/blob/aec4960c1ddb802cd5895054eed394d5c2953c2a/src/config/gmsol/tokens.ts#L51)・[モデルが選ぶ担保オラクル](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/model/src/position.rs#L312)

Jupiterの公表CLIは照会時点の建玉、マーク価格、清算価格を返します。過去の指定スロットで適用されたcustody設定・借入累積率・手数料・オラクルを保有区間全体で照合する資料が必要で、その検証ができるまで再生を保留します。[Jupiter CLIの建玉照会](https://github.com/jup-ag/cli/blob/d8d7386691535469f7d17705ebfc5f432b96feba/docs/perps.md#L20)・[各口座を読む清算価格の計算例](https://github.com/julianfssen/jupiter-perps-anchor-idl-parsing/blob/630cfd72cad499f45453a53383d7ac6d3e09e022/src/examples/get-liquidation-price.ts#L18)

入力はUTF-8のJSONです。取得元とプログラムの採用版・有効スロットは資料の提供者が特定します。ファイルにはアカウントの秘密鍵や認証情報を含めません。以下は**架空の資料**で、100 USDのロング建玉1つの例です。比較には金額の異なる2つの元本を指定し、それぞれの建玉記録を `positions` に追加してください。各判定時点で、その時点までに判明した全区間の連続性とスロット順を照合します。重複・逆行・欠落がある建玉は保留します。後日判明する矛盾は、その行の `knownAt` から保留に反映します。

```json
{
  "version": 1, "venue": "gmtrade", "symbol": "SOL",
  "market": "6UU9sF5fryafHDYPcmVcV7ucfnYs6iMVcvb8p7SBQgTc",
  "collateralMint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "program": "Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo", "commitment": "finalized",
  "modelRevision": "15bedeb8be949184e248bd502a2d46b154176e0b",
  "deployment": {"fromSlot": 5, "untilSlot": 20, "source": "Synthetic deployment record"},
  "source": "Synthetic example",
  "positions": [{
    "entryTime": 1796083200000, "side": "long", "mode": "isolated",
    "sizeUsd": "10000000000000000000000", "sizeInTokens": "1000000000",
    "entryOraclePrice": "10000000000000",
    "periods": [{
      "from": 1796083200000, "until": 1796083500000, "knownAt": 1796083500000,
      "effectiveFrom": 1796083200000, "effectiveUntil": 1796083500000,
      "slot": 10, "complete": true, "positionChange": "none", "source": "Synthetic state and oracle trace",
      "collateralAmount": "20000000", "collateralMinPrice": "100000000000000",
      "low": "8600000000000", "high": "10000000000000",
      "closeCostAmount": "1000000", "liquidationFeeAmount": "2000000", "cappedImpactUsd": "0",
      "openingFactor": "10000000000000000000", "openInterestFactor": "10000000000000000000",
      "liquidationFactor": "5000000000000000000", "minCollateralUsd": "100000000000000000000",
      "minPositionSizeUsd": "100000000000000000000", "poolPnlUsd": "0", "cappedPoolPnlUsd": "0"
    }]
  }]
}
```

- 金額・係数は10進整数の文字列です。USDと係数の尺度は `10^20`、SOL数量はlamport、担保額と費用は指定した担保mintの最小単位です。各価格はトークン1最小単位あたりのUSD原単位です。担保は各区間の最低担保オラクル価格で評価します。[価格・通貨の尺度](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/programs/src/constants/mod.rs#L4)
- BTC・ETHの `sizeInTokens` は取引所の指数トークン原単位です。BTC・ETHの枚数や担保mintの桁数から換算しません。各区間に指数原単位の評価額を示す出典 `indexValueSource` と、安値・高値それぞれでの建玉の評価額 `lowValueUsd`・`highValueUsd`（USD20）を追加します。元資料で確認できた値が `low`・`high` と数量の積に一致する場合のみ判定します。価格と数量から自己計算した値で欠落を補わないでください。
- `entryTime` はシグナルの次に入る5分足の開始時刻です。各 `periods` はこの時刻から連続する半開区間で、時刻はUTCミリ秒です。`knownAt` は区間全体の資料が揃った時刻です。期間の途中に口座条件・プール損益上限・費用・設定等が変わる場合は区間を分割してください。`complete` はその区間のすべての有効なオラクル更新・条件を収録したときに設定します。欠落や範囲外は保留です。
- `low` と `high` は区間内の方向別オラクル価格の最小・最大です。ロングでは各更新の最低価格、ショートでは最高価格を使います。`entryOraclePrice` は最初の更新の同種の価格です。利確・損切幅はこの価格から判定します。複数の条件が同一区間内に成立し順序を決められない場合は保留です。より細かい記録があれば複数区間に分けられます。[オラクルの選択](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/model/src/price.rs#L46)
- `cappedImpactUsd` は全決済の負の価格インパクトに取引所の制限を適用した値です。正のインパクトはゼロにします。`poolPnlUsd`・`cappedPoolPnlUsd` はトレーダー向け上限の適用前後のプールPnLです。`closeCostAmount` は全決済の取引・借入・資金調達にかかる担保原単位の合計で、清算料を除きます。清算料は独立して表示します。[上限適用](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/model/src/position.rs#L360)
- エントリーでは建玉の最低額と建玉増加時の係数・通常の担保係数を確認します。保有中は清算用係数と最低担保額を用います。ゼロの残担保は清算条件に該当し、正の残担保が上限と等しい場合は保有可能です。例では20 USDの担保から14 USDの損失と1 USDの決済費用を引いた5 USDが最低維持額と等しくなります。[境界の比較](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/model/src/position.rs#L977)
- 対応するGMTrade版では部分清算を許しません。他建玉の影響があるクロス口座、部分清算を示す記録（`positionChange: "partialLiquidation"`、`receipt`、`remainingSizeInTokens`）、取引所・期間・元本が一致しない資料は通常決済の件数に入りません。[部分清算の制約](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/model/src/position.rs#L764)

## 成行注文の終端記録を使う比較（version 2）

同じ取込欄で、板の代わりに正規化した注文・出口約定・USD費用の記録を渡せます。ファイルの出典は利用者が指定します。各行は元の注文、約定、最終の費用明細から作成してください。ファイルの真正性は取引所の署名では認証していません。合成の完全な入力例は [distribution-fixtures.cjs](../../scripts/distribution-fixtures.cjs) の `threeReceipts()` です。

- 最上位に `version: 2`、`venue`、`symbol`、`account`、`source`、`orders` を指定します。`account` は同じ取引所の履歴で使う口座名または公開アドレスです。旧形式の注文ファイルはこの項目を追加してください。注文記録から保存した計画はその口座の一括削除の対象です。対象はBULK・Pacifica・Phoenixで、従来の板ファイルはversion 1のまま利用できます。注文行に `type: "market"`、`side`（buy / sell）、`orderId` と注文・約定の記録を指定します。
- 時刻はすべて整数のUnixミリ秒です。`signalAt` はシグナルの判定時刻、`submittedAt` は入口、`deadline` は注文期限、`terminalAt` は終端状態が有効になった時刻です。取消・全部約定は期限以前、期限切れは期限と同時刻に限ります。`exitAt` は比較対象の出口、`observedAt` は最終記録が利用可能になった時刻です。選択した評価時刻に未公表の記録を除きます。
- `referencePrice` は判定に使う入口の参照価格、`quantity` と `executedQuantity` は要求・成立の原資産数量です。数量と価格は小数点以下15桁までの文字列。参照価格×要求数量を発注時点でUSD換算した金額が画面の元本と一致し、シグナル・入口・出口の時刻、参照価格、売買方向も一致する場合だけ、その行を使用します。
- `status` は `filled`、`cancelled`、`expired`。入口の `entryFills` と出口の `exitFills` に、元の約定を識別する `id`、対応する `orderId`、`side`、`time`、`quantity`、`price` を指定します。両脚の数量の合計は累計成立量と一致する必要があります。出口は `exitOrderId` の反対売買で、比較時点の出口約定が対象です。未成立では約定配列は両方空、`exitOrderId` はnullです。
- `costs` は対象期間の全費用が分かる最終明細です。`id`、両注文の `orderId` と `exitOrderId`、`currency: "USD"`、`complete: true`、`through`、`signedTotalUsd` と `postings` が必要です。`through` は出口時刻、未成立なら終端時刻です。各受払に `id`、`time`、`kind`（fee / rebate / funding / borrow）、支払を負にした `signedUsd` を指定し、合計を照合します。明示されたゼロ費用の確定明細では受払配列を空にできます。未受領・未換算・対象費用が不明なら `costs: null` とし、その局面を比較平均から除外します。
- BULKの参照価格・約定価格はUSD建てです。Pacifica・PhoenixはUSDC建てのため、最上位の `fx` 配列にUSDC 1単位のUSD換算資料を含めます。各要素は `{"currency":"USDC","at":1796700000000,"observedAt":1796700000000,"usdPerUnit":"0.998","source":"記録の出典"}` の形式です。`at` は適用時刻、`observedAt` は入手時刻です。発注時点の元本は `submittedAt` に利用可能だった同時刻のレート、成立分の価格差損益は `exitAt` に適用され最終記録の `observedAt` までに入手したレートで換算します。同一時刻の資料はファイルに1件です。必要な換算が欠ける局面はUSD比較を保留し、確認済みのUSD費用には換算を重ねません。
- 成立分の実際の入口・出口代金と確定受払から純額を計算します。未成立は注文に紐づく手数料とリベートだけを含めます。資金調達・借入は初回の約定以降が対象です。表示・保存するのは両サイズで評価できた局面の平均と成立状況の件数です。板の清算仮定、入力した滑り・費用は記録に重ねて適用しません。
