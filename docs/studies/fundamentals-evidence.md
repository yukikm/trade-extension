# Benzinga英語記事の取得と利用条件の確認記録

2026-12-13 UTC ｜ [設計書](../detail/fundamentals.md) ｜ 対象はBenzingaの英語記事1媒体、配信はAlpaca News API。

**2026-12-14更新**　[その場検索](../detail/fundamentals.md#2-apiへのその場検索)へ変更した。ローカルでCrypto Briefingの実記事、現物足とCoinGeckoの市場データをまとめてOpenAIへ送り、日本語の所見を確認した。招待配布は別途確認が必要。以下は初版の検討記録。現在は検索ごとに銘柄・期間をAPIへ問い合わせ、配信元の更新日時に基づいて参考分析する。過去の本文の完全再現は保証しない。

**判定　公式資料でAPIの存在・検索条件・暗号資産の応答例を確認。契約済み経路による取得と記事の利用許諾は未確認。** 通貨・確定足・過去取引での実データ機能は無効のままにする。公開仕様で確認した条件と、実配信や個別契約で確認する条件を以下に分けた。

## 確認できたこと

| 根拠 | 確認内容 | 設計への反映 |
| --- | --- | --- |
| [Alpaca公式OpenAPI 1.1](https://github.com/alpacahq/alpaca-mcp-server/blob/9daa38cc41d2327467b8dd83cceb06b457074cbc/src/alpaca_mcp_server/specs/market-data-api.json) の `/v1beta1/news`、[Go公式クライアント](https://github.com/alpacahq/alpaca-trade-api-go/blob/065b651c76632dfd002ba20974773a30db36efce/internal/generated/marketdata/api_news.go#L39-L83) | 銘柄、両端を含むRFC3339の開始・終了、更新順、1〜50件、ページトークン、本文除外。非リアルタイム時は終了時刻の既定値が15分前 | 開始・終了を明示。既定値と実際の配信遅延を区別し、記事が最後に出た時刻から収録完了を推定しない |
| [旧公式資料の実例](https://github.com/alpacahq/alpaca-docs/blob/2080c5e0efbbd812c48eef9209a7a9962de67d2a/content/market-data/news.md#L100-L141) | ID 24899683、Benzinga、2022-01-05 20:11:10作成、20:23:40更新。BTCUSD・SOLUSD・ETHUSDのタグを確認。見出しと要旨にETHの明示なし | ETHの記事としてタグだけで採用しない。20:15にはこの更新版は除外、20:30でも版の利用可能時刻に別途根拠が必要 |
| [記事型](https://github.com/alpacahq/alpaca-py/blob/c3e2503cdf17cae042ef362a84d4d65d94bf9e61/alpaca/data/models/news.py#L27-L53)・[旧REST例](https://github.com/alpacahq/alpaca-docs/blob/2080c5e0efbbd812c48eef9209a7a9962de67d2a/content/api-references/market-data-api/news-data/historical.md#L24-L65) | URLは任意。旧例には空の要旨もある。作成・更新時刻があっても、過去の全版や各版の配信開始時刻を保証する記述は見つからない | 版単位で初回観測を記録。根拠のない遡及採用、見出しだけのAI評価、原文URLの生成は禁止 |
| [Benzinga公式News API](https://github.com/Benzinga/benzinga-docs/blob/e2762108bcc68f6bb103a268566191af94aa81ab/openapi/news-api.spec.yml#L32-L139)・[削除通知](https://github.com/Benzinga/benzinga-docs/blob/e2762108bcc68f6bb103a268566191af94aa81ab/openapi/news-api.spec.yml#L241-L260) | 直契約向けにも日付・銘柄・更新差分・見出しと要旨・削除情報のAPIが存在する | Alpaca経由で同じ機能や権利が提供されるとは扱わない。自動切替や無断のスクレイピングはしない |
| [Benzingaの認証要件](https://github.com/Benzinga/benzinga-docs/blob/e2762108bcc68f6bb103a268566191af94aa81ab/api-reference/authentication.mdx#L6-L16)・[Alpaca公式JS](https://github.com/alpacahq/alpaca-trade-api-js/blob/62886f562a204c4657f4921734dabb16f38a90ed/src/market-data/apis/NewsApi.ts#L48-L104) | 直接取得は契約範囲に応じたBenzingaキー。Alpacaでは同社の認証が必要 | 製品はAlpaca用のサーバー資格だけを使用。拡張にAPIキーを入れない |

## 利用条件と判断の限界

- [旧公式資料](https://github.com/alpacahq/alpaca-docs/blob/2080c5e0efbbd812c48eef9209a7a9962de67d2a/content/market-data/news.md#L11-L42) の「2015年から」は当時の一般的な履歴提供。無料は期間限定βの記載。ウィジェットやセンチメント分析は用途例で、現在の料金表や第三者への再配信契約としては使えない。
- [公式MCPのニュース処理](https://github.com/alpacahq/alpaca-mcp-server/blob/9daa38cc41d2327467b8dd83cceb06b457074cbc/src/alpaca_mcp_server/tool_registry.py#L372-L381) では見出し・要旨等を外部テキストに分類。[同社の開示](https://github.com/alpacahq/alpaca-mcp-server/blob/9daa38cc41d2327467b8dd83cceb06b457074cbc/README.md#L575-L581) は第三者コンテンツの正確性・適時性・完全性等を保証していない。AI連携例やSDK・仕様ファイルのライセンスから、記事の外部LLM処理や翻訳物の表示権を推定しない。
- 公式OpenAPIの `info.termsOfService` が指す[契約文書](https://s3.amazonaws.com/files.alpaca.markets/disclosures/library/TermsAndConditions.pdf)と、両社の直接の規約・APIへの接続は今回の環境ではプロキシのCONNECT 403で遮断された。供給元からの認証エラーや記事0件を意味しない。実行環境に契約用キーの設定なし。適用される個別契約は確認できなかった。利用禁止とも利用許可済みとも断定しない。
- 契約窓口は[Alpaca](https://github.com/alpacahq/alpaca-mcp-server/blob/9daa38cc41d2327467b8dd83cceb06b457074cbc/README.md#L618-L620) と [Benzinga Licensing](https://github.com/Benzinga/benzinga-docs/blob/e2762108bcc68f6bb103a268566191af94aa81ab/introduction/welcome.mdx#L70-L74)。外部への問い合わせや契約変更は行っていない。

| 用途 | 本番で有効にする確認事項 | 未確認・不可の場合 |
| --- | --- | --- |
| 検索・収集 | ニュース契約、対象銘柄、利用形態、配信遅延、取得頻度と料金、機械処理、履歴範囲 | 当該契約での取得を開始しない |
| 保存 | 初回観測時刻、版・記事断片・ハッシュの保持、共有キャッシュの可否、保持期限と削除手順 | 永続保存と契約間の共有を止める。5分の一時保持も不可なら分析用の保存をしない |
| 表示 | 個人のローカル利用と招待ユーザーへの再配信を別々に確認。帰属、原文リンク、見出し・要旨と文字数上限、対象国・利用者数 | 許可のない配布先には該当データを一切返さない |
| 要約・翻訳 | 日英の派生テキスト作成、表示、保存、商用利用範囲 | AI要約を無効化。許諾済みの原文表示だけに限る |
| 外部AI | OpenAIへの転送、推論処理、処理国・ログ保持条件、再委託、学習利用の制限 | モデル送信を止める。ユーザーの同意で供給元の許諾を代替しない |

運営側は契約参照番号、確認日・有効期限、権利者、配布範囲、上記の許可項目、保持上限、削除期限、料金・回数上限を設定として管理する。欠落は無効。失効時は収集を止め、表示・送信待ちを破棄し、対象の保存データを契約条件に従って消去する。

## 検証の再現

[取得性の検証スクリプト](verify-benzinga.py) は製品から独立している。通常実行は固定版の公式資料を検査する。実配信を調べるモードはAlpacaの契約用キーが必要で、アプリの配布物には含めない。環境変数は `APCA_API_KEY_ID` と `APCA_API_SECRET_KEY`。資格情報をチャットやコマンド引数に書かない。

```sh
python3 docs/studies/verify-benzinga.py
python3 docs/studies/verify-benzinga.py --live
```

**実行結果**　公式例モードで上記の24899683のタグ・時刻と、株式記事24843171の要旨欠損を再現した。実配信モードは両キー未設定を検知して通信せず終了コード2。これとは別の認証情報なしの到達試験では、両社のAPIへのCONNECTを環境のプロキシが拒否した。

実配信モードは3銘柄別に2022-01-05、2024-01-11、実行15分前をそれぞれ終端とする24時間を降順で照会し、最後に3銘柄一括で直近60分を昇順で照会する。各最大5ページ、計最大50リクエスト。HTTPエラーはそこで中断。出力は集計だけで、記事の主題や実際の配信遅延の判定、改訂・削除の継続追跡は別の試験で行う。

## 実データの採用条件

1. BTCUSD・ETHUSD・SOLUSDごとに、直近と過去の複数日の取得結果を別々に記録。取得不能、対象外、0件を区別する。銘柄タグと本文の主題一致、要旨とURLの欠損、重複、ページ境界の欠落、版の根拠がある比率は分母を付ける。記事内容や認証情報は検証ログに残さない。
2. 同一IDの訂正前後で作成時刻と更新時刻をまたぐ開始・終了指定を比較。どの時刻で期間を絞るか、遡及訂正・削除・再掲載、銘柄タグが他通貨に変わる訂正と全タグ消失、旧版の有無、秒未満の精度を確認する。実際の到着遅延は同一記事を継続観測して計測する。単発照会の最終記事の古さから判定しない。
3. 提供を表明する銘柄・対象期間ごとに有効な版の採用例と、後続版の除外例が最低1件ずつ必要。採用件数が常に0、契約範囲外、遅延で最新足まで届かない場合は該当範囲を有効化しない。未観測の過去分の代替に最新記事を使わない。版証明が取れない契約では、許可された初回観測記録のある期間だけが対象になる。

## 2026-12-13 再レビューと検証結果

**結論　合成データを使った開発に着手可。実配信の有効化は保留。** 前回の3担当が各論点を再確認し、設計作業に参加していない別の担当が全体を再レビューした。再指摘への修正後、実装着手を阻む設計上の欠陥が残っていないことを全体担当が確認した。これは実サービスの許諾・品質の認定を含まない。

| 指摘 | 改訂した箇所 |
| --- | --- |
| 当時の版の裏付け | 設計2節。配信元証明とサーバーの継続観測を分離。未観測期間・契約外は有効化しない |
| 余分な時間枠・訂正・タグ消失 | 3節。全版・未確認時刻と欠測区間をTで絞り、旧タグの失効を反映。完全重複だけを最初の観測に統合 |
| 日足の先行記事 | 3節。日足の開始前24時間を追加し48時間を照会 |
| LLM判定と反証の保持 | 4節。記事別の方向仮説、端末の決定表、日英例を追加。先行記事の一部しか送れない場合は全体保留・無課金 |
| 検索権限・AI同意・口座連動 | 5〜6節。利用者単位の照合、原文プレビュー、通常枠と失敗時の扱い、切替時の失効 |
| 1分足・過去取引・単位 | 4節。試算足との分離、選び直し時の世代更新、持込資料の除外、USDとUSDCの換算条件 |

今回実行した検査と結果は以下のとおり。

- 公式例2件、模擬の個別9照会と3銘柄一括1照会、ナノ秒の境界、ページトークン反復、原文と認証情報の非出力を確認。
- [画面案](../detail/fundamentals-preview.html)をChromiumで確認。4幅（320、390、840、1200px）×4対象×5状態の80通りで表示幅・記事の出し分け・判定・参照先と外部通信ゼロを確認。静的画面のテストであり、製品での通信や画面遷移は未検証。
- [出力スキーマ](../detail/fundamentals-output.schema.json)に設計の正常例1件が適合。不正な記事数、未知ID、要約長、許可外フィールド等の異常例9件を棄却。意味の反転、重複、時間関係は製品側での追加検証が必要。
- 既存の関連12テストファイルで107件成功。新機能の実装と実モデルへの送信は実施していない。

```bash
node --test test/{candle-news,click-candle,click-market-expiry,click-market-overview,explanation-worker,news-timeline,live-chart,review-explanations,worker-usage,pretrade-explanations,market-api,explanations-api}.test.js
```
