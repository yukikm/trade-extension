# Perp Atlas for Chrome

Click a trade in your history to see what supported or challenged the decision and what happened afterward. Open **Review** to [look for patterns across your last 50 trades](README.en.md#review-recent-trading-patterns). Perp Atlas shows the AI review, CoinGecko prices and relevant news beside the exchange chart.

**Supported on these five exchanges only** — [BULK](https://app.bulk.trade/trade/SOL-USD) · [Pacifica](https://app.pacifica.fi/trade/SOL) · [Phoenix Perp](https://www.phoenix.trade/SOL) · [Jupiter Perps](https://jup.ag/perps/long/SOL) · [GMTrade](https://gmtrade.xyz/trade/SOL-USD)

## Local setup for judges

**[Download Perp Atlas v0.39.2 beta for Chrome (.zip)](https://github.com/yukikm/trade-extension/releases/download/v0.39.2-beta/perp-atlas-0.39.2-beta.zip)** · [SHA-256](https://github.com/yukikm/trade-extension/releases/download/v0.39.2-beta/perp-atlas-0.39.2-beta-SHA256SUMS.txt) · [Release notes](https://github.com/yukikm/trade-extension/releases/tag/v0.39.2-beta)

Use desktop Chrome with an internet connection. No wallet, funds, API key or local server required.

**Auto review is on by default.** Selecting a market, closed candle or trade sends available market data and up to five Crypto Briefing headlines and summaries to OpenAI. Candle and trade reviews can also use topic categories and dates from up to 20 archived crypto.news articles. Trade reviews include side and action, with evidence from up to seven days before and after the fill. OpenAI receives no account, size, P&L or exact fill time. To read news and prices without AI, open the extension on this GitHub tab before your first selection and clear **Public market → AI review → Auto review**. [Data and usage limits](README.en.md#fundamentals-and-market-data)

1. **Unzip the download.** Keep the extracted folder containing `manifest.json` on your computer.
2. **Load it in Chrome.** Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and select that folder. Check that **Perp Atlas 0.39.2** is enabled.
3. **Open [Jupiter Perps · SOL](https://jup.ag/perps/long/SOL).** Leave your wallet disconnected. When SOL appears in the panel, choose **Market**. Look for **AI review**, **CoinGecko** and **Related news**. Prices and reports load automatically. The results stay on screen until you select something else or choose **Refresh**.
4. **Read the review.** The **Overview** appears automatically. Expand **Details** for price and volume, news context and risks. Both sections come from the same request. Opening or closing **Details** uses no additional allowance.
5. **Test a past setup.** Once the symbol and chart load, choose **Pick candle**. When the button turns orange and reads **Picking candle**, click a closed candle on the exchange chart within 30 seconds. Check the UTC interval and select **Backtest this candle**. Look for wins, average profit or loss after costs and the average of the worst 10% of results.

**Pick candle** stays visible after you make a selection. Use it to choose another candle, or open **Candle** to revisit the last result. To cancel, click **Picking candle** again or press Esc. [Candle selection guide](README.en.md#inspect-a-candle-without-leaving-the-exchange)

![SOL with an automatic overview, a collapsed Details section, market data and news](docs/images/market-0280-en.png)

*BULK, December 14, 2026. [View the expanded AI review](docs/images/market-0280-details-en.png). Select the report count to jump to Related news. Click a linked title to open the article in a new tab, or expand Summary in place. Expand Market details to compare the exchange and spot pool.*

Market and candle reviews cover the preceding seven days. An archived crypto.news article can inform a candle review only if its publication and latest edit both precede the close. Look for **Cited** beside the articles the review used. For past candles, **Following 7 days** lists later reports for reading only.

Open **[Simulator](README.en.md#estimate-an-order-before-placing-it)** and choose **Manual**. Select long or short, enter the quantity and check the target and stop. The entry price follows the market unless you type a price. The panel shows your estimated gain or loss after costs and how this plan fared in past markets. You can stop here.

Choose **Test other conditions with AI** to compare win rate and average P&L after costs on the same past market signals. If the alternative improved the result, the panel shows which settings changed and how much more it earned per trade. If AI picked your own setup, you see it once. Expand **Test details** to see how the comparison worked. Past results cannot predict your next trade.

No account setup or order link is required for the simulator. The public beta sends only comparison categories to OpenAI for this test. Amounts and account details stay on your device. These comparisons require no pairing code and have no usage cap. Perp Atlas never places an order.

Open **Plans** to save an estimate or [check P&L if you close a position](README.en.md#estimate-a-position-change). Show **Positions** on the exchange to fill in the side, size and average entry automatically when one position matches the selected market. With auto view on, [reminders](README.en.md#automatic-reminders) appear at the top of every panel tab after 5 trades in 5 minutes or 3 losing closes in 30 minutes for the selected market. They use existing activity on your device, make no extra requests and never block orders.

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

**Look for recurring patterns.** In **Review**, choose **Analyze last 50 with AI**. The button counts the latest 2 to 50 eligible trades across markets in that list. You can keep the SOL chart open while reviewing BTC and ETH trades together. One review covers what worked, what to improve and one question to check next time. Expand **Counts and date range** to see the evidence.

This review runs only on request. For on-screen history, the extension counts gains, losses and zero results on closes and reductions when the exchange explicitly labels realized P&L. It leaves fee treatment unknown. OpenAI receives aggregate counts without individual records, amounts or exact times. [How the sample is selected](README.en.md#review-recent-trading-patterns)

**Inspect one decision.**

1. **Select a fill.** Click a dated row in the exchange’s trade history or choose **Review** in Perp Atlas and select a row marked **View AI review**. Check the symbol, side, action and UTC time. If the time is unclear, [check how the panel resolves it](README.en.md#view-history-without-saving).
2. **Read the review.** **Decision at the fill** weighs market observations and reports dated before the trade. **What followed** compares the trade with later price moves and reports when available. Both come from one request. Expand **Decision details** to inspect market conditions, news and risks.
3. **Check the evidence.** Compare CoinGecko observations before and after the fill and open the linked reports. The price change measures the spot market. Your actual P&L appears separately when available. Choose **Back to trade history** for another fill.

**If Review is unavailable.** The panel temporarily disables **Review** when its only history source is a table with no readable trade times. GMTrade’s seven-column **Trades** layout has no time column. Its [automatic history lookup](README.en.md#when-review-is-unavailable) requires existing indexer access and a supported USDC-USDC pool. The tab becomes available again when the panel can load recent activity or read a dated fill.

For older trades or manual imports, click the Perp Atlas icon on this GitHub tab and select **Data → Public market → Trade review**. You can also use **Review → Full trade review** when available. [Import your history](README.en.md#import-history-into-trade-review) and select a position. Closed positions open **At close**. Choose **At open** to review the entry. You can also inspect fills and fees or [match a saved plan to eligible fills](README.en.md#compare-a-plan-with-executions).

Plans and imported history stay in Chrome. Automatic activity is on by default. History lookups send your public address to the exchange or its data provider. Choose **Review → Turn off auto view** to stop automatic lookups. Perp Atlas does not sign transactions, submit orders or block them.

## How CoinGecko API is used

The public beta requests [CoinGecko market data](https://www.coingecko.com/) and Crypto Briefing reports for the selected asset and time. **CoinGecko** shows price changes over 1 hour, 6 hours, 24 hours and 7 days when observations are available. Compare the change in daily volume with the price move. If coverage is sparse, the panel can also show headlines indexed by CoinGecko. These are for reading only. Perp Atlas also aligns spot candles from [GeckoTerminal](https://www.geckoterminal.com/) with exchange candles and fill timestamps. [How the review uses market data and news](README.en.md#fundamentals-and-market-data)

## How Solana is used

The five integrations read public market and account data from Solana perpetual exchanges. For SOL, the Jupiter panel compares Pyth oracle prices with the Orca SOL/USDC pool on Solana. Optional checks can read public Solana transactions to verify Jupiter and GMTrade order submissions.

## Setup and troubleshooting

**Move and resize the panel.** Drag the title bar to move the panel and a corner to change its width and height. The browser remembers your layout for each exchange. Double-click an empty part of the title bar to reset it. For keyboard control, focus the dots at the top left or the grip at the bottom right and use the arrow keys.

- **From source** — Run `git clone https://github.com/yukikm/trade-extension.git` and select the [extension/](extension/) folder in **Load unpacked**. The live price check works directly. The [published beta](https://github.com/yukikm/trade-extension/releases/tag/v0.39.2-beta) includes hosted news analysis. The source version uses the [optional local API](server/README.md#personal-local-setup) and [.env.example](.env.example) for that feature.
- **Panel missing** — Reload a supported trading page and click **Extensions → Perp Atlas** in Chrome. On other sites this opens the dashboard. To change the interface language, use the dashboard’s top-right language button, then reload the trading tab.
- **Missing prices or news** — Confirm the symbol and UTC time, then check the message in the affected section. Coverage varies by asset and date. If you see a rate limit, wait before choosing **Refresh**. With automatic reviews enabled, a fresh review uses another request.
- **Uninstall** — Remove Perp Atlas at `chrome://extensions`. Removing it can erase locally saved plans and history.

[Release source](https://github.com/yukikm/trade-extension/tree/v0.39.2-beta) · [User guide](README.en.md) · [Market data and calculations](README.en.md#how-market-comparisons-work) · [Build and verification](README.en.md#build-and-verify-a-release) · [Formal verification](verification/README.md)
