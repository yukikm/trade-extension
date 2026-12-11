# 公開市場データと任意の短評のAPI

拡張の service worker が CoinGecko の公開データを照会するための HTTP 契約を定める。以下の `/v1` は本拡張のサーバーに実装する。CoinGecko の認証キーはサーバーから同社へのリクエストヘッダーにだけ付ける。DEX の約定、板、借入料、建玉、本人の履歴は拡張の取引所アダプターが取得する。パネルでは取得元別に時刻と価格種別を表示する。[基本設計](../basic-design.md)・[取引所ごとの接続と受入条件](../exchange-integration.md)

## 公開市場の識別とルート

`market` は配布する市場台帳の公開IDとする。台帳には有効期間、台帳版、CoinGecko coin ID、チェーン、mint、参照プール、どちらのトークンを基準に価格を読むか、価格・出来高の通貨、対応するDEX契約と倍率を記録する。現物プールの出来高、銘柄全体の集計、DEX契約の指標にそれぞれ別の系列IDを与える。照合できる系列だけを同じ画面に並べる。以下の `orca-sol-usdc` はこのAPI内で用いるIDの例である。

| メソッドとパス | 引数・取得元 | 成功時の `data` |
| --- | --- | --- |
| `GET /v1/markets/{market}/snapshot` | `quote`。登録した銘柄の `/coins/markets`。任意の `venue` を指定し契約を特定できる場合は `/derivatives` と会場ティッカー | 指標ごとの `seriesId, kind, value, unit, source, observedAt, fetchedAt, expiresAt`。例は現物集計価格、24時間の出来高、CoinGeckoと会場の別々の最終価格。欠けた指標は理由を付ける。 |
| `GET /v1/markets/{market}/bars` | `quote, intervalMs, from, to, knownThrough`。台帳から対象プールを解決し OHLCV を取得 | 下記の価格足。時刻と版で昇順、同一区間に訂正版があれば版ごとに返す。 |
| `GET /v1/markets/{market}/materials` | `from, to, knownThrough`。対象銘柄・対象期間の公開ニュース | `source, url, title, publishedAt` と、訂正がある場合は当時の版の公開時刻。`from <= publishedAt < to` かつ `publishedAt <= knownThrough` の項目を表示する。過去の足では `knownThrough` を足終了時刻に置き、終了時刻ちょうどの公開を含めるには `to = knownThrough + 1` とする。履歴の取得範囲も返す。 |
| `POST /v1/commentaries` | 拡張が組み立てた市場名、時刻、許可した集計値 | 短評と参照した指標名。送信・破棄条件は後述。 |

`quote` は台帳で変換元と取得経路を確認した通貨に限る。金額、数量、率、倍率は指数表記を使わない10進文字列、件数と UTC Unix ミリ秒は JSON の安全な整数とする。上流の秒表記は取得元別に変換する。`bars` の `[from,to)` は UTC の足の開始境界に整列し、区間幅は `intervalMs` の整数倍とする。`knownThrough` は照会対象の情報の締切時刻で、現在時刻を上限とする。形成中の足を含む照会では `to` が現在の足の終了時刻でもよい。履歴試算を一括で取得するときは抽出時点を `knownThrough` に置き、個々の判定時刻 `t` の制約は端末でも適用する。

