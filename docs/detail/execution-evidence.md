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

## GMTradeの証拠金条件

ダッシュボードの「取引所の証拠金・清算条件で再生」は、公開市場のGMTrade SOL/USD [USDC-USDC] を対象にします。取引所の固定版モデルに、指定期間の建玉・オラクル・費用を入力して、利確・損切・清算条件のどれが先に成立したかを表示します。清算条件に達した建玉の実際の清算約定価格は推定しません。固定逆行幅の試算は別のパネルで引き続き使用できます。[GMTradeの清算判定](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/model/src/position.rs#L465)・[清算注文が選ぶ検証引数](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/model/src/action/decrease_position/mod.rs#L356)

入力はUTF-8のJSONです。取得元とプログラムの採用版・有効スロットは資料の提供者が特定します。ファイルにはアカウントの秘密鍵や認証情報を含めません。以下は**架空の資料**で、100 USDのロング建玉1つの例です。比較元本についても、その元本に対応する独立した記録を `positions` に追加してください。小さい建玉を比例拡大して大きい建玉の資料とすることはできません。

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

- 金額・係数は10進整数の文字列です。USDと係数の尺度は `10^20`、SOL数量はlamport、担保額と費用はUSDCの最小単位です。各価格はトークン1最小単位あたりのUSD原単位です。担保は各区間の最低担保オラクル価格で評価します。[価格・通貨の尺度](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/programs/src/constants/mod.rs#L4)
- `entryTime` はシグナルの次に入る5分足の開始時刻です。各 `periods` はこの時刻から連続する半開区間で、時刻はUTCミリ秒です。`knownAt` は区間全体の資料が揃った時刻です。期間の途中に口座条件・プール損益上限・費用・設定等が変わる場合は区間を分割してください。`complete` はその区間のすべての有効なオラクル更新・条件を収録したときに設定します。欠落や範囲外は保留です。
- `low` と `high` は区間内の方向別オラクル価格の最小・最大です。ロングでは各更新の最低価格、ショートでは最高価格を使います。`entryOraclePrice` は最初の更新の同種の価格です。利確・損切幅はこの価格から判定します。複数の条件が同一区間内に成立し順序を決められない場合は保留です。より細かい記録があれば複数区間に分けられます。[オラクルの選択](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/model/src/price.rs#L46)
- `cappedImpactUsd` は全決済の負の価格インパクトに取引所の制限を適用した値です。正のインパクトはゼロにします。`poolPnlUsd`・`cappedPoolPnlUsd` はトレーダー向け上限の適用前後のプールPnLです。`closeCostAmount` は全決済の取引・借入・資金調達にかかる担保原単位の合計で、清算料を除きます。清算料は独立して表示します。[上限適用](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/model/src/position.rs#L360)
- エントリーでは建玉の最低額と建玉増加時の係数・通常の担保係数を確認します。保有中は清算用係数と最低担保額を用います。ゼロの残担保は清算条件に該当し、正の残担保が上限と等しい場合は保有可能です。例では20 USDの担保から14 USDの損失と1 USDの決済費用を引いた5 USDが最低維持額と等しくなります。[境界の比較](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/model/src/position.rs#L977)
- 対応するGMTrade版では部分清算を許しません。他建玉の影響があるクロス口座、部分清算を示す記録（`positionChange: "partialLiquidation"`、`receipt`、`remainingSizeInTokens`）、取引所・期間・元本が一致しない資料は通常決済の件数に入りません。[部分清算の制約](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/model/src/position.rs#L764)
