# Perp Atlas 市場API

Node.js 22.13 以降でリポジトリのルートから起動する。既定の設定では追加パッケージは不要。

```sh
node server/market-api.js
```

既定の待受先は `http://127.0.0.1:8787`。利用するブラウザと同じマシンで実行する。拡張の「公開市場」でローカルAPIを選ぶ際には既定ポートを使う。API単体で使う場合は環境変数 `PORT` で変更できる。

### 認証

`COINGECKO_PRO_API_KEY` があれば Pro のホストと認証ヘッダーを使う。Demo のキーは `COINGECKO_DEMO_API_KEY` で指定する。どちらも未指定の場合は `COINGECKO_API_KEY` を Pro キーとして使う。全て省略すると公開ホストへ匿名で照会する。契約プランによってニュースや履歴の参照可能範囲が異なる。キーはサーバーのプロセスに渡す。環境変数ファイルを使う場合は `node --env-file=.env server/market-api.js` で起動できる。

### REST

登録済みの現物プールに加え、未登録の銘柄は GeckoTerminal の検索結果で対象トークンを確認する。動的な足の市場IDは `gt:銘柄:ネットワーク:プール` で、サーバーでも再検索し、同じプールの場合だけ利用する。通貨別のスナップショットと公開記事には `asset:銘柄` も使用できる。時刻は UTC Unix ミリ秒。価格・出来高には USD を使う。下のリクエスト例の市場IDを差し替えると、同じ操作を別の市場でも試せる。

| 市場ID | 5分足（プール） | 集計価格・出来高・記事の対象 |
| --- | --- | --- |
| `orca-sol-usdc` | SolanaのOrca SOL/USDC | Solana |
| `orca-cbbtc-usdc` | SolanaのOrca cbBTC/USDC | Bitcoin |
| `uniswap-weth-usdc` | EthereumのUniswap v3 WETH/USDC | Ethereum |
| `orca-bonk-usdc` | SolanaのOrca BONK/USDC | Bonk |

BTC・ETHの5分足はラップ資産のUSD換算値であり、原資産の集計価格や取引所の指数とは異なる場合がある。トークンと相手通貨のアドレス、CoinGecko IDを照合できない足は使わない。市場ごとにキャッシュと訂正履歴を分ける。

| 操作 | リクエスト |
| --- | --- |
| 集計現物価格・24時間の集計出来高 | `GET /v1/markets/orca-sol-usdc/snapshot?quote=USD` |
| 現物と指定契約の先物指標 | `GET /v1/markets/orca-sol-usdc/snapshot?quote=USD&venue=pacifica` |
| Orcaの5分足 | `GET /v1/markets/orca-sol-usdc/bars?quote=USD&intervalMs=300000&from=1796516700000&to=1796517300000&knownThrough=1796517310000` |
| SOLに関連する公開記事 | `GET /v1/markets/orca-sol-usdc/materials?from=1796516700000&to=1796517000001&knownThrough=1796517000000` |
| 市場指標の短評 | `POST /v1/commentaries` |

足を取得する期間 `[from,to)` は5分境界で、1回最大1,000区間。サーバーは指定市場のネットワーク・プール・トークンアドレスを共通の[銘柄台帳](../extension/spot-series.js)から取得して照会する。現物価格・出来高の取得元と単位は各応答に含まれる。

`snapshot` の `venue` には `bulk`、`pacifica`、`phoenix`、`jupiter`、`gmtrade` を指定できる。省略時は現物のみを返す。指定時の `contract` に契約版、適用期間、現物プール、取引所の市場ID、建値、数量単位と倍率が入る。適用開始日は台帳で保証する期間の始点を表す。過去の約定への遡及適用はしない。[契約台帳](../extension/contract-registry.js)