サーバーは引数名、列挙値、台帳の組み合わせ、時刻、区間幅を検査する。1回の足照会は最大1,000区間。長期履歴は worker が重ならない区間に分けて結合する。上流の取得上限が小さい場合はサーバー側でページを進め、進捗停止時は取得済み区間と欠損区間を返す。取得先のホストとパスはサーバーの設定から構成する。口座、注文サイズ、入力版、利用者が入力したURLや任意の検索文は引数に持たせない。[CoinGeckoのプール別OHLCV](https://docs.coingecko.com/reference/pool-ohlcv-contract-address)・[先物指標](https://docs.coingecko.com/reference/derivatives-tickers)・[ニュース](https://docs.coingecko.com/reference/news)

## 契約照合の実測（2026年12月12日 JST）

対象は台帳版 `2026-12-10.1` の5社×3銘柄と、単位換算用のPacifica kBONK。公開APIの観測を2回採取した。表の時刻はすべて12月11日 UTC。CoinGeckoと取引所がそれぞれ公表した最終価格で、BULKの右欄はティッカーの観測時刻、PacificaとPhoenixは約定時刻。両系列の観測時刻は独立している。[契約・倍率・有効期間の台帳](../../extension/contract-registry.js)・[CoinGeckoの対象指定・更新条件](https://docs.coingecko.com/demo/reference/derivatives-tickers)

- 1回目のCoinGeckoは 18:51:11.752 に取得し、`last_traded_at` は 18:45:37〜18:45:38（秒精度）。取引所応答の取得は 18:50:53.411〜18:50:53.423。
- 2回目のCoinGeckoは 18:53:28.534 に取得し、`last_traded_at` は 18:50:37〜18:50:38（秒精度）。取引所応答の取得は 18:53:16.199〜18:53:16.633。

| 会場・建値 | 銘柄 | 1回目 CoinGecko | 1回目 会場価格・観測時刻 | 2回目 CoinGecko | 2回目 会場価格・観測時刻 |
| --- | --- | ---: | --- | ---: | --- |
| BULK · USD | SOL | 56.74 | 56.723 · 18:50:53.203 | 56.77 | 56.673 · 18:53:16.003 |
| Pacifica · USDC | SOL | 56.69 | 56.76 · 18:50:34.405 | 56.73 | 56.68 · 18:53:08.838 |
| Phoenix · USDC | SOL | 56.75 | 56.82 · 18:50:01 | 56.78 | 56.71 · 18:52:32 |
| BULK · USD | BTC | 46791.81 | 46770.18 · 18:50:53.203 | 46806.12 | 46770.18 · 18:53:16.003 |
| Pacifica · USDC | BTC | 46780.58 | 46792 · 18:50:51.610 | 46760.74 | 46739 · 18:52:49.995 |
| Phoenix · USDC | BTC | 46803.99 | 46820 · 18:50:46 | 46787.05 | 46764 · 18:52:53 |
| BULK · USD | ETH | 1445.45 | 1444.334 · 18:50:53.203 | 1445.44 | 1444.334 · 18:53:16.203 |
| Pacifica · USDC | ETH | 1445.52 | 1446.8 · 18:50:15.574 | 1445.4 | 1445.5 · 18:52:50.745 |
| Phoenix · USDC | ETH | 1445.59 | 1447.2 · 18:50:14 | 1446.09 | 1445.6000000000001 · 18:52:50 |
| Pacifica · USDC | kBONK | 0.0 | 0.00188 · 18:50:47.794 | 0.0 | 0.001878 · 18:53:03.011 |

SOL・BTC・ETHは各回9/15組でCoinGeckoと取引所の両系列を照合できた。倍率は各1。資金調達率に適用期間が提示されない場合は `funding_period_unverified` を返す。照会先の例は[3社・4原資産のCoinGecko一覧](https://api.coingecko.com/api/v3/derivatives?exchange_ids=bulk%2Cpacifica%2Cphoenix&coin_ids=solana%2Cbitcoin%2Cethereum%2Cbonk&contract_type=perpetual&per_page=250)・[BULKのSOLティッカー](https://mainnet-api1.bulk.trade/api/v1/ticker/SOL-USD)・[PacificaのSOL約定](https://api.pacifica.fi/api/v1/trades?symbol=SOL)・[PhoenixのSOL約定](https://perp-api.phoenix.trade/v1/trades/SOL/fills?limit=20)。受入では取引所別・原資産別に同じ公式APIを再照会し、通常ルート `/v1/markets/{market}/snapshot` の上流へ、URLが一致する29件の実応答を再生した。16件のHTTP応答で9件が2系列、6件がプール・倍率の保留、追加のkBONKが無効価格による保留になった。途中の429は指定待機時間後に再取得した。CoinGecko一覧の受信本文のSHA-256は1回目 `fa2584a4e8511c5c4cf1d8dc4c17b6300f3fb4dd9414f04276eb62a8c718f48b`、2回目 `771cba5db52a780a0b3c7bb78acb3ff6a0c302ff4120b3797194f86c0ae17345`。

- Jupiterの3市場はSOL・WBTC・WETHのmint別にプール応答を取得した。建玉サイズはUSD元本で、契約枚数から原資産への固定倍率を裏付けない。3組とも `contract_multiplier_unverified`。[プール取得例](https://perps-api.jup.ag/v2/pool-info?mint=3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh)・[Jupiterのサイズ仕様](https://github.com/jup-ag/cli/blob/d8d7386691535469f7d17705ebfc5f432b96feba/src/clients/PerpsClient.ts#L130-L144)
- GMTradeはCoinGecko一覧に `gmx-perpetuals-v2-solana`（公式サイト `gmtrade.xyz`）として掲載。SOLには3つの担保プールがあり `contract_pool_unspecified`。BTC・ETHは各4プールで指数トークン最小単位の倍率を裏付ける資料が不足し `contract_multiplier_unverified`。市場別のオラクル応答を取得し、他プールの約定価格を流用しないことを確かめた。[指数価格の取得元](https://gmtrade-web-backend.gmtrade.xyz/cache/prices/tickers)・[市場IDとプール](../../extension/gmtrade-pools.js)・[取得仕様](../gmtrade-history.md)
- 現物はプール応答のチェーン・base token・quote tokenを台帳と照合した。SOL・cbBTC・BONKはSolana上の対USDCプール、WETHはEthereum上の対USDCプール。BTC・ETHのCoinGecko集計IDは `bitcoin`・`ethereum` で、参照プールのラップ資産と区別する。[Solanaの3プール](https://api.geckoterminal.com/api/v2/networks/solana/pools/multi/Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE,HxA6SKW5qA4o12fjVgTpXdq2YnZ5Zv1s7SB4FFomsyLM,8QaXeHBrShJTdtN1rWCccBxpSVvKksQ2PCu5nufb2zbk?include=base_token,quote_token,dex)・[EthereumのWETHプール](https://api.geckoterminal.com/api/v2/networks/eth/pools/0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640?include=base_token,quote_token,dex)
- Pacificaの公式仕様はkBONKがBONKの1,000倍であることを明記する。2回目の公開約定は1 kBONK × 0.001878 USDC/kBONK = 1,000 BONK × 0.000001878 USDC/BONK = 0.001878 USDC。CoinGeckoの `KBONK` は原資産ID `bonk`、取引URLは会場表記の `kBONK`。2回とも `/derivatives` の `price` は `"0.0"` で、照合結果は `invalid_price`。市場仕様、換算試験と公開約定を使い、ゼロを取引可能な価格として扱わないことを検証した。[Pacificaの契約仕様](https://docs.pacifica.fi/trading-on-pacifica/contract-specifications/market-specifications.md)・[kBONKの公開約定](https://api.pacifica.fi/api/v1/trades?symbol=kBONK)・[台帳版と誤マッチの回帰試験](../../test/contract-registry.test.js)

## 足の応答と時点整合

以下は架空の金額を使った契約例。`/v1/markets/orca-sol-usdc/bars?quote=USD&intervalMs=300000&from=1796516700000&to=1796517300000&knownThrough=1796517310000` に対して、後半の5分足を取得できなかった場合を示す。

```json
{
  "market": "orca-sol-usdc", "seriesId": "orca-sol-usdc:spot:usd:5m", "registryVersion": "1",
  "source": "CoinGecko", "priceKind": "spot", "quote": "USD", "volumeUnit": "USD", "intervalMs": 300000,
  "knownThrough": 1796517310000, "fetchedAt": 1796517310000, "expiresAt": 1796517370000,
  "freshness": "fresh", "coverage": "partial",
  "data": [{ "startAt": 1796516700000, "endAt": 1796517000000, "closed": true,
             "revision": "r1", "observedAt": 1796517002000, "availableAt": 1796517002000,
             "availabilityBasis": "observed", "open": "100", "high": "101", "low": "99.5", "close": "100.43", "volume": "1234.56" }],
  "gaps": [{ "from": 1796517000000, "to": 1796517300000, "reason": "upstream_missing" }]
}
```

- `fetchedAt` は取得元に最後に照会して値を確認できた時刻。キャッシュを読んだ時刻で更新しない。`observedAt` はその版を初めて観測した時刻、`availableAt` はその版の値を根拠に使える最初の時刻。取得元が版別の公開時刻を保証するときはその時刻（`availabilityBasis=published`）、自前の観測記録を使うときは `observedAt`（`observed`）とする。バックフィルで過去の利用可能性を仮定する場合は `assumed` とし、仮定の式・版を併記する。情報がない場合は `availableAt=null, availabilityBasis=unknown`。保存した取得範囲の外では当時の版を保証できない。
- 取得元・市場・価格種別・通貨・粒度・開始時刻が同じ足は、正規化したOHLCVと確定状態の変化を検出して版を追加する。判定時刻 `t` ごとに `endAt <= t`、`closed=true`、`availableAt <= min(t, knownThrough)` を満たす最後の確認済み版を選ぶ。`published` または `observed` の時点証跡が足りなければ欠損扱いとする。`assumed` のデータを使う試算は仮定を表示した参考試算とする。形成中の足は `closed=false` と観測時刻を添えて閲覧に供する。
- `coverage`（`complete / partial / none`）は要求区間内の収録状態、`freshness`（`fresh / stale`）は最終確認からの期限で別々に判定する。時刻の飛び、OHLC不整合、供給元の保持期間外、版の欠落は `gaps` に区間と理由を残す。上流に明示された出来高 `"0"` と足欠損を区別する。過去ニュースは公開時点を確認できる内容だけを返し、収集に成功して範囲内に該当0件なら「材料を特定できず」、範囲外・取得障害なら「材料を照会できず」とする。

## キャッシュ、失敗、再試行

正規化した `(API版, 台帳版, ルート, 取得元, 系列ID, 通貨, 粒度, 区間, knownThrough)` を回答のキーとする。共通する上流照会は取得元・ルート・正規化引数で束ね、1回の取得結果から要求ごとに `knownThrough` と対象区間を適用する。キーの一部はルートに応じて省略できる。要求元タブの識別は worker 内に置く。TTL はルート・系列別のサーバー設定とし、上流の更新頻度・契約プランを根拠に `expiresAt` に反映する。未設定の系列は再利用前に再取得する。再計算で使った版と実値は端末の試算の根拠に対応づける。

| 結果 | 応答と呼出側の動作 |
| --- | --- |
| 全部または一部を返せる | `200`。欠損は区間または指標名と理由を付ける。再取得失敗時に最終成功値を返せる場合は `freshness=stale`、旧 `fetchedAt, expiresAt`、失敗理由、未取得範囲を返す。期限切れの値は参考表示に限る。 |
| 不正な形式、未知の項目、過大な区間 | `400 invalid_request`。クライアントが要求を修正するまで再試行しない。未登録市場は `404 unknown_market`、台帳にない粒度等は `422 unsupported_series`。 |
| 利用制限、取得元停止、応答期限超過で返せる値なし | `429 rate_limited`、`503 source_unavailable`、`504 source_timeout`。本文に `code, lastSuccessAt`（未取得なら null）、要求範囲に対応した `gaps` を返す。待機時間が分かる場合は `Retry-After` を付ける。 |

worker は同じ選択が有効な GET に限り、`Retry-After` 以降、指定がなければ1秒後にジッターを加えて1回再試行する。再試行中も既知の値・時刻・欠損理由を表示する。選択が替わった要求は購読を解除し、旧結果は端末の画面世代で破棄する。パネルの CoinGecko 由来の各表示から帰属と市場の出典を確認できるようにする。運用集計はルート・取得元別の件数、待ち時間、キャッシュ命中、429件数、欠損率とする。

## 短評の送信と応答

この節は現行の市場短評 `/v1/commentaries` を扱う。注文前の比較と個人の取引レビューには[AI解説の別契約](ai-explanations.md)を使い、既存の同意範囲を広げない。

初期状態は無効。利用者が有効にしたとき、worker は送信直前に現在の設定と表示世代を再確認し、決められた項目から新しい JSON を構成する。以下は架空のリクエストと応答である。

```json
{"market":"orca-sol-usdc","asOf":1796517002000,"metrics":{"spotReturnPct":"0.43","volumeVsMedianRatio":"1.16","baselineBarCount":12}}
```

```json
{"text":"現物価格は上昇し、出来高も直前の中央値を上回りました。","evidence":["spotReturnPct","volumeVsMedianRatio","baselineBarCount"]}
```

- トップレベルは `market, asOf, metrics` の3項目。`market` は台帳の列挙、`asOf` は UTC ms。v1 の `metrics` は上例の3項目に加え、`perpReturnPct, evaluatedCount, meanNetUsd, lowerTailMeanUsd` を許可する。率の単位は百分率、出来高比は倍率、件数は非負整数。必要な根拠指標だけを送信し、保留中の推定値は省く。指標が空なら呼ばない。口座、明細、自由記述、注文案を含む未定義項目はネスト内も `400` とする。
- サーバーは検査した値のみを固定の説明指示とモデルに渡す。`evidence` は送った指標の部分集合かつ1件以上、`text` は短いプレーンテキスト（最大240文字）とする。応答の根拠から拡張内の元数値・単位・市場・観測時刻へたどれる。未知の指標名、壊れた応答、取得失敗は「短評を取得できず」と表示する。注文・計算の処理は短評の完了を待たない。
- 短評はサーバー側で共有キャッシュせず `Cache-Control: no-store` とする。本体やモデルとの入出力をアプリのログに残さず、自動再送は行わない。無効化や口座切替、削除で送信待ちを取り消し、応答待ちなら表示世代を失効させる。デモでは同梱の短評をリプレイとして表示できる。

## 契約テストの判定例

| 入力・事象 | 期待結果 |
| --- | --- |
| 同一の5分足を2タブで同時要求し、片方は同時に別銘柄へ切替 | 上流取得は1回。選択を維持したタブだけが元の足を表示する。 |
| `availableAt = t + 1` に終値を訂正した版と `availableAt = t` の旧版がある | `t` の判定は旧版、訂正版は `t + 1` 以降で利用可能。 |
| 期限切れキャッシュで上流が429、後半1本が未収録 | 最終取得時刻を維持し `stale, partial` を返す。欠損した足を出来高ゼロとして扱わず、比較の推定件数に含めない。 |
| 足の終了より1ms後に記事公開、またはニュース取得がタイムアウト | 最初は記事を除外する。後者は取得障害を表示する。 |
| 短評無効でサイズ変更、有効化後に未知の `orderId` を混入、正しい入力でモデル障害 | 順に短評要求0件、モデル呼出0件で400、短評以外の数値・休止判定に変化なし。 |
