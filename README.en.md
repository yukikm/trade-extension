# Perp Atlas for Chrome

Perp Atlas adds a pre-trade P&L panel to supported SOL, BTC and ETH perpetual markets on BULK, Pacifica, Phoenix Perp, Jupiter Perps and GMTrade. Its built-in dashboard lets you replay setups, review trades and compare outcomes with saved plans. You can use the extension without running a server or connecting a wallet.

[日本語の使い方](README.md)

## Install the extension

1. Unzip `perp-atlas-0.18.0.zip` into a folder you can keep. If you have the source code, use the `extension/` folder directly.
2. In desktop Chrome, open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the folder containing `manifest.json`. Pin **Perp Atlas** from Chrome’s Extensions menu for quick access.
4. Reload any exchange tabs you already had open.

To update an unpacked installation, keep the same folder path, replace its contents with the new version and click **Reload** on the extension card. Removing the extension can erase its local data.

## Try a replay

On a tab outside the supported exchanges, click the Perp Atlas toolbar icon. In the dashboard, set **Data** to **Replay** to use synthetic prices and fills. Select a candle, change the notional and compare the two sizes. **Save plan** stores a snapshot. **Trade review** includes win and loss streaks and a comparison of exit scenarios.

![Pre-trade analysis in the English extension using synthetic data](docs/images/english-analysis.png)

### Compare pause rules

In **Trade review**, open **Test safeguards on past trades**. Click a count to inspect the positions and the evidence for each decision. With the starting settings, 6 synthetic positions meet the daily limit and 10 meet the cooldown. Four overlap. Skipping those 12 positions avoids $18.89 in losses but gives up $19.71 in gains. Net P&L falls from +$4.79 to +$3.96. Totals use unrounded amounts.

The comparison uses all markets on the same account and subaccount to identify triggers. It holds later trades and decisions fixed. It does not change your orders or saved rules.

### Compare markets and sizes

In **Pre-trade analysis**, choose **Public market**, then select SOL, BTC or ETH under **Asset**. On BULK, Pacifica and Phoenix, expand **Exchange market metrics** and request the latest data. Each size uses the same order book independently. When there is enough visible depth, you see the average price and impact relative to the best quote. This snapshot excludes fees and later book changes and does not affect historical results.

