# GMTradeの本番約定を読む

「取引レビュー」で取引所をGMTrade、データを「公開市場」にする。建玉アドレスを入力して「履歴を照会」を押すと、Solanaメインネットの公開RPCへそのアドレスを送る。拡張では初回にこのホストの読み取り権限を求める。ウォレットの接続は不要。

1. `getSignaturesForAddress` で建玉に関係する確定済み取引を新しい順に8件取得する。
2. 成功した署名を `getTransaction` の `encoding=json`、`commitment=finalized` で読む。legacy と v0 に対応し、v0 の lookup table は writable、readonly の順に解決する。
3. 指定した建玉の `TradeEvent` を表示する。「さらに古い履歴を取得」で続きを開ける。取得不能・失敗の件数も表示する。RPCの保持期間を超えた履歴の有無は判定できない。

オフラインでは「取引JSONを読み込む」から、同じRPC応答のJSON-RPCエンベロープ、resultオブジェクト、またはそれらの配列を読み込む。1ファイルの上限は16 MiB・2,000取引。読み取ったイベントはその画面のメモリ内に保持する。取込用にオンチェーンの整数をJSONの小数へ変換する作業は不要。

### 表示値の出典

Storeプログラム `Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo` がプログラム自身を呼んだ内部命令を調べる。公式SDKと同様に、イベント権限PDA（seed `__event_authority`、bump 255）、Anchorのイベントタグ、TradeEventの識別子を確認する。対応版は `15bedeb8be949184e248bd502a2d46b154176e0b`。トランザクションが失敗していれば、ロールバックされた内部命令を集計から外す。保存ファイルは利用者が提供したRPC記録として表示し、Explorerへのリンクで照合できる。[公式デコーダー](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/decode/src/decoder/decoder_impl/solana_decoder.rs#L429)・[成否の確認](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/sdk/src/client/transaction_history.rs#L56)

数量の変化は `after.size_in_tokens - before.size_in_tokens` の絶対値。元本はイベントの `size_in_usd`、PnLは取引所が処理した `pnl.pnl`。USDは20桁の固定小数で扱う。市場トークンのアドレスから指数銘柄を推測せず、数量を指数トークンの最小単位で表示する。約定価格にも「USD / 指数トークン最小単位」の単位を付ける。売買方向と増減フラグ、数量、取引ID、スロットを照合し、途中の状態がつながらない箇所を表示する。[イベント構造](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/programs/store/src/events/trade/event.rs#L47)・[増減とPnLの設定](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/programs/store/src/events/trade/data.rs#L346)・[USDの桁数](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/programs/src/constants/mod.rs#L4)

注文手数料はプール分と受取人分を合計する。清算料・借入料はそれぞれのtotalを使う。各受取人分はすでにtotalの内訳に含まれる。支払資金調達料と、long/short各トークンの請求可能額は別々に表示する。USD換算はイベント時の該当トークンの最低オラクル価格を掛けた参考値。ビルダー料の精算や実際の請求・受取、ネットワーク費用は別の記録となるため、このビューでは約定PnLと個別費用を提示する。ウォレット残高と突合した最終純損益は未対応。[費用割り当て](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/programs/store/src/events/trade/data.rs#L174)・[ビルダー料の決済時期](https://github.com/gmsol-labs/gmx-solana/blob/15bedeb8be949184e248bd502a2d46b154176e0b/crates/sdk/src/client/order_completion.rs#L7)
