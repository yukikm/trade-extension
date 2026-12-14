# Perp Atlas for Chrome

Review the market now or at the time of a trade, estimate profit and loss before an order, and test your assumptions against past prices. Perp Atlas runs beside the exchange chart.

**Supported on these five exchanges only** — [BULK](https://app.bulk.trade/trade/SOL-USD) · [Pacifica](https://app.pacifica.fi/trade/SOL) · [Phoenix Perp](https://www.phoenix.trade/SOL) · [Jupiter Perps](https://jup.ag/perps/long/SOL) · [GMTrade](https://gmtrade.xyz/trade/SOL-USD)

## Local setup for judges

**[Download Perp Atlas v0.28.4 beta for Chrome (.zip)](https://github.com/yukikm/trade-extension/releases/download/v0.28.4-beta/perp-atlas-0.28.4-beta.zip)** · [SHA-256](https://github.com/yukikm/trade-extension/releases/download/v0.28.4-beta/perp-atlas-0.28.4-beta-SHA256SUMS.txt) · [Release notes](https://github.com/yukikm/trade-extension/releases/tag/v0.28.4-beta)

Use desktop Chrome with an internet connection. No wallet, funds, API key or local server required.

**Auto review is on by default.** Selecting a market, closed candle or trade sends available market data and up to five Crypto Briefing headlines and summaries to OpenAI. Candle reviews can also use topic categories and dates from up to 20 archived crypto.news articles. Trade reviews include side and action. Accounts, quantities, P&L and exact fill times stay local. To read news and prices without AI, open the extension on this GitHub tab before your first selection and clear **Public market → AI review → Auto review**. [Data and usage limits](README.en.md#fundamentals-and-market-data)

1. **Unzip the download.** Keep the extracted folder containing `manifest.json` on your computer.
2. **Load it in Chrome.** Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and select that folder. Check that **Perp Atlas 0.28.4** is enabled.
3. **Open [Jupiter Perps · SOL](https://jup.ag/perps/long/SOL).** Leave your wallet disconnected. When SOL appears in the panel, choose **Market**. Look for **AI review**, **CoinGecko** and **Related news**. Prices and reports load automatically. The results stay on screen until you select something else or choose **Refresh**.
4. **Read the review.** The **Overview** appears automatically. Expand **Details** for price and volume, news context and risks. Both sections come from the same request. Opening or closing **Details** uses no additional allowance.
5. **Test a past setup.** Choose **Pick candle**, then click an earlier closed candle on the exchange chart within 30 seconds. Check the UTC interval and select **Backtest this candle**. Look for wins, average profit or loss after costs and the average of the worst 10% of results.

![SOL with an automatic overview, a collapsed Details section, market data and news](docs/images/market-0280-en.png)

*BULK, December 14, 2026. [View the expanded AI review](docs/images/market-0280-details-en.png). Select the report count to jump to Related news. Click a linked title to open the article in a new tab, or expand Summary in place. Expand Market details to compare the exchange and spot pool.*

The review covers the seven days leading up to the selection. An archived crypto.news article can inform a candle review only if its publication and latest edit both precede the close. Look for **Cited** beside the articles the review used. For past candles and trades, **Following 7 days** shows later reports separately. These stay out of the review.

To test your own size, open **Order** and [link the size field](README.en.md#estimate-an-order-before-placing-it). Compare estimated P&L at your target and stop. Backtests use historical prices and assumed costs. They cannot predict your next result.

Working from this checkout? See the [local panel setup](README.en.md#use-the-local-panel).

## Supported exchanges

Each link opens the SOL perpetual market. After selecting a candle, expand **Exchange and spot prices** to compare the two series. Coverage for other symbols depends on price history, contract units and the available spot pool.

| Exchange | Price shown for comparison | What to check |
| --- | --- | --- |
| [BULK](https://app.bulk.trade/trade/SOL-USD) | Perpetual trade candles in USD | Compare the perpetual close with the spot close. |
| [Pacifica](https://app.pacifica.fi/trade/SOL) | Perpetual trade candles in USDC | Compare percentage moves across USDC and USD quotes. |
| [Phoenix Perp](https://www.phoenix.trade/SOL) | Finalized exchange candles in USDC | Compare the exchange and spot returns over the same interval. |
| [Jupiter Perps](https://jup.ag/perps/long/SOL) | Pyth oracle prices in USD | Compare the oracle close with the spot pool. |
| [GMTrade](https://gmtrade.xyz/trade/SOL-USD) | Chart reference prices in USD | Check the reference price against spot. |

Oracle and chart reference prices cannot establish the price at which an order would fill.

## Review your own trades

Choose a dated trade in **Review** or click a fill in the exchange’s history. Check the trade time and P&L when available. The same three sections now cover that asset at the time of the fill. If the panel cannot identify a fill time, select a dated row or import the history.

For older trades, click the Perp Atlas icon on this GitHub tab, select **Data → Public market**, choose your exchange and open **Trade review → Look up history by public address**. Import the records you want to analyze. Select a closed position to inspect fills and fees. In **Fundamentals and sources**, switch between **At open** and **At close**. If you saved a plan before the trade, you can [match it to eligible fills](README.en.md#compare-a-plan-with-executions).

Plans and imported history stay in Chrome. Automatic activity is on by default. History lookups send your public address to the exchange or its data provider. Choose **Review → Turn off auto view** to stop automatic lookups. Perp Atlas does not sign transactions, submit orders or block them.

## How CoinGecko API is used

The public beta requests [CoinGecko market data](https://www.coingecko.com/) and Crypto Briefing reports for the selected asset and time. **CoinGecko** shows price changes over 1 hour, 6 hours, 24 hours and 7 days when observations are available. Compare the change in daily volume with the price move. If coverage is sparse, the panel can also show headlines indexed by CoinGecko. These are for reading only. Perp Atlas also aligns spot candles from [GeckoTerminal](https://www.geckoterminal.com/) with exchange candles and fill timestamps. [How the review uses market data and news](README.en.md#fundamentals-and-market-data)

## How Solana is used

The five integrations read public market and account data from Solana perpetual exchanges. For SOL, the Jupiter panel compares Pyth oracle prices with the Orca SOL/USDC pool on Solana. Optional checks can read public Solana transactions to verify Jupiter and GMTrade order submissions.

## Setup and troubleshooting

**Move and resize the panel.** Drag the title bar to move the panel and a corner to change its width and height. The browser remembers your layout for each exchange. Double-click an empty part of the title bar to reset it. For keyboard control, focus the dots at the top left or the grip at the bottom right and use the arrow keys.

- **From source** — Run `git clone https://github.com/yukikm/trade-extension.git` and select the [extension/](extension/) folder in **Load unpacked**. The live price check works directly. The [published beta](https://github.com/yukikm/trade-extension/releases/tag/v0.28.4-beta) includes hosted news analysis. The source version uses the [optional local API](server/README.md#personal-local-setup) and [.env.example](.env.example) for that feature.
- **Panel missing** — Reload a supported trading page and click **Extensions → Perp Atlas** in Chrome. On other sites this opens the dashboard. To change the interface language, use the dashboard’s top-right language button, then reload the trading tab.
- **Missing prices or news** — Confirm the symbol and UTC time, then check the message in the affected section. Coverage varies by asset and date. If you see a rate limit, wait before choosing **Refresh**. With automatic reviews enabled, a fresh review uses another request.
- **Uninstall** — Remove Perp Atlas at `chrome://extensions`. Removing it can erase locally saved plans and history.

[Release source](https://github.com/yukikm/trade-extension/tree/v0.28.4-beta) · [User guide](README.en.md) · [Market data and calculations](README.en.md#how-market-comparisons-work) · [Build and verification](README.en.md#build-and-verify-a-release) · [Formal verification](verification/README.md)
