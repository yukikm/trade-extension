# 総合分析の記事検索

分析したいときに、選んだ銘柄と期間を [Alpaca News API](https://docs.alpaca.markets/us/reference/news-3) に問い合わせる。起動時・定期実行での記事収集、記事履歴の蓄積、検索結果の共有キャッシュは行わない。同じ条件でも新しい検索は毎回APIを照会する。[設計](../docs/detail/fundamentals.md)と[認証設定](README.md)も参照。

記事は検索時点で配信元が返す内容であり、過去時点の本文の再現を保証しない。`created_at` と `updated_at` は配信元の報告日時、`observedAt` は今回の取得日時。記事の更新日時で選択時点より後の内容を除き、参考分析として表示する。24時間分の事前収集は不要。

## 設定

ローカルは Node.js 22.13 以降で `npm ci` を実行する。上流の認証情報 `APCA_API_KEY_ID` と `APCA_API_SECRET_KEY` はサーバーの環境変数、またはWorkerのシークレットに置く。拡張やリポジトリには置かない。

検索とAI生成は初期無効。実際の利用範囲を確認した `FUNDAMENTALS_LICENSE` をJSON文字列で指定し、検索は `FUNDAMENTALS_SEARCH=1`、AIは別途 `FUNDAMENTALS_AI=1` で有効化する。認証情報・許諾・実配信・実モデルの確認は、自動テストの成功だけでは完了しない。

| 項目 | 意味 |
| --- | --- |
| `id`, `holder` | 契約参照番号と権利者名 |
| `scope` | 個人用は `local`、招待配布用は `invite` |
| `symbols` | 許諾銘柄の原資産ティッカー配列。`"*"` は全銘柄への照会を許すが、実際のAPI要求は選択銘柄だけ。省略時はBTC・ETH・SOL |
| `verifiedAt`, `expiresAt` | 利用開始と失効のUTCミリ秒。失効時刻は含まない |
| `rights` | 検索には `fetch`（取得）、`process`（処理）、`store`（同意までの一時保持）、`display`（原見出し・配信要旨・出典表示）が必要。検索結果を再利用する `cache` 権は不要 |
| AIに追加で必要な `rights` | `translate`、`derivatives`、`externalAI`、`retention`（翻訳・派生物表示・OpenAIへの送信・外部の保持条件） |
| `delayMs` | 配信遅延。0以上。取得できない末尾は未確認として扱う |
| `retentionMs` | 一時保持を許す期間。最低5分。記事の過去の更新日からではなく今回の取得から数える |
| `requestsPerDay`, `requestMicros`, `dailyMicros` | 上流の1日当たりの照会回数、1ページ当たりの最大料金、日次費用上限（マイクロ米ドル）。実際のページ照会ごとに予約する。7,200回分の最低枠は不要 |
| `searchLimit` | 利用者ごとの60秒間の新規検索回数。1以上、サーバー上限12。確認中の続きのページは加算しない |

## 1回の検索

1. 対象銘柄に `USD` を付け、丸めた25時間（日足48時間）の範囲を照会する。`1000PEPEUSD` と `PEPEUSD` は別銘柄。契約外は403 `asset_unlicensed`。
2. `sort=asc`、`limit=50`、`include_content=false` でページトークンをたどる。最大5ページ。繰り返すトークン、上限超過、途中の障害は503 `partial` とし、不完全な結果からAI生成しない。429では指定された再開時刻まで照会を止める。取消は取得中の通信と後続ページを止める。
3. Benzinga・対象タグ・原文URL・英語・主題を検証する。配信元更新日時を範囲と照合し、後日訂正された現在の本文を古い版に戻して扱わない。英語判定は固定版 `lande@1.0.10`、確率0.90以上。
4. `searchMode:'on_demand'`、`availabilityBasis:'reported'` を付ける。`coveredIntervals:[]` は過去の観測記録を持たないことを表す。全ページ取得の成功は、全報道の網羅や過去の完全性の証明ではない。

## 一時保持と保存先

確認画面で読んだ記事とAIへ送る記事を一致させるため、1操作の結果を最長5分だけ固定する。利用者・検索セッションに結び付け、他の検索や利用者には再利用しない。続きのページとAI送信は同じ操作の結果を使う。再検索はAPIを照会し直し、再生成には再確認を求める。

- ローカルの記事・検索セッションはメモリ内のSQLiteで保持し、期限・解除・終了で破棄する。`~/.perp-atlas/fundamentals-budget.db` には照会回数・費用・待機期限だけを保存する。
- 招待版の `FundamentalsCollection` はAPI照会と予算を担当する。定期実行はない。`ExplanationGate` が利用者別の一時結果を保持し、期限削除のalarmを維持する。保存条件にはこの短期記録と基盤のバックアップも含める。
- 旧方式の `fundamentals.db` と既存Durable Objectの記事履歴は検索に使わず、新しい記事を追記しない。移行で既存データを自動削除しないため、旧方式を運用していた場合の削除は既存の契約・運用に従って別途行う。
- `FUNDAMENTALS_DELETIONS` に削除対象の記事IDを十進文字列のJSON配列で指定すると、取得結果から除外する。設定・権限変更は以前の検索セッションと確認結果を失効させる。外部モデルへ送信済みの内容は取り消せない。

`node --test test/fundamentals-collection.test.js` はAPI契約・ページ取得・取消・上限の回帰テスト。実配信や実モデルの動作確認は含まない。
