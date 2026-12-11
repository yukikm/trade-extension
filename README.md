# Perp Atlas for Chrome

Perp Atlasは、BULK・Pacifica・Phoenix Perp・Jupiter Perps・GMTradeのSOL・BTC・ETHの取引画面に、注文数量に応じた損益の試算を表示するデスクトップChrome拡張です。ダッシュボードでは合成データで取引を振り返り、サイズを変えた場合の結果を比較できます。

[通常版 v0.24.0 のZIPをダウンロード](./perp-atlas-0.24.0.zip?raw=true) · [SHA-256](./perp-atlas-0.24.0.zip.sha256?raw=true)

## Chromeにインストールする

1. 上のZIPをダウンロードし、保管用のフォルダーに展開します。
2. デスクトップ版Chromeで `chrome://extensions` を開き、右上の「デベロッパー モード」をオンにします。
3. 「パッケージ化されていない拡張機能を読み込む」を押し、展開した中の `manifest.json` があるフォルダーを選びます。拡張機能の一覧に「Perp Atlas」が表示されます。
4. 取引所以外のタブで、Chromeの拡張機能メニューから「Perp Atlas」を開きます。「リプレイ」を選ぶと、ウォレットを接続せずに合成データで試せます。

対応する取引所の注文画面を再読み込みすると、拡張のパネルが表示されます。拡張から注文・署名は行いません。取引所に接続した口座を使う通し検証は継続中です。

更新時は同じフォルダーの内容を新しいZIPの内容に入れ替え、`chrome://extensions` でPerp Atlasの再読み込みを押します。

## Install in desktop Chrome

Download and extract the regular ZIP above. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and select the folder containing `manifest.json`. From a tab outside the supported exchanges, open **Perp Atlas** in Chrome’s extensions menu and choose **Replay** to try the dashboard with synthetic data. Keep the extracted folder in place while using the extension.
