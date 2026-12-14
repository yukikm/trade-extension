# Perp Atlas for Chrome

Compare live spot and perpetual prices beside the exchange chart, estimate P&L before an order, and check saved plans against your own fills.

**Supported on these five exchanges only** — [BULK](https://app.bulk.trade/trade/SOL-USD) · [Pacifica](https://app.pacifica.fi/trade/SOL) · [Phoenix Perp](https://www.phoenix.trade/SOL) · [Jupiter Perps](https://jup.ag/perps/long/SOL) · [GMTrade](https://gmtrade.xyz/trade/SOL-USD)

## Local setup for judges

**[Download Perp Atlas v0.26.1 beta for Chrome (.zip)](https://github.com/yukikm/trade-extension/releases/download/v0.26.1-beta/perp-atlas-0.26.1-beta.zip)** · [SHA-256](https://github.com/yukikm/trade-extension/releases/download/v0.26.1-beta/perp-atlas-0.26.1-beta-SHA256SUMS.txt) · [Release notes](https://github.com/yukikm/trade-extension/releases/tag/v0.26.1-beta)

Use desktop Chrome with an internet connection. No wallet, funds, API key or local server required.

1. **Unzip the download.** Keep the extracted folder containing `manifest.json` on your computer.
2. **Load it in Chrome.** Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and select that folder. Check that **Perp Atlas 0.26.1** is enabled.
3. **Open [Jupiter Perps · SOL](https://jup.ag/perps/long/SOL).** Leave your wallet disconnected. Wait for SOL to appear in the Perp Atlas panel, then choose **Market → Market analysis**. Look for **Public market**, the UTC timestamp, **Close vs. spot** and **Relative spot volume**.
4. **Check a different candle.** Open **Show comparison chart** in the panel and select an earlier candle. Compare **Oracle change** with **Spot change** over the same five minutes.

The selected time and prices should update together. P&L estimates depend on your order size, exit levels and costs. Use your [exchange history](#review-your-own-trades) to check actual results.

![Perp Atlas on Jupiter Perps showing the SOL oracle close, spot comparison and relative volume with the wallet disconnected](docs/images/jupiter-panel-0261-en.png)

*Jupiter Perps on December 14, 2026. The Perp Atlas panel is on the left. Prices, volumes and timestamps will change.*

## Supported exchanges

Each link opens the SOL perpetual market. Coverage for other symbols depends on price history, contract units and the available spot pool.

| Exchange | Price shown for comparison | What to check |
| --- | --- | --- |
| [BULK](https://app.bulk.trade/trade/SOL-USD) | Perpetual trade candles in USD | Compare the perpetual close with the spot close. |
| [Pacifica](https://app.pacifica.fi/trade/SOL) | Perpetual trade candles in USDC | Compare percentage moves across USDC and USD quotes. |
| [Phoenix Perp](https://www.phoenix.trade/SOL) | Finalized exchange candles in USDC | Compare the exchange and spot returns over the same interval. |
| [Jupiter Perps](https://jup.ag/perps/long/SOL) | Pyth oracle prices in USD | Compare the oracle close with the spot pool. |
| [GMTrade](https://gmtrade.xyz/trade/SOL-USD) | Chart reference prices in USD | Check the reference price against spot. |

Oracle and chart reference prices cannot establish the price at which an order would fill.

![Pacifica SOL/USDC with the Perp Atlas comparison chart showing spot closes over the exchange candles](docs/images/pacifica-comparison-0261-en.png)

*Pacifica on December 14, 2026. For USDC markets the panel compares percentage moves and labels the difference as Return gap.*

## Review your own trades

Open **Review** on the exchange to see recent activity. For older trades, click the Perp Atlas icon on this GitHub tab, select **Data → Public market**, choose your exchange and open **Trade review → Look up history by public address**. Import the records you want to analyze. Select a closed position to inspect fills and fees. If you saved a plan before the trade, you can [match it to eligible fills](README.en.md#compare-a-plan-with-executions).

Plans and imported history stay in Chrome. Automatic activity is on by default. History lookups send your public address to the exchange or its data provider. Choose **Review → Turn off auto view** to stop automatic lookups. Perp Atlas does not sign transactions, submit orders or block them.

## How CoinGecko API is used

Perp Atlas aligns spot candles from [GeckoTerminal](https://www.geckoterminal.com/) with exchange candles and fill timestamps. Relative spot volume compares a candle with the median of the preceding 12 candles. The public beta also uses CoinGecko to look up spot pools for new tickers and retrieve market context for [on-demand news analysis](README.en.md#fundamentals-and-market-data).

[Data provided by CoinGecko](https://www.coingecko.com/)

## How Solana is used

The five integrations read public market and account data from Solana perpetual exchanges. For SOL, the Jupiter panel compares Pyth oracle prices with the Orca SOL/USDC pool on Solana. Optional checks can read public Solana transactions to verify Jupiter and GMTrade order submissions.

## Setup and troubleshooting

- **From source** — Run `git clone https://github.com/yukikm/trade-extension.git` and select the [extension/](extension/) folder in **Load unpacked**. The live price check works directly. The [published beta](https://github.com/yukikm/trade-extension/releases/tag/v0.26.1-beta) includes hosted news analysis. The source version uses the [optional local API](server/README.md) and [.env.example](.env.example) for that feature.
- **Panel missing** — Reload a supported trading page and click **Extensions → Perp Atlas** in Chrome. On other sites this opens the dashboard. To change the interface language, use the dashboard’s top-right language button, then reload the trading tab.
- **Market data missing** — Confirm the selected symbol and wait for the exchange to load. A dash indicates unavailable data. If you see HTTP 429, wait before trying again. Use **Back** and reopen **Market analysis** to reload the chart. Opening several markets in quick succession can hit the same rate limit.
- **Uninstall** — Remove Perp Atlas at `chrome://extensions`. Removing it can erase locally saved plans and history.

[Release source](https://github.com/yukikm/trade-extension/tree/92486f49be2a878958e2a8f0be6342dba46eeb75) · [User guide](README.en.md) · [Market data and calculations](README.en.md#how-market-comparisons-work) · [Build and verification](README.en.md#build-and-verify-a-release) · [Formal verification](verification/README.md)
