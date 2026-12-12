# クロス口座の資料で証拠金を照合する

ダッシュボードの「公開市場」で BULK・Pacifica・Phoenix の SOL・BTC・ETH を選び、「取引所の証拠金・清算条件で再生」に UTF-8 の JSON ファイルを指定します。入口時刻は注文シグナルの次の5分足の開始時刻です。異なる2つの元本と方向・保有時間を指定し、対応する資料がある局面を選ぶと、開始時と判定時の口座全体、対象外の建玉、部分清算の前後を確認できます。資料が片方の元本だけのときは残る列に不足件数を示します。

この形式は、取引所の明細を手元で正規化して用いるためのものです。取得元・適用規則・記録の完全性は提供者の申告です。拡張機能は署名や実口座を照会しません。口座と建玉にはファイル内で一貫した匿名の識別子を使ってください。秘密鍵・認証情報は含めないでください。[GMTradeの独立建玉](execution-evidence.md#gmtradeの証拠金条件)は別形式です。

## 判定の読み方

- 純資産と維持必要額の差、他建玉の評価損益と維持額を別に表示します。口座レバレッジは原資産の総評価額を正の口座純資産で割った値です。開始時には当初必要額とも比較します。必要額と同額なら境界として保留します。維持額割れは口座の観測結果です。取引所がどの建玉をいつ清算するかは推定しません。
- 利確・損切の比較には対象の約定単価を起点に、各区間の取引通貨建てマークを使います。区間は入口を含み、保有期限を含みません。必要額割れ、境界、利確幅、損切幅、部分清算のうち最初に観測した条件を数えます。同時点に複数条件があれば先後不明です。部分清算後も資料の範囲で前後の数量・費用・純資産・維持額を表示します。部分清算を伴う局面も含め、これらの観測は通常決済・実現損益・固定逆行幅の試算に算入しません。
- 選択時点までに判明した記録だけを時系列で照合します。最初の条件までの連続した記録が必要です。期限まで維持額超と表示するには期限までの全記録が必要です。欠損、矛盾、時刻の重複、同一明細の再使用、更新順の逆転は保留です。日次の残高や5分足の高安だけでは更新の網羅性を満たしません。

## 入力する項目

- 金額・数量・価格は小数点以下20桁までの10進文字列です。時刻はUTCのUnixミリ秒です。ファイルは8 MiB以下、1社1銘柄です。取引通貨 `quote` は BULK が USD、Pacifica・Phoenix が USDC です。各区間の `usdPerUnit` は開始時点の取引通貨1単位あたりのUSD価格です。USDは1、USDCは実測換算値と出典 `fxSource` が必要です。各USD欄には同時点で換算した明細額を指定します。
- `positions` の各行はクロス口座の1建玉です。同一の入口時刻・方向・元本は1件とし、2サイズの比較には別々の口座資料を用意します。`sizeUsd` は入口約定単価 `entryPrice` × 開始数量 × 入口時の換算値と照合します。
- `periods` は `from` 以上 `until` 未満の連続する区間です。マーク、為替、手数料を反映した純担保、口座内のどれかの建玉や必要額などに変更があれば区間を切ります。全更新が揃ったときだけ `complete` を真にします。`sequence` は抜けを判別できる区間の連番です。`knownAt` は区間末以降に対応資料がすべて揃った時刻です。`rules` と `effectiveFrom`・`effectiveUntil` は資料に記載された必要額の算定条件と適用期間です。
- `legs` は同じ口座と時点で記録した全建玉です。`positionCount` と件数、`grossUsd` と各評価額の和、`maintenanceUsd` と各維持額の和、`equityUsd` と純担保 `collateralUsd` ＋全評価損益の和を照合します。`initialUsd` は口座の当初必要額です。対象建玉の `notionalUsd` は数量 × マーク × 換算値でも照合します。報告値がこの内訳を持たない場合や合計が合わない場合、残高や費用を逆算して埋めないでください。
- 通常の更新では `positionChange` を `none` とし、対象数量は変わりません。部分清算で減少した時点から次の区間を開始し、同じ口座・建玉・時点の `receipt` を指定します。部分清算前後の残数量を直前・直後の各記録と照合します。`feeUsd` は当該清算の費用です。口座残高に反映済みなので再控除しません。増玉・任意の減玉・全決済を含む区間は扱えません。

## 合成データの例

以下は形式と表示を確認する架空の記録です。取引所の料金・維持率や実際の清算履歴を示しません。100 USDのロングで、入口から2分後に数量が1から0.6へ減少しています。時間指定なら部分清算、損切幅10%を指定した場合は同時点で損切幅にも達するため先後不明です。

```json
{
  "version": 2, "venue": "bulk", "symbol": "SOL", "quote": "USD", "source": "Synthetic cross account example",
  "positions": [{
    "account": "A", "position": "P1", "mode": "cross", "entryTime": 1796083200000,
    "side": "long", "sizeUsd": "100", "entryPrice": "100",
    "periods": [{
      "account": "A", "sequence": 12, "source": "Synthetic account snapshot 12",
      "from": 1796083200000, "until": 1796083320000, "knownAt": 1796083320000, "complete": true,
      "rules": "Synthetic terms", "effectiveFrom": 1796083200000, "effectiveUntil": 1796083500000,
      "positionChange": "none", "usdPerUnit": "1", "collateralUsd": "30", "equityUsd": "28",
      "initialUsd": "15", "maintenanceUsd": "8", "grossUsd": "140", "positionCount": 2,
      "legs": [
        {"account":"A","at":1796083200000,"id":"P1","symbol":"SOL","side":"long","notionalUsd":"100","pnlUsd":"0","maintenanceUsd":"5","mark":"100","quantity":"1"},
        {"account":"A","at":1796083200000,"id":"P2","symbol":"BTC","side":"short","notionalUsd":"40","pnlUsd":"-2","maintenanceUsd":"3"}
      ]
    },{
      "account": "A", "sequence": 13, "source": "Synthetic account snapshot 13",
      "from": 1796083320000, "until": 1796083500000, "knownAt": 1796083500000, "complete": true,
      "rules": "Synthetic terms", "effectiveFrom": 1796083200000, "effectiveUntil": 1796083500000,
      "positionChange": "partialLiquidation", "usdPerUnit": "1", "collateralUsd": "25", "equityUsd": "17",
      "initialUsd": "12", "maintenanceUsd": "6", "grossUsd": "94", "positionCount": 2,
      "receipt": {"id":"L1","source":"Synthetic liquidation record","account":"A","position":"P1",
                  "at":1796083320000,"beforeQuantity":"1","afterQuantity":"0.6","feeUsd":"1"},
      "legs": [
        {"account":"A","at":1796083320000,"id":"P1","symbol":"SOL","side":"long","notionalUsd":"54","pnlUsd":"-6","maintenanceUsd":"3","mark":"90","quantity":"0.6"},
        {"account":"A","at":1796083320000,"id":"P2","symbol":"BTC","side":"short","notionalUsd":"40","pnlUsd":"-2","maintenanceUsd":"3"}
      ]
    }]
  }]
}
```