取引所サイトとCoinGeckoの取引所レコードを照合し、個別ティッカーの基礎資産・建値・無期限契約を検証する。そのティッカーと `/derivatives` の市場・シンボル・指数が一意に一致し、取引所の公開約定も確認できる場合、各取得元の最終価格、単位、対象時刻と取得時刻を返す。`pricePerUnderlying` は原資産1単位あたりの値。PacificaのkBONKは1単位1,000 BONKで、価格を1,000で割り数量を1,000倍する。ドル建ての現物とUSDC建ての約定は別の単位で表示する。[CoinGecko API仕様](https://github.com/coingecko/coingecko-api-oas/blob/c48b4b2299bc74a4c9135438ddfb87aa968027e3/pro-api.json#L4872)・[Pacificaの契約仕様](https://docs.pacifica.fi/trading-on-pacifica/contract-specifications/market-specifications)・[Pacificaの単位を確認した記録](https://github.com/nemanull/arbitrage-observatory/blob/ea99d6df18a145a2fa906ce049f80e5484902e02/docs/profiles/pacifica/rest.md#L90)

同名市場・未掲載・契約版の境界・未確認の倍率には `gaps` を返す。JupiterのUSD元本、GMTradeのプール未指定やBTC・ETHの指数数量の桁が未確認の場合は、枚数換算を保留する。CoinGeckoの資金調達率は適用期間・単位を特定できないため、取得できた約定価格と別に欠損理由を示す。[GMTrade市場別の数量単位](../docs/gmtrade-history.md)

ローカルの足取得では、拡張が同一市場・同一区間の同時照会を `knownThrough=latest` の1回にまとめます。APIは取得時点で保持する版を返し、拡張は元の照会時刻ごとに利用可能な版・収録範囲を選びます。数値の `knownThrough` を指定したAPI呼び出しはサーバー側で同様に絞り込みます。

最初に取得した確定足には「終了時点に終値を利用できた」とする仮定と版を付ける。以降に観測した変化には実際の観測時刻を付け、`knownThrough` より後の版を除く。保持範囲は市場ごとにプロセス内の直近12,000足・各16版まで。動的プールの5分ごとの再照合でも、同じ対象の観測履歴は維持する。プロセス内で保持する市場IDは、`asset:銘柄` の別名を含め32件まで。上限では既存履歴を消さず、新しい市場IDの照会を HTTP 503（`market_capacity`）で拒否する。既存IDの再照合・更新は続けられ、初回探索の失敗は枠を消費しない。再起動すると観測履歴と保持枠は失われ、再取得した確定足は初回バックフィルの `assumed` 扱いとなる。

ニュースの見出しには、配信元が示すその版の更新日時か、サービスがその版を初めて観測した時刻を使う。再起動後も同じ条件で判定する。公開時刻が対象範囲でも当時の見出しを確認できない場合は `headline_version_unavailable` を返す。新着フィードをさかのぼれた範囲より古い期間には `archive_unverified` を付ける。取得上限または通信障害でページの途中までしか確認できた場合は、最古の取得記事と同じ時刻も未確認の範囲に含む。

同じ取得先・引数の実行中の照会をまとめ、snapshot は30秒、bars と materials は60秒間再利用する。これらはローカル側の再照会間隔。値の収録時刻、`coverage` と `gaps` で各区間の状態を確認する。再照会に失敗して前回値を返した場合は `freshness=stale` となり、元の取得時刻を維持する。前回値がなく制限を受けた場合は HTTP 429、取得障害は503、タイムアウトは504。キーや上流の生のエラー本文は応答に含めない。

### 短評

サーバー起動時に `COMMENTARY_ENABLED=1` と `OPENAI_API_KEY` を指定し、利用者が呼び出すと、許可された数値と時刻だけを `gpt-4.1-mini` に渡す。短評はキャッシュしない。アプリケーションは入出力をログに書き込まない。既定では無効。

```sh
curl -sS http://127.0.0.1:8787/v1/commentaries \
  -H 'Content-Type: application/json' \
  -d '{"market":"orca-sol-usdc","asOf":1796517002000,"metrics":{"spotReturnPct":"0.43","volumeVsMedianRatio":"1.16","baselineBarCount":12}}'
```

### 比較のAI解説（v2）

市場データや短評の設定とは独立している。既定は無効。個人利用では `.env` の `OPENAI_API_KEY` を設定し、ターミナルで次を実行する。

```sh
EXPLANATIONS_ENABLED=1 node --env-file=.env server/market-api.js
```

拡張のダッシュボードでローカル接続を許可し、ターミナルに表示されたペアリングコードを入力する。OpenAIのキーは入力しない。コードは対話端末で起動時に自動生成する。固定する場合や対話端末がない場合は `openssl rand -hex 16` などで作った推測困難なコードを `EXPLANATIONS_PAIRING_CODE` に設定する（空白を除く半角英数字・記号16〜128文字）。コードや `.env` を共有しない。個人用サーバーは同じPCのループバックだけで使い、1プロセスに限る。

| 操作 | 契約 |
| --- | --- |
| `POST /v2/pair` | JSON `{"code":"…"}` を照合し、`token`、`expiresAt`（UTC Unix ms）、`remaining`（`standard` と `detail` の残回数）を返す。セッションは1時間有効。サーバー再起動でも失効する |
| `GET /v2/quota` | 現在の `remaining` を返す。モデル呼び出しなし |
| `POST /v2/explanations` | `X-Request-Id` に毎回新しい UUID v4 を指定する。[許可された分類](../extension/explanation-contract.js)だけを含む4 KiB以下のJSONに対して `explanation` と `remaining` を返す |
| `POST /v2/unpair` | セッションを失効させ、処理中の応答待ちを打ち切る。すでに送信した情報は取り消せない |

ペアリング以外は `Authorization: Bearer <token>` を要求する。通常はサイズ差、計画差、市場比較、類似取引、休止再生の5問で `gpt-6.1-terra`（推論なし、15秒、出力上限400トークン）を使う。連敗後の詳細比較は別操作で `gpt-6.2-sol`（推論low、15秒、同600トークン）を使う。OpenAIのResponses APIには分類と固定の指示・スキーマだけを送る。結果は根拠との整合性を検証し、拒否、未完了、不整合は表示しない。モデルの切り替えと再試行は自動では行わない。

同じ端末の全セッションで1日（UTC）通常10回、詳細2回、同時1件を共有する。直近7日間の合計予算は10米ドル。[設計の通常料金](../docs/detail/ai-explanations.md)で、送信バイト数に余裕を加えた入力トークン見積もりと最大出力から事前予約し、応答の実トークン数で精算する。割引や税は含まない。通信中断などで費用不明の場合は予約を維持し、同じ要求IDを再送してもモデルを呼ばない。認証失敗は401、重複は409、枠・同時実行制限や上流の利用制限は429、無効・不正応答・接続失敗は503、時間切れは504。

CLIは `~/.perp-atlas/explanations-usage.json` に端末共通の利用枠名、要求IDのハッシュ、受付時刻、通常・詳細の区分、費用（百万分の1米ドル）だけを保存する。次の予約時に7日を過ぎた記録を除く。入出力や認証情報は保存しない。OpenAIへの要求は `store: false`。不正利用監視などの[OpenAI側の保持条件](https://developers.openai.com/api/docs/guides/your-data)が別途適用される。

### Cloudflare Workersでの比較解説（招待制）

2026年12月10日、`perp-atlas-explanations.perp-atlas.workers.dev` に配布用の比較解説APIを公開した。比較解説に加え、許諾と設定に応じて下記の専用経路も受け付ける。トップページや市場データ・短評の `/v1/` は404になる。拡張にはこのホストだけを追加し、[公開鍵から決まる拡張ID](../scripts/beta-identity.js)を固定する。拡張IDは認証情報ではない。各人の招待コードは個別に渡す。

1. 管理するPCで `npm ci` と `npx wrangler login` を実行する。対象のアカウントとサブドメインを確認する。プロジェクトのルートにある `.env` の `OPENAI_API_KEY` だけが必要。
2. 新しい利用者には `npm run worker -- invite beta01` のように重複しない管理用ラベルを指定する。本人のPCで `~/.perp-atlas/worker-invites/` を作る必要はない。管理者だけがこのディレクトリにある `.json` ファイル（権限0600）を保管する。上書きはしない。
3. 初回公開と招待・キーの更新には `npm run worker -- deploy` を使う。そのPCにある全招待ファイルから作った許可リストとAPIキーをWorkerのSecretsに設定する。別のPCから実行すると、そのPCにない招待は失効する。名前や元のコードはアップロードせず、ランダムな利用者IDとコードのSHA-256だけを登録する。招待が0件なら接続を停止する。**公開済みのコードだけを更新する場合は `npm run worker -- deploy-code` を使う。** 招待ファイルの読み込みやSecretsの再登録を行わず、[既存の設定を維持する](https://developers.cloudflare.com/workers/wrangler/commands/workers/)。
4. `npm run worker -- check beta01` で接続と解除を確認する。モデルは呼ばない。招待を失効させるには対象のファイルを `.json.disabled` に改名して再デプロイし、他に招待が残る場合、反映後に旧コード・旧セッションが401、他の利用者の照会が200になることを確認する。最後の招待なら発行・残枠照会・生成は503（`explanations_disabled`）。セッションの自己解除は残存中なら200、解除後は401になる。同じ人へ再発行する際は無効ファイルをそのままにして `npm run worker -- reissue LABEL` の後で `deploy` する。新コードだけが有効ファイルに現れ、利用者IDと利用枠は引き継がれる。設定が反映されるまで旧セッションが有効な場合がある。既存コードを再利用しない。
5. `npm run worker -- package` で `dist/perp-atlas-0.25.2-beta.zip` を作る。比較解説の利用者には当人専用ファイルの `code` の値だけをZIPと別に渡す。アカウントやホストを変える場合は [管理スクリプト](../scripts/worker.mjs) の接続先も変更し、ZIPを作り直す。

[Worker](worker/index.js) はSQLiteを使う単一のDurable Objectに認証と利用量の確認を集約する。拡張のセッションは1時間。認証失敗は送信元別に1分の区切りで8回まで。アプリケーションは送信元のIPやセッショントークンを平文で保存しない。上記の日次回数は招待ごと、7日間の10米ドルの予算は全員で共有する。リクエストを送る前に上限額を押さえ、結果が不明ならその額を残す。障害で処理が中断した場合、同時実行を防ぐロックは30秒で切れる。Workerの再起動後も利用量と有効なセッションは維持する。予算はアプリ側の推計であり、請求の保証ではない。

`npm run test:worker` は実モデルを使わず、Miniflare上のWorker、SQLite、ローカルAPI、ZIPとChromeでの表示を検証する。`npm run worker -- preview beta01` は作成済みの接続版ZIPと公開先で、接続、利用枠、送信前の確認画面、解除までを試す。解説の生成リクエストは遮断する。公開先での有料試験には専用の招待を用意する。`npm run worker -- live beta01` は合成例6件を送信し、`npm run worker -- browser beta01` は作成済みのZIPから合成したサイズ比較を1回送る。Chromeの権限ダイアログは試験で模擬する。

20人の集中・15市場分散と招待の失効・再発行、予算枯渇や障害からの復旧は、外部への接続なしで再試験できる。コマンド、取得元別の測定値、費用と切戻しは[ベータ負荷試験](../docs/detail/beta-load.md)を参照。

### Node.jsのサーバーを自前で公開する場合

この構成には専用のHTTPSホストとTLS終端用リバースプロキシを別途用意する。サーバー自体の待受は `127.0.0.1` のまま。専用プロセス1つを起動し、次の環境変数をサーバーだけに設定する。

- `EXPLANATIONS_ENABLED=1` と `OPENAI_API_KEY` でモデルを有効にする。
- `EXPLANATIONS_INVITES_FILE` はリポジトリ・配布物の外にある非公開JSONファイルの絶対パス。64 KiB以下の通常ファイルを所有者だけが読み書きできるようにする（`0600`）。シンボリックリンクは使えない。
- `EXPLANATIONS_EXTENSION_ORIGIN` に許可する `chrome-extension://` と32文字の拡張IDを連結した値を設定する。複数のIDはカンマで区切る。HTTPS版ZIPの固定IDを `chrome://extensions/` で確認する。ワイルドカードは使えない。

招待ファイルは `user`（利用者を識別するUUID v4）と `code`（英数字・ハイフン・アンダースコア32〜128文字）の組の配列。同じIDやコードの重複は不可。次は非公開のディレクトリに初回用の1件を作成する例。既存ファイルは上書きしない。

```sh
node --input-type=module -e '
  import { randomBytes, randomUUID } from "node:crypto";
  import { writeFileSync } from "node:fs";
  const invite = { user: randomUUID(), code: randomBytes(32).toString("base64url") };
  writeFileSync(process.env.EXPLANATIONS_INVITES_FILE, JSON.stringify([invite]), { flag: "wx", mode: 0o600 });
'
```

参加者ごとに新しい乱数を使い、該当するコードだけを本人に渡す。コード更新時は同じ `user` の `code` を差し替え、失効時は行を除く。ファイルは一時ファイルからの置き換えで更新する。各要求の認証時とモデル応答の返却前に再読込し、削除・変更された招待の既存セッションも失効させる。ファイル欠落・形式不正・権限不備は全員の接続を止める。個人用コードへの切り替えは行わない。各人の1日あたりの回数と同時1件の制限は再接続やコード変更後も引き継ぎ、7日間の予算は全員で共有する。台帳は `~/.perp-atlas/explanations-beta-usage.json` に分け、利用者の識別には `user` だけを使う。

プロキシが転送するのは上記の4つの `/v2/` ルートとそのプリフライトだけとする。転送先の `Host` は `127.0.0.1:8787`（変更した場合は指定ポート）にし、`Origin`、`Authorization`、`X-Request-Id` を保持する。自動再送、キャッシュ、本文・認証・クエリのログ出力を無効にし、接続元ごとのレート制限を設ける。招待制モードではサーバー側でも `/v1/` を拒否する。拡張の配布用ZIPは専用ホストを指定して `npm run package -- --explanation-origin=https://ai.example.org` で作る。実運用では例のホストを自分のHTTPSホストに置き換える。

### 検証

`node --test test/market-api.test.js` はループバックのHTTPサーバーを起動する。CoinGeckoおよびモデルからの応答には固定データを使い、版、欠損、同時要求、公開時点、キャッシュ失効後の障害を再現する。契約の詳細は [公開市場データと任意の短評のAPI](../docs/detail/market-api.md) に記載。

`node --test test/explanations-api.test.js` は固定応答で認証、全6ケースの契約、拒否・未完了、重複、利用枠、再起動後の精算状態、招待の更新・失効、複数人の同時予約を確認する。実モデルの評価は別途 `node --env-file=.env scripts/check-explanations-live.js` で行う。これは合成例6件をOpenAIへ送る**有料の開発者向け試験**で、拡張の取引履歴や通常利用の台帳は使わない。


## 招待版の選択足の記事照会

同じ招待版配布ホストの専用経路 `GET /news/v1/markets/{market}/materials` が、照合した銘柄の確定足1本の UTC 区間を受け付けます。端末から送るのは市場ID、開始時刻、終了時刻と記事専用コードです。取引やAI解説のデータを送信する処理はありません。上限は招待1件につき最初の照会から60秒で12回です。CoinGeckoでも利用制限が発生する場合があります。

運営者は `npm run worker -- news-invite LABEL` で記事専用の招待を作成します。ローカルの `~/.perp-atlas/news-invites/LABEL.json` は本人への提供用です。承認済みの配布先へのコード更新後、`npm run worker -- deploy-news-access` で有効な記事専用コードのハッシュ一覧を反映します。契約に応じて `NEWS_COINGECKO_PRO_API_KEY` または `NEWS_COINGECKO_DEMO_API_KEY` をこの操作の環境に設定します。市場データ用のキーはWorkerのシークレットに保持します。記事照会だけを運用する場合もこの設定を使用できます。

招待を失効させるには対象ファイルの拡張子を `.json.disabled` に変更して一覧を再反映します。`news-rotate LABEL` は有効なコードを更新し、`news-reissue LABEL` は失効済みの招待を再発行します。端末では分析画面の「記事コードを削除」から保存した記事用コードを取り除けます。

### 追加機能ごとの許可

ローカルサーバーおよび招待Workerの設定 `ASSISTANCE_FEATURES` は、追加機能のうち許可する名前をカンマで区切って指定する。候補は `direction,size,behavior,news,chat,pause`。未設定では全機能を無効にする。追加機能の `POST /v2/assistance` は個別の送信仕様を検証し、従来の比較解説は `POST /v2/explanations` を使う。配布済み環境で機能を有効にするには端末側でも機能別の許可と今回の送信確認が必要になる。[各機能の送信項目と費用上限](../docs/detail/ai-explanations.md)

## ファンダメンタル・出典とAI総合分析

検索操作ごとに、サーバーが選択銘柄と期間をニュースAPIに問い合わせる。Crypto Briefingでは原文リンク付きの英語記事を取得する。常時収集、記事履歴の蓄積、別の検索への結果の使い回しはしない。`FUNDAMENTALS_LICENSE` の `symbols` を省略するか `"*"` にすると全銘柄が対象になる。配信契約で対象が限られる場合は許諾銘柄の配列を指定する。未登録銘柄は現物プール検索（公開ベータ版ではCoinGecko、それ以外ではGeckoTerminal）で選択したコードを照合し、原資産のCoinGecko IDを一意に特定できた場合に記事を照会する。検索・AI生成は初期無効。**[検索と許諾の設定](fundamentals-collection.md)** を確認し、`npm ci` を実行して起動する。

### Cloudflare接続のベータ版

`npm run worker -- package` で作るZIPは接続先と拡張IDを固定し、インストール時にそのHTTPSホストへの接続権限を付ける。利用者は接続コードを入力しない。検索ボタンを押すまでファンダメンタルAPIには接続しない。

- 公開用の経路は `POST /v2/public/fundamentals/{search,quota,analyze}` のみ。新規検索ごとに拡張workerが生成する32バイトの乱数を、その操作だけのBearerとして使う。初回検索、続きのページ、残枠照会（空オブジェクト）、生成で同じ値を使い、拡張ストレージに保存しない。確認画面の入力ハッシュ、単回消費、最長5分の期限は共通。
- 接続元IPはCloudflareから取得し、UTC日付と組み合わせてサーバー秘密鍵でHMAC化する。同じIPの別操作は利用枠だけを共有する。IPは検索結果の所有権に使わず、平文で保存しない。IP変更やUTC日付変更時は再検索が必要。固定Originはユーザー認証にはならないため、検索・生成ともに上限を検査する。
- 公開用のゲートと配信取得は専用のDurable Objectインスタンスを使用する。比較解説・招待検索とは認証と予算を分離する。公開用のOpenAI枠は同じIPごとにUTC日次10回、全体の直近7日予算はマイクロ米ドル単位で指定。送信前に上限額を予約し、使用量が分かれば精算する。アプリ上の見積もりで、外部の請求額を保証しない。
- 管理者は既存のシークレットを維持して `npm run worker -- deploy-code` を実行する。CloudflareのSecretsに `OPENAI_API_KEY`、`CRYPTOBRIEFING_KEY`、CoinGeckoキー、`FUNDAMENTALS_PUBLIC_SALT`（32バイト以上の乱数をbase64url化）、`FUNDAMENTALS_PUBLIC_BUDGET_MICROS`（正の整数）、`FUNDAMENTALS_PUBLIC_LICENSE`（[設定項目](fundamentals-collection.md)に沿った `scope: "public"`・Crypto Briefing・AI用のJSON）を設定し、`FUNDAMENTALS_PUBLIC=1` で有効化する。個人用・招待用の設定は引き継がない。終了時は `FUNDAMENTALS_PUBLIC` を `0` に変更する。招待機能は影響を受けない。

### ローカル個人用

個人用の総合分析には、[3つのキー](fundamentals-collection.md#個人用の起動)を設定してターミナルで `npm run fundamentals` を実行する。記事検索とAI解説の接続コードは起動時に別々に発行する。標準の `extension/` を読み込んだChromeから `127.0.0.1:8787` に接続する。

通常起動で個別に設定する場合は以下を使う。

- `FUNDAMENTALS_EXTENSION_ORIGIN` に実際の `chrome-extension://` と拡張IDを連結したOriginを設定する。末尾のスラッシュは不要。接続元はループバックに限り、Node.jsの招待プロキシではこの経路を公開しない。
- `FUNDAMENTALS_PAIRING_CODE` は `openssl rand -hex 32` などで生成した専用の乱数を使う。32～128文字の英数字、ハイフン、アンダースコアを受け付ける。AI解説用のコードとは別に生成する。
- `FUNDAMENTALS_SEARCH=1` とローカル用の配信契約を設定して起動する。検索と解除にはOpenAIのキーは不要。照会回数・費用だけを `~/.perp-atlas/fundamentals-budget.db` に保存する。記事は確認用にメモリ内で最長5分だけ保持し、検索セッションとともにプロセス終了時に破棄する。
- AIの外部送信と派生物表示も許諾された場合だけ `FUNDAMENTALS_AI=1` と[比較のAI解説](#比較のai解説v2)の設定を併用する。検索とAI解説の両方のペアリングを拡張側で行う。

### 旧バージョン向けの招待Worker

検索だけの利用者には `npm run worker -- fundamentals-reader LABEL` で専用招待を作る。既存のAI解説の利用者には `npm run worker -- fundamentals-invite LABEL` で同じ管理ラベルのAI招待から利用者IDだけを引き継ぐ。検索コードは `~/.perp-atlas/fundamentals-invites/LABEL.json` の `code` を本人だけに渡す。

- `fundamentals-rotate LABEL` でコードを更新する。失効させる場合は該当ファイルを `.json.disabled` に改名し、再発行は `fundamentals-reissue LABEL` で行う。
- 管理PCで `npm run worker -- deploy-fundamentals-access` を実行すると、有効な全検索招待の利用者IDとSHA-256ハッシュがWorkerの `FUNDAMENTALS_INVITE_HASHES` に反映される。登録・更新・失効の都度反映が必要。配信契約、上流のAPIキー、機能の有効化はこのコマンドでは変更しない。
- 認証と短期の送信候補は `ExplanationGate`、検索時のAPI照会と予算管理は `FundamentalsCollection` が担当する。定期実行はなく、API照会には個人のコードやAIセッションを渡さない。運用開始前に各契約の保存・削除条件がSQLiteのバックアップを含む運用と両立することも確認する。

### API契約と費用

ローカル版・従来の招待版は許可した拡張Originの `POST /v2/fundamentals/{pair,search,analyze,unpair}` とプリフライトに限る。リクエストはUTF-8のJSONで最大4 KiB。検索コードで取得するBearerは最長1時間。利用者ごとに同時に有効な検索セッションは1つで、再発行・解除により送信候補も失効する。新規検索は利用者ごとに直近60秒で最大12回、契約の上限が低ければその回数まで。同じ検索の続きは、各ページのカーソルを1回だけ使って検索枠を消費せずに取得できる。

新規検索は丸めた時間範囲を毎回APIへ照会する。上流は配信元ごとのページサイズで最大5ページ取得し、完了した候補を1ページ最大50件で返す。取得時点の内容と配信元の更新日時による参考分析であり、過去の本文の完全再現は保証しない。送信候補は今回の取得から最長5分で失効し、続きのページと確認後の送信だけに使う。再検索への使い回しはしない。AIに送る際は同じ利用者のAI用Bearer、UUID v4の `X-Request-Id`、全ページ取得済みの送信候補、確認したモデル入力のハッシュが必要。既存の通常枠を1回分予約し、送信後の失敗・中断も使用回数に含める。再実行には再検索・再確認が必要。入力や応答の原文を利用台帳には記録しない。[時間範囲と送信項目の仕様](../docs/detail/fundamentals.md)

サーバーは送信前に全ページに対して記事の選択を再現する。必須記事の欠落、時刻の矛盾、欠測があれば費用予約前に拒否する。正確な約定時刻は端末だけに残す。

- `npm run test:fundamentals` で都度検索・ローカルAPI・招待Worker・拡張の回帰試験を実行する。実配信と実モデルには接続しない。
- `python3 docs/studies/verify-benzinga.py` は Alpaca の固定版の公開資料を照会する。`--live` は契約に従い `APCA_API_KEY_ID` と `APCA_API_SECRET_KEY` を環境に設定したうえで行う実配信の調査。検証対象は3銘柄で、最大50リクエスト。初版の検討用。AlpacaによるBenzinga配信の終了に伴い、現在のCrypto Briefingの受入には使わない。
- `npm run test:fundamentals-live -- --confirm-paid` は直近のBTCの確定5分足、Crypto Briefingの記事、CoinGeckoの履歴を実際に取得する。末尾に `--asset=ETH` などを追加して銘柄を指定できる。根拠がそろえばOpenAIに最大1回送信し、日本語の総合所見、参照記事の報告時刻、使用量に基づく推定費用を出す。記事の照会回数はローカルサーバーと共通。**OpenAIの費用は拡張の利用台帳・通常枠とは別に発生する。** 自動再送は行わない。