BTC uses Orca cbBTC/USDC on Solana as its spot reference. ETH uses Uniswap v3 WETH/USDC on Ethereum. Wrapped assets may diverge from the index. Missing bars stay missing. Jupiter and GMTrade use the latest closed five-minute reference price for BTC and ETH. On Jupiter, use an explicit market such as [BTC with SOL collateral](https://jup.ag/perps/long/SOL-BTC) and check the selected market. Exchange chart picking, live safeguards, synthetic Replay and the local spot API support SOL only.

### Record what you did after a pause

On BULK, Pacifica or Jupiter, enable safeguards on SOL and choose **Record pauses in this tab**. Recording is off by default. Your Chrome profile keeps the last 100 paused clicks per exchange and account, including time, direction, displayed size, rule evidence and your answer. In **Public market** → **Trade review** → **Pause journal**, choose **Skipped**, **Reduced size** or **Continued**. Answers do not affect fills or P&L. **Delete this account’s pause journal** stops recording that account across tabs and keeps imported history, plans and rules. Deleting imported history does not clear the journal.

## Import history into Trade review

1. In the dashboard, select **Public market**, choose the exchange and open **Trade review**. Enter your public Solana address and choose **Load history**. For Phoenix, set the **Trader PDA index** as well. GMTrade also accepts a position address for Solana RPC lookup or a local transaction JSON file.
2. For BULK, choose **Verify fills and funding, then import into Trade review**. Pacifica saves verified fills and funding when loaded. For Phoenix, Jupiter and GMTrade, review the results, click **Import into Trade review**, then **View saved history**.
3. Under **Account**, select the source and subaccount. Filter by period, symbol and direction. Click a date to inspect the position. Repeat the lookup and import to refresh the history.

| Exchange | Which closes are saved |
| --- | --- |
| Phoenix | Select the last 100 closes or all loaded history when more than 100 are available. The extension requests fills across the selected PDA’s subaccounts and saves positions that reconcile with settlement totals. It assumes 1 USDC = 1 USD. |
| Jupiter | Only closes reconciled against the latest position for each position address qualify. Sizes are in USD. Borrow fees are separated from total fees and deducted once. |
| GMTrade | Each import must have one owner. Only positions with a continuous history from open to close qualify. Costs are estimates. The review shows gross P&L and omits net P&L, win rate and streaks. |

For these three exchanges, preview filters do not limit the import. Reimporting updates matching positions on this device and keeps other saved positions. The **Account** menu distinguishes **Exchange history** from **JSON**, even for the same public address. **Delete this account’s history** removes only the selected source, account and subaccount. There is no background sync.

## Explore a market, a trade or an open position

Click a market or a row in the exchange’s own interface, or use **Pick candle** to inspect the SOL chart. Perp Atlas changes the analysis in the same panel. If the panel covers a tab, use **Move right**. You can also switch between **Order**, **Market** and your last selected row in the panel.

| On the exchange | What appears in Perp Atlas |
| --- | --- |
| Select a closed SOL candle | [Exchange and spot prices, volume and imported fills](docs/images/click-candle.png) for that interval. |
| Click the current market name or switch markets | The latest closed five-minute price, 15-minute and one-hour changes, and the past hour’s range. Jupiter and GMTrade use oracle prices. When a single source and account match the market, verified net results include win rate and net P&L over up to 100 recent closes. |
| Open order or trade history and click a row | The prices, size and P&L the row identifies. **Position details** opens the matching imported trade, including split fills. For a verified single entry and exit, **Compare 15, 30 and 60 min exits** checks available historical candles on BULK or on SOL, BTC and ETH markets at Pacifica and Phoenix. |
| Open Positions and click a row | A snapshot of the selected position. Where available, see the distance from mark to liquidation. Type a hypothetical exit price or use **−1%** and **+1%** to change it without editing the exchange order. |
| Return to a supported order field | Your pre-trade estimate and the settings for that market. The first link to a size field requires your selection. |

The panel reads recognized rows, including their visible units. A row with missing or ambiguous information may have no estimate. Select a row again to refresh its snapshot. Price scenarios assume a full exit before fees, funding and slippage. Timed comparisons use the first five-minute candle opening at or after each target time and require a closed candle with positive volume. **Change** compares gross P&L with the original exit.

If you imported history before upgrading, open **Trade review** with **Data** set to **Public market** once. The extension builds a local lookup from your imported fills. It does not assume that the imported account is the wallet currently connected to the exchange. The comparison button requests public candles for the relevant market and UTC day. Trade IDs, position sizes and wallet addresses stay out of those requests.

| Market | History | Position |
| --- | --- | --- |
| ![Market snapshot](docs/images/click-market.png) | ![Exit comparison](docs/images/click-history.png) | ![Position scenario](docs/images/click-position.png) |

These examples use synthetic data.

## Inspect a candle without leaving the exchange

1. On a supported SOL chart, click **Pick candle** and select a closed, standard candlestick within 30 seconds. Press Esc to cancel. Ordinary chart clicks leave the panel alone.
2. Check the UTC interval and the exchange prices alongside CoinGecko (GeckoTerminal) spot prices for Orca SOL/USDC. Each move runs from open to close. **Close vs. spot** measures the closing price difference as a percentage of the spot close. Volume compares with the median of the preceding 12 equal intervals. Missing values appear as dashes.
3. When the exchange prices match and a single imported source and account match, see its first 12 execution legs in that interval. Fills exactly at the end belong to the next candle. A reversal has two legs. Where verified, net P&L covers every position fully closed in that candle, including those outside the 12 displayed legs. Direct Jupiter imports show USD sizes. Direct GMTrade imports omit net P&L.
4. Use **Pick another candle** to change the interval, or **Candle** to return after checking your order. **Backtest with order settings** carries the displayed side and notional into the dashboard. If the order changed, check **Order** again. **Backtest a candle** in the Order view goes straight to the dashboard after you pick a candle.

If the spot feed returns HTTP 429, wait a moment and click **Candle** to retry the same interval. You can still inspect imported fills when the exchange prices match.

Choose **Position details** on a closing leg or a matched exchange history row to open the full position in a new extension tab, even if it falls outside the last 100 closes. The one-use link expires after 60 seconds. It contains no wallet or trade IDs. Refreshing market data keeps the selected position. If you reload that tab or replace the imported account, select the trade again on the exchange.

## Estimate an order before placing it

1. Open a supported order screen, for example [BULK SOL-USD](https://app.bulk.trade/trade/SOL-USD). Look for the panel in the lower left. Click the extension icon to reopen it.
2. Match the unit to the exchange, click **Select order size field**, then click the exchange’s size input. On Jupiter, select the collateral **Amount** field instead. The extension reads the resulting position size shown on the order button.
3. Check the direction, size, price source and timestamp. Change the comparison size, exit prices or estimated costs to see how they affect P&L. **Backtest this size** opens the dashboard with the current settings.

![English order panel in a simulated BULK tab with synthetic prices](docs/images/english-panel.png)

Estimates depend on the price reference and cost assumptions. They cannot guarantee an execution price or account for every liquidation or liquidity constraint. Perp Atlas does not sign transactions or submit orders.

## Track BULK daily P&L and set a loss limit

On [BULK SOL-USD](https://app.bulk.trade/trade/SOL-USD), open **Daily P&L after downside** → **Set up BULK tracking and daily limit**. Enter the public address of your master account and a time zone. Either option below sends that address to BULK.

- **Track daily P&L only** applies the verified total to both downside estimates without pausing or recording order clicks. Saved plans retain the amount, source and observation time.
- To pause new positions and same-direction increases, enter a positive **Daily loss limit (USD)** and click **Enable in this tab**. A limit of 100 triggers at −100 USD and stays active until the next local midnight, even after a recovery. **Disable** stops tracking and safeguards in this tab. Re-enable them after a restart.

The daily total counts realized changes on reductions and closes, signed fees, rebates and funding when posted across the master account’s USD markets. It excludes open P&L, transfers, isolated accounts and subaccounts. History expires after at most 30 seconds. Incomplete records leave the total unavailable. Manual entries never trigger safeguards.

The pause applies only to verified SOL-sized entry actions in this tab. Opposite-side orders, reductions, exits, cancellations and unverified actions pass through. A separate cooldown after a loss can still apply if daily history is unavailable.

Switching accounts clears any manual fallback and invalidates the previous entry window. Deleting a saved account’s settings stops checks in every tab using that account. Updating a saved limit leaves tracking-only tabs in tracking mode.

## Track a BULK order and match its fills

1. Enable safeguards for the BULK master account and link the SOL size field. Perp Atlas records recognized clicks to open or add to a position, even when an estimate is unavailable. If you link the limit price field, it also saves the limit price at the time of the click. **Track daily P&L only** does not record clicks.
2. Open **Trade review** for BULK in public market mode. Enter the same address, choose **Load history**, then **Verify fills and funding, then import into Trade review**. If there are saved clicks for that account, the import also checks open and completed orders.
3. In **Saved plans**, check the full order ID against BULK before choosing **Confirm order ID**. A suggestion alone never links a trade. Use **Unlink order ID** to correct a choice.
4. Import again to refresh the status. The confirmed ID automatically groups split fills. If 1 SOL of a 2 SOL order fills before cancellation, the remaining 1 SOL is shown separately. Orders canceled without fills and rejected orders have no realized P&L.

The extension does not intercept submissions. Status reflects the last lookup. If the order feed is unavailable or the fills disagree, the ID stays saved and the comparison is withheld. Deleting the account’s imported history clears its order records and links.

## Language and data

The interface opens in English unless Chrome’s display language is Japanese. To switch, save any unfinished plan, click **English** or **日本語** at the top right of the dashboard, confirm and refresh existing exchange tabs. The choice is saved in that Chrome profile. Exchange controls, custom rule names and imported text keep their original language. The extension listing and toolbar tooltip follow Chrome’s own language.

Plans, rules and imported history stay in the browser. Replay and public-market plans are separate. Live prices use public data providers. Account lookups send the selected public address to the relevant data provider. The optional local API is only needed for additional market context and on-demand commentary.
