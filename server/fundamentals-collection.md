# 総合分析の記事検索

分析したいときに、選んだ銘柄と期間を [Crypto Briefing News API](https://cryptobriefing.com/api/docs/) に問い合わせる。起動時・定期実行での記事収集、記事履歴の蓄積、検索結果の共有キャッシュは行わない。同じ条件でも新しい検索は毎回APIを照会する。[設計](../docs/detail/fundamentals.md)と[認証設定](README.md)も参照。

記事は検索時点で配信元が返す内容であり、過去時点の本文の再現を保証しない。作成・更新日時は配信元の報告日時、`observedAt` は今回の取得日時。記事の更新日時で選択時点より後の内容を除き、参考分析として表示する。24時間分の事前収集は不要。

## Cloudflare接続のベータ版

利用者はChromeにベータ版ZIPを読み込み、公開市場で記事を検索する。APIキー・接続コード・ローカルサーバーは不要。[運用者向けの設定](README.md#cloudflare-public-beta)は個人用・招待用と分ける。

## 個人用の起動

Node.js 22.13以降で `npm ci` を済ませ、記事の個人利用・外部分析が可能な環境で、リポジトリ直下の `.env` に `CRYPTOBRIEFING_KEY`、`OPENAI_API_KEY`、`COINGECKO_API_KEY`（Pro用。明示名 `COINGECKO_PRO_API_KEY` またはDemo用 `COINGECKO_DEMO_API_KEY` も可）を置く。

1. ターミナルで `npm run fundamentals` を実行する。ローカルのポート8787を使う。起動だけでは外部照会もAI課金も発生しない。
2. `extension/` をChromeに読み込む。別のディレクトリや配布ビルドの場合は `FUNDAMENTALS_EXTENSION_ORIGIN=chrome-extension://拡張ID` を指定する。
3. 拡張の「公開市場」で「ファンダメンタル記事の検索」と「AI解説」にそれぞれの接続コードを入力する。銘柄・確定足・取引を選ぶと市場情報と関連記事を取得する。自動講評は初期設定でオン。選択時に市況と対象記事をOpenAIに送信し、通常枠1回で概要と詳細を生成する。ダッシュボードの「AIの講評」で初回の選択前にオフにできる。設定は全タブで共有され、再読み込み後も維持される。

このコマンドで検索、外部AI分析、AI解説が有効になる。招待版では使えない。接続コードは対話起動時に自動発行し、指定済みのコードは画面に出さない。`FUNDAMENTALS_LICENSE` があればその範囲を守る。未指定の場合はこのプロセス用の個人設定（有効期間30日、履歴30日、CoinGecko IDを照合できる全銘柄、1日200ページまで、追加の従量料金なしを想定）を使う。契約に別の制限や従量料金があれば下記項目で指定する。

## 個別設定

ローカルは Node.js 22.13 以降で `npm ci` を実行する。発行した `CRYPTOBRIEFING_KEY` はサーバーの環境変数、またはWorkerのシークレットに置く。拡張やリポジトリには置かない。

通常起動と招待版では検索とAI生成は初期無効。実際の利用範囲を確認した `FUNDAMENTALS_LICENSE` をJSON文字列で指定し、検索は `FUNDAMENTALS_SEARCH=1`、AIは別途 `FUNDAMENTALS_AI=1` で有効化する。市場集計を利用する場合は上記のCoinGeckoキーもサーバー側に設定する。招待Workerでは `NEWS_COINGECKO_*` と独立したシークレットを使う。

| 項目 | 意味 |
| --- | --- |
| `id`, `holder` | 契約参照番号と権利者名 |
| `scope` | 個人用は `local`、旧招待配布用は `invite`、コード入力不要のベータ版は `public` |
| `provider`, `historyDays` | Crypto Briefingは `provider:"cryptobriefing"`。`historyDays` は契約上さかのぼれる日数（Freeは30）。履歴上限より古い範囲は未取得として表示する |
| `coinIds` | 標準の現物定義にない銘柄のCoinGecko IDを `{"TICKER":"coin-id"}` で指定できる。未指定の銘柄は検索時に照合する |
| `symbols` | 許諾銘柄が限定される場合は原資産ティッカーの配列を指定する。省略時または `"*"` は全銘柄を対象とし、APIには選択銘柄だけを問い合わせる |
| `verifiedAt`, `expiresAt` | 利用開始と失効のUTCミリ秒。失効時刻は含まない |
| `rights` | 検索には `fetch`（取得）、`process`（処理）、`store`（同意までの一時保持）、`display`（原見出し・配信要旨・出典表示）が必要。検索結果を再利用する `cache` 権は不要 |
| AIに追加で必要な `rights` | `translate`、`derivatives`、`externalAI`、`retention`（翻訳・派生物表示・OpenAIへの送信・外部の保持条件） |
| `delayMs` | 配信遅延。0以上。取得できない末尾は未確認として扱う |
| `retentionMs` | 一時保持を許す期間。最低5分。記事の過去の更新日からではなく今回の取得から数える |
| `requestsPerDay`, `requestMicros`, `dailyMicros` | 上流の1日当たりの照会回数、1ページ当たりの最大料金、日次費用上限（マイクロ米ドル）。実際のページ照会ごとに予約する。7,200回分の最低枠は不要 |
| `searchLimit` | 利用者ごとの60秒間の新規検索回数。1以上、サーバー上限12。確認中の続きのページは加算しない |

## 1回の検索

サーバーは画面で選んだ銘柄のコードを受け取る。標準の現物定義にも `coinIds` にも登録がない場合、検索ごとに選択した銘柄コードで現物プールを検索する。公開ベータ版は[CoinGeckoのプール検索](https://docs.coingecko.com/reference/search-pools)を使い、サーバーのキーを対応するProまたは[Demo](https://docs.coingecko.com/demo/reference/search-pools)のホストにだけ送る。プール検索は不成立でも1回と数え、ニュースのページ照会とは別に、全体でUTC日次 `requestsPerDay` 回までとする。ローカル版・招待版では認証不要のGeckoTerminalを使う。取引時刻や口座はプール検索に送らない。チャートと[同じ照合処理](../extension/spot-series.js)で原資産のCoinGecko IDを一意に特定できなければ、記事を照会せず `asset_unresolved` を返す。倍率を含むコードはそのまま使い、同じコードに複数のIDがある場合やラップ資産のIDから原資産を特定できない場合は推測しない。

この照合で決まったプールは検索結果の `discoveredPool` に保持する。チャートの現物プールと異なるときはAI分析を保留する。現物足を取得できない場合も、一意に特定した銘柄の記事は閲覧できる。

銘柄・確定足・取引の講評では `reviewVersion:1` を指定する。配信元の履歴範囲内で、対象時刻の前後7日間を検索する。現在より先のデータは取得しない。

1. 記事と[CoinGeckoの市場履歴](https://docs.coingecko.com/reference/coins-id-market-chart-range)を同じ銘柄IDで並行して取得する。市場履歴は、切り上げたUTC時刻の172時間前から、その時刻または現在までの1時間ごとの値を1回で取得する。最後の確定足の終了時刻以前の価格を使い、時価総額・24時間出来高は同じ観測時刻の値だけを使う。前日分が欠けていても取得できた価格は表示する。市場履歴とCoinGeckoの補足記事は合計でUTC日次 `requestsPerDay` 回までとし、記事ページの予算と別に数える。
2. Crypto Briefing には `public_id=cg:…` とUTC日付の `from_date`・`to_date` を指定する。1ページ100件、最大5ページ。最初の100件で対象期間の5分の1も遡れない場合は、最初のページを保持し、残り4ページでその銘柄が主題の原文リンク付き記事に絞る。続きは末尾のIDを `after` に渡す。ページ上限で未取得の範囲は `page_limit` と表示用に区別する。反復カーソルや途中の通信障害時は、市場データと検証済みページの記事を保持し、取得が不完全なことを明示する。版が矛盾した記事は除く。配信元の認証失敗時はその記事をすべて破棄する。429では再開時刻まで待機する。
3. 銘柄のID・ティッカー・資産種別と英語を確認する。Crypto Briefing自身の記事には同社ドメインの原文リンクを付け、配信元に原文リンクのない公式発表やニュース要旨は出典とともに表示する。見出しと `short_context` のみを使い、全文を保存・送信しない。
    - 公開ベータでは、原文URLのない速報等を[Unchainedのサイトマップ](https://unchainedcrypto.com/sitemap_index.xml)、[Decrypt](https://decrypt.co/feed)、[Cointelegraph](https://cointelegraph.com/rss)、[The Block](https://www.theblock.co/rss.xml)、[crypto.news](https://crypto.news/feed/) の公開記事一覧と照合する。発行元へのリクエストは固定の一覧に限り、銘柄、見出し、記事ID、口座情報、検索日時、APIキーを送らない。公開一覧の照合用データだけを最長5分間メモリ内で共用し、利用者の検索結果は共用しない。
    - 見出し全体を正規化して照合する。Unchainedでは実在する記事パスの末尾と照合する。掲載日時またはサイトマップ更新日時が元記事の作成から前後3日以内で、かつ配信元の版の時刻を超えず、候補URLが1件に定まった場合のみ表示用の `originalUrl` を追加する。AI入力や重複の判定には使わない。一覧を取得できない場合や該当なしの場合も、取得済みの要旨はそのまま読める。
4. 配信元の報告日時、訂正日時、ストーリー更新日時のうち最新のものを使う。対象時刻までの7日間の報道から、講評に利用できる新しい順に最大5件を選ぶ。その後7日間の報道は別枠で閲覧でき、当時の講評には渡さない。片方の情報が取れない場合でも、取得できた根拠があれば講評できる。
5. 取引の講評には売買方向と新規・追加・縮小・決済の区分を含められる。口座や正確な約定日時、数量、損益はAIに送らない。
6. 前週の報道が指定時間の丸め方によっては0件になる場合、削除指定がなく、対象期間と予算が残るときに限り、Pro用ホストで[CoinGeckoのニュース](https://docs.coingecko.com/reference/news)を1ページ（最大20件）照会する。銘柄ID、掲載時刻、判明した更新時刻、媒体、URLを検証し、拡張で実際の対象時刻までに絞る。補足見出しは閲覧専用で、AIへの送信や根拠の件数には含めない。

7. 公開ベータはCrypto Briefingの検索可能な期間より古い部分に限り、[crypto.news](https://crypto.news/) の公開記事一覧をUTC日付の範囲で照会する。1ページ100件、最大8ページで、直近に取得した日付範囲の公開一覧だけをメモリ内で最長5分共有する。銘柄、取引、口座、選択した正確な時刻、APIキーは送らない。削除指定がある場合はこの取得を行わない。Workerで見出しの銘柄名またはティッカー、公開時刻、更新時刻、原文URLを確認する。拡張で対象時点との前後関係を確認し、前後7日間をそれぞれ最大20件まで分けて表示する。過去記事の見出しはAIへの入力に含めない。

旧形式の検索では `source=articles` を指定し、25時間（日足48時間）の範囲で1ページ25件を取得する。AI利用可能な検索で記事候補とCoinGeckoキーがある場合のみ市場履歴も照会する。

Crypto BriefingのFreeは個人・開発検証用。配布や外部AIへの送信は確認した利用範囲に応じて別に設定する。[API利用規約](https://newsapi.cryptobriefing.com/terms)

旧設定（`provider` 未指定または `alpaca`）は既存のAlpaca契約との互換用。`APCA_API_KEY_ID`・`APCA_API_SECRET_KEY` とBenzinga配信を前提とする。Alpacaの通常配信で確認した `fiscal.ai` の記事は対象外。

## 一時保持と保存先

画面で読んだ記事とAIへ送る記事を一致させるため、1操作の結果を最長5分だけ固定する。利用者・検索セッションに結び付け、他の検索や利用者には再利用しない。続きのページとAI送信は同じ操作の結果を使う。再検索ではAPIに照会し直す。

- ローカルの記事・検索セッションはメモリ内のSQLiteで保持し、期限・解除・終了で破棄する。`~/.perp-atlas/fundamentals-budget.db` には照会回数・費用・待機期限だけを保存する。
- Cloudflare版の `FundamentalsCollection` はAPI照会と予算を担当する。定期実行はない。`ExplanationGate` が利用者別の一時結果を保持し、期限削除のalarmを維持する。保存条件にはこの短期記録と基盤のバックアップも含める。
- 旧方式の `fundamentals.db` と既存Durable Objectの記事履歴は検索に使わず、新しい記事を追記しない。移行で既存データを自動削除しないため、旧方式を運用していた場合の削除は既存の契約・運用に従って別途行う。
- `FUNDAMENTALS_DELETIONS` に削除対象の記事IDを文字列のJSON配列で指定（Crypto BriefingはUUID、Alpacaは十進文字列）すると、取得結果から除外する。設定・権限変更は以前の検索セッションと確認結果を失効させる。外部モデルへ送信済みの内容は取り消せない。

`node --test test/fundamentals-collection.test.js` はAPI契約・ページ取得・取消・上限の回帰テスト。実配信や実モデルの動作確認は含まない。
