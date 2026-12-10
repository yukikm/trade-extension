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

## GMTradeの証拠金条件

ダッシュボードの「取引所の証拠金・清算条件で再生」は、公開市場のGMTrade SOL/USDの3プールを対象にします。取引所の固定版モデルに、指定期間の建玉・オラクル・費用を入力して、利確・損切・清算条件のどれが先に成立したかを表示します。清算条件に達した建玉の実際の清算約定価格は推定しません。固定逆行幅の試算は別のパネルで引き続き使用できます。[GMTradeの清算判定](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/model/src/position.rs#L465)・[清算注文が選ぶ検証引数](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/model/src/action/decrease_position/mod.rs#L356)

対応するプールは WSOL-WSOL、WSOL-USDC、USDC-USDC です。`market` は資産名ではなく対象プールの市場トークン、`collateralMint` はそのプールが受け付ける実際の建玉の担保mintを指定します。担保数量・費用はWSOLなら9桁、USDCなら6桁の最小単位で、`collateralMinPrice` はその1単位の最低価格（USD20）です。担保オラクルの最低価格が変わる時刻でも区間を分割してください。[プール別のmint](https://github.com/gmx-io/gmx-interface/blob/aec4960c1ddb802cd5895054eed394d5c2953c2a/src/config/gmsol/markets.ts)・[担保の桁数](https://github.com/gmx-io/gmx-interface/blob/aec4960c1ddb802cd5895054eed394d5c2953c2a/src/config/gmsol/tokens.ts#L51)・[モデルが選ぶ担保オラクル](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/model/src/position.rs#L312)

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
- `entryTime` はシグナルの次に入る5分足の開始時刻です。各 `periods` はこの時刻から連続する半開区間で、時刻はUTCミリ秒です。`knownAt` は区間全体の資料が揃った時刻です。期間の途中に口座条件・プール損益上限・費用・設定等が変わる場合は区間を分割してください。`complete` はその区間のすべての有効なオラクル更新・条件を収録したときに設定します。欠落や範囲外は保留です。
- `low` と `high` は区間内の方向別オラクル価格の最小・最大です。ロングでは各更新の最低価格、ショートでは最高価格を使います。`entryOraclePrice` は最初の更新の同種の価格です。利確・損切幅はこの価格から判定します。複数の条件が同一区間内に成立し順序を決められない場合は保留です。より細かい記録があれば複数区間に分けられます。[オラクルの選択](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/model/src/price.rs#L46)
- `cappedImpactUsd` は全決済の負の価格インパクトに取引所の制限を適用した値です。正のインパクトはゼロにします。`poolPnlUsd`・`cappedPoolPnlUsd` はトレーダー向け上限の適用前後のプールPnLです。`closeCostAmount` は全決済の取引・借入・資金調達にかかる担保原単位の合計で、清算料を除きます。清算料は独立して表示します。[上限適用](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/model/src/position.rs#L360)
- エントリーでは建玉の最低額と建玉増加時の係数・通常の担保係数を確認します。保有中は清算用係数と最低担保額を用います。ゼロの残担保は清算条件に該当し、正の残担保が上限と等しい場合は保有可能です。例では20 USDの担保から14 USDの損失と1 USDの決済費用を引いた5 USDが最低維持額と等しくなります。[境界の比較](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/model/src/position.rs#L977)
- 対応するGMTrade版では部分清算を許しません。他建玉の影響があるクロス口座、部分清算を示す記録（`positionChange: "partialLiquidation"`、`receipt`、`remainingSizeInTokens`）、取引所・期間・元本が一致しない資料は通常決済の件数に入りません。[部分清算の制約](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/model/src/position.rs#L764)
