# Perp Atlas 市場API

Node.js 22 以降でリポジトリのルートから起動する。追加パッケージは不要。

```sh
node server/market-api.js
```

既定の待受先は `http://127.0.0.1:8787`。利用するブラウザと同じマシンで実行する。拡張の「公開市場」でローカルAPIを選ぶ際には既定ポートを使う。API単体で使う場合は環境変数 `PORT` で変更できる。

### 認証

`COINGECKO_PRO_API_KEY` があれば Pro のホストと認証ヘッダーを使う。Demo のキーは `COINGECKO_DEMO_API_KEY` で指定する。どちらも未指定の場合は `COINGECKO_API_KEY` を Pro キーとして使う。全て省略すると公開ホストへ匿名で照会する。契約プランによってニュースや履歴の参照可能範囲が異なる。キーはサーバーのプロセスに渡す。環境変数ファイルを使う場合は `node --env-file=.env server/market-api.js` で起動できる。

### REST

以下の3市場に対応する。時刻は UTC Unix ミリ秒。価格・出来高には USD を使う。下のリクエスト例の市場IDを差し替えると、同じ操作を別の市場でも試せる。

| 市場ID | 5分足（プール） | 集計価格・出来高・記事の対象 |
| --- | --- | --- |
| `orca-sol-usdc` | SolanaのOrca SOL/USDC | Solana |
| `orca-cbbtc-usdc` | SolanaのOrca cbBTC/USDC | Bitcoin |
| `uniswap-weth-usdc` | EthereumのUniswap v3 WETH/USDC | Ethereum |

BTC・ETHの5分足はラップ資産のUSD換算値であり、原資産の集計価格や取引所の指数とは異なる場合がある。トークンと相手通貨のアドレス、CoinGecko IDを照合できない足は使わない。市場ごとにキャッシュと訂正履歴を分ける。

| 操作 | リクエスト |
| --- | --- |
| 集計現物価格・24時間の集計出来高 | `GET /v1/markets/orca-sol-usdc/snapshot?quote=USD` |
| Orcaの5分足 | `GET /v1/markets/orca-sol-usdc/bars?quote=USD&intervalMs=300000&from=1796516700000&to=1796517300000&knownThrough=1796517310000` |
| SOLに関連する公開記事 | `GET /v1/markets/orca-sol-usdc/materials?from=1796516700000&to=1796517000001&knownThrough=1796517000000` |
| 市場指標の短評 | `POST /v1/commentaries` |

足を取得する期間 `[from,to)` は5分境界で、1回最大1,000区間。サーバーは指定市場のネットワーク・プール・トークンアドレスを共通の[銘柄台帳](../extension/spot-series.js)から取得して照会する。現物価格・出来高の取得元と単位は各応答に含まれる。個別先物の資金調達率は銘柄台帳で未照合のため、snapshot の `gaps` に `contract_unmapped` が残る。

最初に取得した確定足には「終了時点に終値を利用できた」とする仮定と版を付ける。以降に観測した変化には実際の観測時刻を付け、`knownThrough` より後の版を除く。保持範囲は市場ごとにプロセス内の直近12,000足・各16版まで。再起動後は再取得した値にバックフィルの仮定を付ける。ニュースの初回取得では配信元の公開日時を用い、観測後の見出しの訂正は次の観測時刻から表示する。新着フィードをさかのぼれた範囲を返し、それより古い期間には `archive_unverified` を付ける。

同じ取得先・引数の実行中の照会をまとめ、snapshot は30秒、bars と materials は60秒間再利用する。これらはローカル側の再照会間隔。値の収録時刻、`coverage` と `gaps` で各区間の状態を確認する。再照会に失敗して前回値を返した場合は `freshness=stale` となり、元の取得時刻を維持する。前回値がなく制限を受けた場合は HTTP 429、取得障害は503、タイムアウトは504。キーや上流の生のエラー本文は応答に含めない。

### 短評

サーバー起動時に `COMMENTARY_ENABLED=1` と `OPENAI_API_KEY` を指定し、利用者が呼び出すと、許可された数値と時刻だけを `gpt-4.1-mini` に渡す。短評はキャッシュしない。アプリケーションは入出力をログに書き込まない。既定では無効。

```sh
curl -sS http://127.0.0.1:8787/v1/commentaries \
  -H 'Content-Type: application/json' \
  -d '{"market":"orca-sol-usdc","asOf":1796517002000,"metrics":{"spotReturnPct":"0.43","volumeVsMedianRatio":"1.16","baselineBarCount":12}}'
```

### 検証

`node --test test/market-api.test.js` はループバックのHTTPサーバーを起動する。CoinGeckoおよびモデルからの応答には固定データを使い、版、欠損、同時要求、公開時点、キャッシュ失効後の障害を再現する。契約の詳細は [公開市場データと任意の短評のAPI](../docs/detail/market-api.md) に記載。
