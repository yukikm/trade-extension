# Perp Atlas for Chrome

**Look back before you trade.** Review your trades with AI and use CoinGecko spot data to see how your next setup would have performed after fees and slippage. Perp Atlas runs beside the chart on **BULK** and [four other Solana perp DEXs](#supported-exchanges).

**[Download Perp Atlas v0.39.2 beta for Chrome (.zip)](https://github.com/yukikm/trade-extension/releases/download/v0.39.2-beta/perp-atlas-0.39.2-beta.zip)** · [SHA-256](https://github.com/yukikm/trade-extension/releases/download/v0.39.2-beta/perp-atlas-0.39.2-beta-SHA256SUMS.txt) · [Release notes](https://github.com/yukikm/trade-extension/releases/tag/v0.39.2-beta)

## Local setup for judges

Use desktop Chrome with an internet connection. **No login, wallet, funds, API key or local server required.** Perp Atlas never signs transactions or places orders.

1. **Unzip the beta ZIP above.** Keep the extracted folder that directly contains `manifest.json`. GitHub’s **Code → Download ZIP** gives you the [source version](#run-from-source) instead.
2. **Load it in Chrome.** Paste `chrome://extensions` into the address bar. Turn on **Developer mode**, click **Load unpacked** and select that folder. Check that **Perp Atlas 0.39.2** is enabled.
3. **Open [BULK · SOL-USD](https://app.bulk.trade/trade/SOL-USD)**, the market in the demo. Press **Esc** if **Login to BULK** appears. Wait for **SOL** in the Perp Atlas panel. It opens on **Simulator**. Click **Move right** if it covers the chart.

**Auto review is on by default.** Selecting a market, candle or fill can send market data and news context to OpenAI. To opt out first, open **Extensions → Perp Atlas** on a non-exchange tab. Choose **Public market**, expand **AI review** and uncheck **Auto review**. [What gets sent](README.en.md#fundamentals-and-market-data)

![Perp Atlas beside the BULK SOL-USD chart, comparing a five-minute perpetual candle with the Orca spot move and showing the market review](docs/images/bulk-sol-candle-0392.png)

*BULK SOL-USD, December 15, 2026, 12:30–12:35 UTC. Price data by [CoinGecko](https://www.coingecko.com/). On-chain data provided by [GeckoTerminal](https://www.geckoterminal.com/).*

## Try the BULK demo

### When SOL jumped on BULK, did spot move too?

In the screenshot, the perpetual rose **0.89%** and Orca spot rose **1.13%**. Spot volume was **12.88×** the median of the previous 12 candles. Try the same check on any recent five-minute candle.

1. Click **Market** in Perp Atlas. Look for **CoinGecko** and **Related news**. With auto review on, wait for **Overview** under **AI review**.
2. Choose **5m** on BULK and click **Pick candle** in Perp Atlas. You have 30 seconds to click a closed candle with trading volume. Skip the rightmost candle while it’s forming.
3. Check the UTC interval and compare **Perp** with **Spot**. Scroll down and expand **Exchange and spot prices** to see both closing prices, volume and the pool name.
4. Scroll back up and click **Backtest this candle**. Compare **Average** and **Worst 10% avg.** for $1,000 and $500 positions held for 15 minutes. Open **Method and cost assumptions** to see how missing data affects the test.

### Would a different plan have helped?

The **Simulator** uses the current market, even after you inspect an older candle. Enter the example **in Perp Atlas** and leave BULK’s order form untouched.

1. Choose **Simulator → Manual**. Select **Long**, switch the size unit from **SOL** to **USD**, then enter `1000`. Leave **Entry price** on **Market**, **Take profit (%)** at `2` and **Stop loss (%)** at `1`.
2. Check **Your estimated P&L**. With the default costs, expect about **+$18.89** at the target and **−$11.09** at the stop. If the amounts look much larger, check that the unit is **USD**. Scroll to **How did it perform?** for the historical average and win rate.
3. Select **Test other conditions with AI** when it becomes available. Compare **Your plan** and **AI pick** on the same historical signals. Expand **Why AI chose this setup** and **Test details** to inspect the comparison.

| Manual plan and estimated exits | Comparison on later trades |
| --- | --- |
| ![A simulated $1,000 long with a 2% target and 1% stop, including estimated costs and 192 historical cases](docs/images/bulk-sol-simulator-0392.png) | ![Both plans lost money on 53 shared test trades despite the AI pick winning 56.6% of the time](docs/images/bulk-sol-comparison-0392.png) |

**Both plans lost money in this simulation.** The short won 56.6% of the time but lost $0.11 per trade on average after costs. The long lost $1.55 per trade.

**Why the counts differ.** The simulator found 192 cases for the long. AI chose a candidate using only the first 70% of the timeline. In the remaining 30%, both plans could be tested on 53 shared signals. Your sample and results will vary.

**Risk and costs.** The defaults assume a 0.035% fee and 0.02% slippage per side, with zero holding cost. Positions can overlap. Actual fills, liquidity and liquidation can change the outcome. [Simulation method and limits](README.en.md#estimate-an-order-before-placing-it) · On-chain data provided by [GeckoTerminal](https://www.geckoterminal.com/).

## Review your own trades

This part of the video requires trade history. You can skip it on a fresh installation.

- **Find a pattern.** Open **Trade History** on BULK, then **Review** in Perp Atlas. Choose **Analyze last N with AI** to review the latest 2–50 eligible trades across markets. Expand **Counts and date range** to check the sample. [How the review works](README.en.md#review-recent-trading-patterns)
- **Check one decision.** Click a dated fill. **Decision at the fill** uses earlier evidence. **What followed** shows later price moves and reports separately. [Review or import fills](README.en.md#import-history-into-trade-review)

Automatic history lookup can send your public address to the exchange or its data provider. Use **Review → Turn off auto view** to stop it. The group review sends aggregate counts to OpenAI. Account identifiers, individual fills and amounts stay out of that request. [Language and data settings](README.en.md#language-and-data)

## Supported exchanges

The demo uses **[BULK](https://app.bulk.trade/trade/SOL-USD)**. Perp Atlas also supports four other Solana perp DEXs. Each link opens SOL.

| Exchange | Price compared with spot |
| --- | --- |
| [Pacifica](https://app.pacifica.fi/trade/SOL) | Perpetual trade candles in USDC |
| [Phoenix Perp](https://www.phoenix.trade/SOL) | Finalized exchange candles in USDC |
| [Jupiter Perps](https://jup.ag/perps/long/SOL) | Pyth oracle prices in USD |
| [GMTrade](https://gmtrade.xyz/trade/SOL-USD) | Chart reference prices in USD |

BULK uses perpetual trade candles in USD. Oracle and chart prices cannot establish an execution price. [Market coverage](README.en.md#how-market-comparisons-work) · [History availability](README.en.md#when-review-is-unavailable)

## How CoinGecko API is used

- **Market context.** The [hosted service](server/fundamentals-collection.js) reads `/coins/{id}/market_chart/range` from [CoinGecko](https://www.coingecko.com/). It matches USD prices, market cap and volume by timestamp. The candle review uses observations available through the selected close and keeps later news separate.
- **Historical tests.** [GeckoTerminal](https://www.geckoterminal.com/) supplies pool candles through `/networks/solana/pools/{pool}/ohlcv/minute`. The [backtest](extension/candle-replay.js) matches five-minute spot direction and volume relative to the prior 12 candles, then uses exchange prices to estimate P&L. If there are too few matches, the Simulator can switch to scheduled entries. Check the rule shown above the results.

## How Solana is used

The extension compares BULK perpetual candles with spot candles from swaps in the [Orca SOL/USDC pool on Solana](https://www.geckoterminal.com/solana/pools/Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE) over the same UTC interval. The [pool registry](extension/spot-series.js) identifies the pool and token mints. You can verify the move against on-chain activity without connecting a wallet. Optional [order checks](README.en.md#check-one-submission-result) read finalized Solana transactions for Jupiter and GMTrade.

## What we built since December 1, 2026

Perp Atlas started on [December 8](https://github.com/yukikm/trade-extension/commit/c00b397) for [Long Tail · Trading & Financial Markets](https://superteam.fun/earn/listing/long-tail-trading-and-financial-markets-with-coingecko-data). Development during the hackathon included the [first Chrome extension](https://github.com/yukikm/trade-extension/commit/cc64fa7), all five exchange integrations, spot comparisons, trade reviews and the simulator.

## Setup and troubleshooting

- **Panel missing?** Reload BULK after installing. Click **Extensions → Perp Atlas** on the trading tab to reopen it. Drag a corner to resize. To change the language, open Perp Atlas on a non-exchange tab, use the language button and reload BULK.
- **Missing data?** If a review expires or reports are unavailable, click **Refresh**. If rate-limited, wait before retrying. For a candle with no usable trades, [pick another closed candle](README.en.md#inspect-a-candle-without-leaving-the-exchange).
- **Different comparison?** The AI test needs at least ten entry signals. **Local pick** indicates a local fallback. If the selected setup matches yours, it appears once. You can still check the target and stop without AI.
- **Finished testing?** Disable Perp Atlas at `chrome://extensions`. Removing it can erase saved plans and history.

## Run from source

In a [source checkout](https://github.com/yukikm/trade-extension/tree/v0.39.2-beta), select the [`extension/`](extension/) folder in **Load unpacked**. Public price checks work without a build. For hosted news and AI, use the beta ZIP above. Keep only one edition enabled.

For the optional local market API, copy [`.env.example`](.env.example) to `.env` in the repository root. Leave the keys blank for public data. Run `node --env-file=.env server/market-api.js` with Node.js 22.13 or later. The API listens on `http://127.0.0.1:8787`. [Local news and AI](server/README.md#personal-local-setup) require separate credentials. Keep those on the server and never commit `.env`.

[User guide](README.en.md) · [Build and verification](README.en.md#build-and-verify-a-release) · [Formal verification](verification/README.md)
