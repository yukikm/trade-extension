# GMTradeの本番約定を読む

「取引レビュー」で取引所をGMTrade、データを「公開市場」にする。「公開口座（GMTrade）」を選んでウォレットの公開アドレスを入力し、「履歴を照会」を押す。拡張はGMTrade本番画面と同じインデクサーを、指定した所有者のみに絞って照会する。ウォレットの接続は不要。[GMTradeの取引画面](https://gmtrade.xyz/trade/SOL-USD)・[取引履歴の照会先](https://gmx-solana-sqd.squids.live/gmx-solana-base:prod/api/graphql)

初期表示の対象は決済済みの直近100建玉。イベントID順に100明細ずつさかのぼり、新規から最終決済までを建玉別にまとめる。「口座の全期間を照会」でインデクサーが返す末尾まで取得できる。取得範囲の途中から始まる建玉、状態が途切れた建玉には「履歴不完全」を表示する。開いた建玉では、約定PnL、費用別の参考換算、請求可能額とイベント明細を確認できる。「表示対象」を「約定イベント」に切り替えると個別イベントを新しい順に表示する。

「建玉アドレス（Solana RPC）」を選んだ場合は、そのアドレスに関連する取引をSolanaメインネットの公開RPCへ照会する。拡張では選んだ照会先の読み取り権限を初回に求める。

1. `getSignaturesForAddress` で建玉に関係する確定済み取引を新しい順に8件取得する。
2. 成功した署名を `getTransaction` の `encoding=json`、`commitment=finalized` で読む。legacy と v0 に対応し、v0 の lookup table は writable、readonly の順に解決する。
3. 指定した建玉の `TradeEvent` を表示する。「さらに古い履歴を取得」で続きを開ける。取得不能・失敗の件数も表示する。RPCの保持期間を超えた履歴の有無は判定できない。

オフラインでは「取引JSONを読み込む」から、同じRPC応答のJSON-RPCエンベロープ、resultオブジェクト、またはそれらの配列を読み込む。1ファイルの上限は16 MiB・2,000取引。取込用にオンチェーンの整数をJSONの小数へ変換する作業は不要。ファイルは端末内で処理し、実際のチェーンとの一致は確認しない。

### 取引レビューに保存する（v0.16.0）

照会・ファイル読込だけなら、取得したイベントはその画面のメモリ内に留まる。「取引レビューに取り込む」を押すと、表示中のページや絞り込みにかかわらず、読み込んだ全期間から新規・増減・最終決済がつながる建玉を端末に保存する。保有中や履歴が途切れた建玉は除く。複数の所有者を含むファイルは、1口座ずつに分けて読み込む。

建玉アドレスが再利用されても、開始時の注文・スロット・取引IDで区別する。同じ建玉を別の経路から取り込んでも二重計上しない。保存済みの明細と内容が矛盾する場合は取込を見送る。既にインデクサーやRPCで取得した建玉に同じ内容のファイルを取り込んでも、取得元の表示はインデクサーまたはRPCのまま残る。

同じスロットで決済して建て直すと、取引IDだけでは前後関係を判定できない。インデクサーではイベントID順、同じトランザクション内では命令順で照合する。RPC・取引JSONで同じ建玉アドレスの複数の署名が同じスロットにある場合は、順序を確認できないため該当する建玉の保存を見送る。

「口座」で「取引所履歴」を選び、決済日時を開くと、取得元、費用控除前の損益、費用別の参考換算と個別イベントを確認できる。純損益が未確定のため、勝率・連勝連敗・保有時間別の決済比較には使わない。[5社の取込範囲と保存の扱い](exchange-integration.md#v0160-5社の取引履歴と共通レビュー)

### 表示値の出典

Storeプログラム `Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo` がプログラム自身を呼んだ内部命令を調べる。公式SDKと同様に、イベント権限PDA（seed `__event_authority`、bump 255）、Anchorのイベントタグ、TradeEventの識別子を確認する。対応版は `15bedeb8be949184e248bd502a2d46b154176e0b`。トランザクションが失敗していれば、ロールバックされた内部命令を集計から外す。保存ファイルは利用者が提供したRPC記録として表示し、Explorerへのリンクで照合できる。[公式デコーダー](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/decode/src/decoder/decoder_impl/solana_decoder.rs#L429)・[成否の確認](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/sdk/src/client/transaction_history.rs#L56)

数量の変化は `after.size_in_tokens - before.size_in_tokens` の絶対値。元本はイベントの `size_in_usd`、PnLは取引所が処理した `pnl.pnl`。USDは20桁の固定小数で扱う。数量は指数トークンの最小単位で表示する。GMTrade公式インデクサーの `marketInfos` で `indexTokenMint = So1Zu7vPQQxrguzUehKAyVLpjcc769zxgBuDAsxTUMH` のSOL/USD市場を照合した。2026年12月9日に確認したWSOL-WSOL、WSOL-USDC、USDC-USDCの3プールは、市場トークンのIDで識別し、9桁のSOL数量とUSD/SOL価格も表示する。この3プールでは、履歴上で建玉の開始を確認できた場合に、同時期のSOL現物足を公開APIから追加取得できる。約定価格にも「USD / 指数トークン最小単位」の単位を付ける。売買方向と増減フラグ、数量、取引ID、スロットを照合し、途中の状態がつながらない箇所を表示する。[イベント構造](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/programs/store/src/events/trade/event.rs#L47)・[増減とPnLの設定](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/programs/store/src/events/trade/data.rs#L346)・[USDの桁数](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/programs/src/constants/mod.rs#L4)

注文手数料はプール分と受取人分を合計する。清算料・借入料はそれぞれのtotalを使う。各受取人分はすでにtotalの内訳に含まれる。支払資金調達料と、long/short各トークンの請求可能額は別々に表示する。USD換算はイベント時の該当トークンの最低オラクル価格を掛けた参考値。ビルダー料の精算や実際の請求・受取、ネットワーク費用は別の記録となるため、このビューでは約定PnLと個別費用を提示する。ウォレット残高と突合した最終純損益は未対応。[費用割り当て](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/programs/store/src/events/trade/data.rs#L174)・[ビルダー料の決済時期](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/sdk/src/client/order_completion.rs#L7)
