# Jupiter Perps の清算価格を当時の記録と照合する

「公開市場」で Jupiter Perps の SOL・BTC・ETH を選び、「注文前分析」の「取引所の証拠金・清算条件で再生」に UTF-8 の JSON（8 MiB 以下）を読み込みます。方向・保有時間・異なる2つの USD 元本を指定すると、該当する局面の開始時と判定時の記録を選択できます。資料が片側だけならもう一方は保留です。ファイルは端末内で読み取ります。秘密鍵・認証情報・ウォレットアドレスは不要です。

## 判定できる範囲

[Jupiterの建玉仕様](https://developers.jup.ag/docs/perps/position-account)と[カストディ仕様](https://developers.jup.ag/docs/perps/custody-account)に沿って、JLPの分離建玉を照合します。ロングは対象銘柄、ショートはUSDCまたはUSDTの担保保管先を指定します。スワップ前の入金通貨とは異なる場合があります。

- [公開の清算価格計算例](https://github.com/julianfssen/jupiter-perps-anchor-idl-parsing/blob/630cfd72cad499f45453a53383d7ac6d3e09e022/src/examples/get-liquidation-price.ts#L18-L67)の固定版を使います。各区間について、担保から維持必要額、決済費用と借入料を引いた分だけ、建値から清算価格までの距離が生じます。決済費用は基本料率とサイズから求めた線形の影響料率を合算し、借入料は担保側の累積率の差から求めます。増減方向はロングとショートで反対です。金額・価格は整数のまま計算します。
- 公開例は本番プログラムの実行証明ではありません。**同時点の別の資料に記録された清算価格と最小単位まで一致する場合**に限り、オラクルがその価格に達したかを再生します。ロングは同額以下、ショートは同額以上です。判定には対象期間の設定とオラクルの各更新が必要です。現在の設定や公開の Pyth 価格足だけから過去の清算を推定しません。
- 入口の手数料控除後の担保が資料の当初必要額を下回れば開始時の証拠金不足です。建玉が成立する場合は、入口を含み保有期限を含まない期間で、清算価格・建値起点の利確幅・損切幅に最初に達した条件を示します。同時に複数の条件を満たせば先後不明です。期限まで未到達と判定するには期限まで連続した記録が必要です。
- [Jupiterの清算と費用の説明](https://support.jup.ag/)に従い、全清算時には損失と決済費用、借入料を差し引いた残担保が清算費用になります。清算価格への到達だけでは約定時の残額は分かりません。実際の清算、約定、実現損益は算出せず、通常決済や指定逆行幅の成績にも含めません。
- 根拠が不足する区間、報告価格との不一致、動的な影響料率、建玉・担保変更、部分清算、クロス口座はこのモデルの対象外です。資料の出典・網羅性・設定の適用履歴は提供者の申告であり、拡張機能が署名や過去の台帳を照会することはありません。

## 資料の作り方

1. 版3を指定します。`modelRevision` は計算例の版です。`program`、`pool`、市場の `custody`、担保の `collateralCustody` は[固定版の公開鍵一覧](https://github.com/julianfssen/jupiter-perps-anchor-idl-parsing/blob/630cfd72cad499f45453a53383d7ac6d3e09e022/src/constants.ts)と照合します。`deployment` はこのモデルを適用できると確認した確定スロットの範囲と出典です。金額・価格・料率には符号なし整数の文字列を使います。USDと価格は100万分の1 USD単位です。時刻はUTCのUnixミリ秒です。
2. `positions` に入口時刻・方向・USD元本ごとに1件を記録します。`position` は各建玉の期間ごとに一意な匿名IDです。`entryTime` はシグナルの次の5分足の開始時刻です。`price` は建値、`collateralUsd` は手数料控除後の担保、`initialUsd` は同じ基準での当初必要額です。`initialSource` にその根拠を記録し、当初必要額の不明な取引は推測で補わないでください。
3. `periods` は `from` 以上 `until` 未満の区間です。対象オラクル・累積率・手数料・清算価格・規則の更新ごとに区切ります。`sequence` は区間の連番、`slot` は昇順の確定スロットです。`rules` に設定の根拠、`effectiveFrom`・`effectiveUntil` にその有効期間を入れます。`oracleAt` はオラクルの公表時刻、`maxPriceAgeSec` は許容秒数で、区間の途中で期限が切れた場合は保留します。`liquidationPrice` と `liquidationPriceSource` には再計算とは独立した、同じ時点・同じ建玉の記録と出典を指定します。全更新を確認できる区間のみ `complete` を真にします。`knownAt` は資料が揃った時刻です。判定時点より後に判明した訂正は、その時点まで使いません。
4. `maxLeverage` は1倍を10000とする倍率、`decreasePositionBps` は基本決済料率です。元本×10000を `tradeImpactFeeScalar` で割り、切り上げた影響料率を足します。`bufferFeeFactor` は `priceImpactBuffer.feeFactor` で、動的加算のない0のみ対応します。担保側の `cumulativeInterestRate` は開始時の `cumulativeInterestSnapshot` と等しく、その後は単調非減少です。差に元本を掛けて10億で割った額が借入料です。決済費用、借入料、維持額、建値からの価格差の絶対値はそれぞれ整数未満を切り捨てます。

同じ市場で同じ `oracleAt` の公表値を複数の建玉に使う場合は、取得スロットや出典の表記が異なっていても価格の一致を確認します。異なる価格の記録が判定時点までにそろっていれば、該当する建玉をすべて保留し、両元本を比較できた件数から外します。

## 合成例

次は画面確認のための架空の資料です。当時の実測値や現行の設定ではありません。100 USDのロングを5分間保有する条件で、借入料が0.01 USD増え、清算価格が81.07 USDから81.08 USDに移ります。後半のオラクルは清算価格と同額です。損切幅を10%とすると、同じ更新で損切幅にも達するため先後不明になります。

```json
{
  "version": 3, "venue": "jupiter", "symbol": "SOL", "source": "Synthetic JLP observations",
  "program": "PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu",
  "pool": "5BUwFW4nRbftYTDMbgxykoFWqWHPzahFSNAaaaJtVKsq",
  "custody": "7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz",
  "commitment": "finalized", "modelRevision": "630cfd72cad499f45453a53383d7ac6d3e09e022",
  "deployment": {"fromSlot": 5, "untilSlot": 20, "source": "Synthetic deployment"},
  "positions": [{
    "position": "P1", "entryTime": 1796083200000, "side": "long", "mode": "isolated",
    "collateral": "SOL", "collateralCustody": "7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz",
    "sizeUsd": "100000000", "price": "100000000", "collateralUsd": "20000000",
    "initialUsd": "5000000", "initialSource": "Synthetic opening requirement", "cumulativeInterestSnapshot": "5000",
    "periods": [{
      "position": "P1", "positionChange": "none", "sequence": 1, "slot": 10, "source": "Synthetic snapshot 10",
      "from": 1796083200000, "until": 1796083320000, "knownAt": 1796083320000, "complete": true,
      "rules": "Synthetic terms", "effectiveFrom": 1796083200000, "effectiveUntil": 1796083500000,
      "oracleSource": "Synthetic custody oracle 10", "oracleAt": 1796083200000, "maxPriceAgeSec": 180,
      "oraclePrice": "100000000", "liquidationPrice": "81070000", "liquidationPriceSource": "Synthetic reported price 10",
      "maxLeverage": "1000000", "decreasePositionBps": "6", "tradeImpactFeeScalar": "1000000000000",
      "bufferFeeFactor": "0", "cumulativeInterestRate": "5000"
    },{
      "position": "P1", "positionChange": "none", "sequence": 2, "slot": 11, "source": "Synthetic snapshot 11",
      "from": 1796083320000, "until": 1796083500000, "knownAt": 1796083500000, "complete": true,
      "rules": "Synthetic terms", "effectiveFrom": 1796083200000, "effectiveUntil": 1796083500000,
      "oracleSource": "Synthetic custody oracle 11", "oracleAt": 1796083320000, "maxPriceAgeSec": 180,
      "oraclePrice": "81080000", "liquidationPrice": "81080000", "liquidationPriceSource": "Synthetic reported price 11",
      "maxLeverage": "1000000", "decreasePositionBps": "6", "tradeImpactFeeScalar": "1000000000000",
      "bufferFeeFactor": "0", "cumulativeInterestRate": "105000"
    }]
  }]
}
```
