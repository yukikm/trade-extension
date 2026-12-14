# Perp Atlas for Chrome

Perp Atlas adds a pre-trade P&L panel to perpetual markets on BULK, Pacifica, Phoenix Perp, Jupiter Perps and GMTrade. Its built-in dashboard lets you replay setups, review trades and compare outcomes with saved plans. You can use the extension without running a server or connecting a wallet.

[日本語の使い方](README.md)

**[Download the public beta ZIP (v0.26.1)](https://github.com/yukikm/trade-extension/releases/download/v0.26.1-beta/perp-atlas-0.26.1-beta.zip)** · [Release notes and SHA-256](https://github.com/yukikm/trade-extension/releases/tag/v0.26.1-beta)

On all five exchanges, you can check order estimates, review trades, see saved plans, enter realized P&L and confirm AI requests in one panel. To upgrade an existing beta, replace the contents of its folder, reload the extension at `chrome://extensions` and refresh the trading page. Removing the extension can erase its local data.

**[Download the Chrome extension ZIP (v0.24.0)](https://github.com/yukikm/trade-extension/releases/download/v0.24.0/perp-atlas-0.24.0.zip)** · [Installation instructions](#install-the-extension) · [Release notes](https://github.com/yukikm/trade-extension/releases/tag/v0.24.0) · [Release source](https://github.com/yukikm/trade-extension/tree/ed0c853f18a5f745bac6ba5621f507eb88034cb1) · [SHA-256](https://github.com/yukikm/trade-extension/releases/download/v0.24.0/perp-atlas-0.24.0-SHA256SUMS-public.txt)

The beta follows the selected market on all five exchanges even when the URL stays the same. The published v0.24.0 download above predates automatic activity, history previews, order search from saved plans and the fixes for quote refresh, Japanese GMTrade forms and matching plans across tabs.

The current portable demo uses synthetic trades. A separate offline HTML can be prepared from actual executions after participant consent, market redistribution rights, a re-identification review and independent checks have been verified for that dataset. [Approved replay preparation](docs/detail/approved-replay.md)

## On the exchange

In the public beta, choose **Market → Market analysis** to see P&L, the gap to spot, relative volume and similar trades alongside the exchange chart and order form. [Show comparison chart](docs/images/jupiter-comparison-0261.png) overlays spot closes on Jupiter’s oracle candles. This example uses the Japanese UI on December 14, 2026, with no wallet connected.

![Jupiter SOL trading page with the Perp Atlas market analysis panel](docs/images/jupiter-panel-0261.png)

This is the [BULK SOL-USD trading page](https://app.bulk.trade/trade/SOL-USD) on December 10, 2026, with no wallet connected. BULK supplies the chart, order book and order form. Perp Atlas adds the green panel on the left. Select a five-minute candle to compare the perp and spot moves over the same interval.

![BULK SOL-USD chart and the Perp Atlas panel for a selected five-minute candle](docs/images/bulk-live-chart.png)

The light dashboard is a separate Perp Atlas view. Public market mode fetches public prices. The Replay walkthrough below uses synthetic prices and fills.


## Try v0.24.0 in three minutes

**[Download the offline demo HTML](https://github.com/yukikm/trade-extension/releases/download/v0.24.0/perp-atlas-0.24.0-demo.html)** · [Watch the English walkthrough](https://github.com/yukikm/trade-extension/releases/download/v0.24.0/perp-atlas-0.24.0-demo-en.mp4) · [日本語の操作動画](https://github.com/yukikm/trade-extension/releases/download/v0.24.0/perp-atlas-0.24.0-demo-ja.mp4)

Open the downloaded HTML file in desktop Chrome. It works offline without a wallet, server or extension. From a source checkout, run `npm start` with Node.js 22.13 or later and [open Replay](http://127.0.0.1:3000/dashboard.html?mode=demo). No API key or dependency installation is needed to run this local server.

1. Start on BULK and SOL. Choose **1. Select a candle** and press the left arrow once. Compare the spot and perp moves and relative volume at 23:50 UTC on December 7.
2. Choose **2. Review similar trades**. Nine of the 48 simulated positions were long trades with matching spot direction and volume category.
3. Choose **3. Compare sizes on similar setups** and change the comparison notional to **$400**. The same 2,150 market setups average −$2.68 at $1,000 and −$1.07 at $400. Open the P&L table to check the worst 10% and inspect the assumptions.

The nine trades come from a sample ledger. The 2,150 hypothetical entries come from a market replay with overlapping holding periods and fixed slippage. The five exchanges share synthetic prices for each asset. These examples cannot measure venue performance. The portable file blocks network connections, uses local explanation examples and saves plans separately from the extension.

In the extension’s public mode, CoinGecko’s GeckoTerminal supplies spot candles, including SOL and wrapped BTC pools on Solana. Perp Atlas matches those candles to exchange prices and the time of each trade. Signing and placing orders stay on the exchange.

[Recorded screens and pre-release verification](docs/detail/release-rehearsal.md)

## Fundamentals and market data

**Public beta v0.26.1** includes live fundamentals via Cloudflare. Select a market or candle and choose **Search English news**. No code, local server or API key is required. Comparison explanations still require an invitation. Run `npm run package:demo` to build the portable HTML. Replay uses fictional data and works offline without charges.

1. In **Replay → Pre-trade analysis**, open **Fundamentals and sources**. Use **+ Enter ticker** to try a new listing.
2. Select **At open → Search English news → Preview evidence for AI → Analyze this evidence**. Follow [F1] to the article or [M1] to the spot move. Use **Back to analysis** to return to the citation.
3. Repeat with **Candle** and **At close** to see why the verdict changes from Aligned to Divergent and Mixed. **Pending ETF example** keeps the summary and explains the uncertainty. **Partial coverage example** blocks submission because the record has gaps.

**Live fundamentals** Each search queries the news API for English articles matching the selected asset and time window. See the [Crypto Briefing search setup](server/fundamentals-collection.md). There is no background collection or reuse of previous search results. Articles are selected by publisher update dates; those dated during or after the candle provide background only. Historical analysis is a retrospective reference using content available now. A result is held for up to five minutes for that operation so the articles you confirm match the articles sent to AI.

The public beta lets you read articles without sending them to AI. The local edition requires a separate search code. A search discloses the asset and a rounded time window. For AI analysis, confirm the **English headlines, summaries and market metrics** before sending. The request excludes accounts, quantities, P&L and exact fill times. The public beta allows up to 10 analyses per IP address per UTC day, subject to a shared service budget. A failed verification never triggers an automatic retry. See the [design](docs/detail/fundamentals.md) and [server setup](server/README.md).

## Install the extension

1. For the hosted beta, unzip `perp-atlas-0.26.1-beta.zip`. For the local edition, unzip `perp-atlas-0.24.0.zip` into a folder you can keep. If you have the source code, use the `extension/` folder directly.
2. In desktop Chrome, open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the folder containing `manifest.json`. Pin **Perp Atlas** from Chrome’s Extensions menu for quick access.
4. Open the trading page for the market you want to review. The v0.26.1 extension also picks up tabs that are already open. For v0.24.0, reload those tabs.

To update an unpacked installation, keep the same folder path, replace its contents with the new version and click **Reload** on the extension card. Removing the extension can erase its local data.

## Try a replay

On a tab outside the supported exchanges, click the Perp Atlas toolbar icon. In the dashboard, set **Data** to **Replay** to use synthetic prices and fills. Select a candle, change the notional and compare the two sizes. **Save plan** stores a snapshot. **Trade review** includes win and loss streaks and a comparison of exit scenarios.

![Pre-trade analysis in the English extension using synthetic data](docs/images/english-analysis.png)

### Optional explanations

Choose a question below the relevant table. Pre-trade analysis compares sizes, spot and perp moves, and simulated versus imported results. Trade review covers take-profit and stop-loss plan gaps, hypothetical pauses, and losses after a losing streak. The detailed comparison needs at least ten losing positions in each group. Replay uses offline examples.

For comparison explanations in the Cloudflare beta, open **Public market → AI explanations**, enter your invitation code, choose **Connect** and grant access to `perp-atlas-explanations.perp-atlas.workers.dev`. Sessions last one hour. No local server or API key is needed. Chrome keeps the two editions’ data separately. Disable the other edition and reload exchange tabs to avoid duplicate panels.

For the local edition, set `OPENAI_API_KEY` in the server's `.env` and run `EXPLANATIONS_ENABLED=1 node --env-file=.env server/market-api.js`. Under **Public market**, open **AI explanations**, enter the pairing code from the terminal and grant host access. Keep the API key on the server. The spot source can stay on GeckoTerminal.

Open the question to review the classifications on your device. Choose **Check remaining allowance** to send this connection’s authorization to the explanation server and see how many requests you have left. Check each applicable consent box and choose **Generate this explanation** to send once. OpenAI selects a comparison and evidence. The extension inserts amounts locally. Account identifiers, orders, raw fills and notes stay out of the request. Changes cancel pending requests. Orders, safeguards and saved plans work independently of AI.

### Estimates in v0.22

- Open **Estimate a reduction, close or reversal** on the dashboard or exchange panel. Enter the held side, quantity and average cost. The calculator separates realized P&L after the closing fee from new exposure and its opening fee. It excludes earlier costs, funding and borrowing. No orders are placed.
  Scripts on the exchange page may be able to read keystrokes in the panel. Use the extension dashboard to keep position inputs separate from the exchange page. Refreshing the same market there preserves the quantity and average cost you entered. Changing the asset, exchange or data source clears them.
- Link the native size field and choose **Track in this tab** under **Positions and open orders**. The panel calculates the current and comparison sizes independently using the market lot rules. Both columns show the cost basis and net P&L of the closing portion, plus the added exposure and its fee. When an exit is unknown, the panel shows the known amounts. Bracket exits have separate conditional totals. Saved plans preserve both calculations and their assumptions.
- In **Replay**, expand **Reprice with depth or compare order receipts**. The example uses synthetic books and marks. Both sizes need sufficient entry depth and, for a normal exit, sufficient closing depth. Trading fees and carry apply. If the mark reaches the chosen adverse move, the model realizes that loss. Actual liquidation rules vary. Minimum sample, maximum missing share and period gap are editable example thresholds. Save with this section open to retain the model results and settings. In live mode, the same panel can match imported terminal market orders, closing fills and final USD cost statements. [File format](docs/detail/execution-evidence.md)
- For public BULK, Pacifica and Phoenix data, load a [local historical book and mark file](docs/detail/execution-evidence.md). The source is user-declared. Jupiter and GMTrade provide reference prices for hypothetical exit comparisons, with no claim that the trade could fill there. The GMTrade comparison uses up to 1,000 recent candles and the preceding closed five-minute price for BTC and ETH entries.
- For eligible manually saved plans, use **Find in exchange history**. For later Pacifica fills, choose **Update saved order status with Pacifica**. For recorded order clicks in **Saved plans**, register the Pacifica order ID, Phoenix fill ID (slot/slotIndex/eventIndex), Jupiter fill transaction ID or GMTrade order address. The extension rechecks that reference at each import. You can also link a specific entry in Trade review. BULK can match an existing order response to an imported order ID. An order click alone never creates a plan. With a one-shot check, the existing plan records the activation time when its result is verified.

### Compare pause rules

In **Trade review**, open **Test safeguards on past trades**. Click a count to inspect the positions and the evidence for each decision. With the starting settings, 6 synthetic positions meet the daily limit and 10 meet the cooldown. Four overlap. Skipping those 12 positions avoids $18.89 in losses but gives up $19.71 in gains. Net P&L falls from +$4.79 to +$3.96. Totals use unrounded amounts.

The comparison uses all markets on the same account and subaccount to identify triggers. It holds later trades and decisions fixed. It does not change your orders or saved rules.

### Compare markets and sizes

In **Pre-trade analysis**, choose **Public market**, then select an **Asset** or choose **+ Enter ticker** and enter the exchange symbol. On BULK, Pacifica and Phoenix, expand **Exchange market metrics** and request the latest data. Each size uses the same order book independently. When there is enough visible depth, you see the average price and impact relative to the best quote. This snapshot excludes fees and later book changes and does not affect historical results.

BTC uses Orca cbBTC/USDC on Solana as its spot reference. ETH uses Uniswap v3 WETH/USDC on Ethereum. Wrapped assets may diverge from the index. Missing bars stay missing. Jupiter and GMTrade use the latest closed five-minute reference price for BTC and ETH. On Jupiter, use an explicit market such as [BTC with SOL collateral](https://jup.ag/perps/long/SOL-BTC) and check the selected market. Symbols can contain up to 32 letters and digits with internal dots, underscores or hyphens. At least one letter is required. Keep multipliers intact. For an unregistered pool the app searches GeckoTerminal by ticker and verifies token identities before using prices.

**Replay safeguards on the confirmation-time ledger.** For an existing BULK order record, select the account in Trade review. Inspect the account-wide receipts, closes, local day and rules that were recorded at the click and still valid at submission. The matching accepted exchange response supplies the order ID and the time of its original post. Test the original settings or different thresholds against the same evidence. Later corrections update the outcome of attributed fills. Unallocated adds, older plans, click-only records and unverified confirmation routes show their hold reason. Simulated losses avoided and gains forgone are displayed separately from self-reported actions.

### Review the pause journal

Perp Atlas lets all orders through on all five exchanges in this build. No new pause entries or automatic plans are created from order clicks. Choose **Save plan** to keep an estimate.

In tests with synthetic orders and a test freshness limit, **Record pauses in this tab** logs paused clicks. Recording is off by default. Your Chrome profile keeps the last 100 paused clicks per exchange and account, including time, direction, displayed size, rule evidence and your answer. In **Public market** → **Trade review** → **Pause journal**, choose **Skipped**, **Reduced size** or **Continued**. Answers do not affect fills or P&L. **Delete this account’s pause journal** stops recording that account across tabs and keeps imported history, plans and rules. Deleting imported history does not clear the journal.

## View history without saving (v0.25.0 release candidate)

**Enable the extension and open your usual trading page.** This also works on already open trading tabs for BULK, Pacifica, Phoenix, Jupiter Perps and GMTrade. You can skip field linking, address entry and file selection.

**New listings appear automatically.** The extension reads the selected market, trading URL and instrument column in the exchange history. Screen reading requires no maintained list of coins. Contract multipliers matter, so 1000PEPE and PEPE remain separate. On Jupiter, the collateral can differ from the position asset. If the page does not identify one selected market, each visible record carries its own ticker.

- The order panel shows the latest activity with details under **Review**. Other markets open directly in **Review**. You can select new listings in Replay and public mode. Each live feature checks its required evidence, including order units, contract identity and price history.
- When the connected account and instrument match, the extension fetches recent activity from the exchange. Account checks use standard trading URLs without a query string or fragment. They cover BULK standard accounts, Pacifica in English, Phoenix in English (Cross, PDA 0, subaccount 0), Jupiter Perps and verified GMTrade USDC-USDC pools. BULK and Phoenix return closed positions.
- If the account or instrument cannot be verified, or the API has no matching records, the extension can show identifiable rows from the visible history table, labelled **Account unverified**. It skips order books, public prints, unfilled orders and hidden rows. A missing table, unfamiliar layout or ambiguous ticker can prevent display.
- While visible, the panel checks about every four seconds and reuses results for about 90 seconds. It shows up to 20 records from the first page of each API or the visible table. Automatic activity is temporary. Statistics and plan matching use separately imported history.
- Account lookups send the connected public address to the exchange API. The GMTrade history indexer is used only if access was already granted. Automatic activity never requests a signature or additional permission. Choose **Review** → **Turn off auto view** to disable it across tabs.

**To look up a different account or older activity**, choose **Public market** → **Trade review** → **Look up history by public address**. Enter the address and choose **View history without saving**. Phoenix also requires the trader PDA index. Use **Import from file** for an existing JSON file.

To compare a trade with your original plan on Pacifica, Phoenix, Jupiter or GMTrade, link the size field and, for a limit order, the limit price. Choose **Track in this tab** under positions and open orders. Check the account and direction, then choose **Save plan** before submitting. Saving is optional. Fills alone cannot recover the original plan.

Open **Saved plans** → **Find in exchange history** for eligible opening or increase plans. Select the order or fill and confirm. The extension reads the history again before saving its ID and supporting details to the plan. When the units cannot be compared, as with Jupiter’s rounded display size, the ID is for reference only. For a separate submission check on Jupiter or GMTrade, enter the public transaction link in the saved plan and allow the Solana RPC lookup. For BULK, compare the opening fills in Trade review.

Historical pool quotes and margin requirements missing from trade history require separate evidence for those optional replays.

## Check one submission result

1. For the four venues above, verify the account, direction and linked fields. Use a standard opening order or increase with no outstanding orders. Expand **Automatic submission check**. For Jupiter, enter the exact USD order notional. Collateral and rounded token sizes cannot substitute for it.
2. Choose **Save plan and check next submission**. Jupiter and GMTrade require Solana RPC read access. Use **Stop checking** to cancel. The extension never submits or signs orders.
3. GMTrade supports market orders on the English form. Use USD for BTC and ETH. SOL quantities require a full fill. Check limit orders manually.
4. After a standard order button activation before expiry, a new visible notification can supply a Pacifica order ID, Phoenix order coordinates or transaction link, or a Jupiter or GMTrade transaction link. The extension checks exchange history or finalized transaction details before updating **Saved plans**. Import history to reconcile fills.

Dialogs, competing candidates, account changes, unsupported notifications, and conflicting times or units can leave the check on hold. **Find in exchange history** remains available. Notification formats have not been verified on connected order screens.

[Jupiter margin replay](docs/detail/jupiter-margin.md) requires historical isolated position records, settings, oracle updates and an independently recorded liquidation price. Missing evidence excludes the case from normal exits.

For AI pause suggestions, choose new entries, increases or both. Changing the selection turns off observation and extra pauses and clears the comparison log. All five venues remain observation-only pending [freshness measurements](docs/detail/order-control.md).

## Import history into Trade review

1. In the dashboard, select **Public market**, choose the exchange and open **Trade review** → **Look up history by public address**. Enter your public Solana address and choose **Load history**. For Phoenix, set the **Trader PDA index** as well. GMTrade also accepts a position address for Solana RPC lookup or a local transaction JSON file.
2. For BULK, choose **Verify fills and funding, then import into Trade review**. Pacifica saves verified fills and funding when loaded. For Phoenix, Jupiter and GMTrade, review the results, click **Import into Trade review**, then **View saved history**.
3. Under **Account**, select the source and subaccount. Filter by period, symbol and direction. Click a date to inspect the position. Repeat the lookup and import to refresh the history.

BULK may report a weighted opening time after an increase, using the remaining size and the added size. Trade review uses the first fill as the opening time. When coverage is unconfirmed, totals include only verified positions. Choose **Load history** to refresh them.

When a partial liquidation falls between lot sizes, Trade review can use the reduction recorded by the surrounding funding balances if it is unambiguous and agrees with the balances and settlement. Trade details show both the original and verified sizes. Use **Load history** to refresh these records.

| Exchange | Which closes are saved |
| --- | --- |
| Phoenix | Select the last 100 closes or all loaded history when more than 100 are available. The extension requests fills across the selected PDA’s subaccounts and saves positions that reconcile with settlement totals. It assumes 1 USDC = 1 USD. |
| Jupiter | Only closes reconciled against the latest position for each position address qualify. Sizes are in USD. Borrow fees are separated from total fees and deducted once. |
| GMTrade | Only complete positions from a single owner qualify. The review shows gross P&L for every imported close and [trade net P&L](#gmtrade-fees-and-trade-net-pl) where costs can be verified. |

For these three exchanges, preview filters do not limit the import. Reimporting updates matching positions on this device and keeps other saved positions. The **Account** menu distinguishes **Exchange history** from **JSON**, even for the same public address. **Delete this account’s history** removes only the selected source, account and subaccount. There is no background sync.

When a normalized JSON file first supplies two or more events for the same exchange, account, subaccount and symbol at exactly the same time (including sub-millisecond precision), give each event its exchange execution order in `sourceOrder`. Supply all those values again when adding or reordering an event at that time. Use unique integers from 0 to 9007199254740991 within that group. For example, if an opening fill preceded a partial close, give the fill `"sourceOrder": 10` and the close `"sourceOrder": 11`.

### Refresh saved history

If an account lookup is interrupted, select the same account and source and click **Resume from saved page**. The checkpoint shows the last successful page, its retrieval time, the oldest and newest observed records, and the next cursor. The browser keeps downloaded pages in IndexedDB until the exchange records have been reconciled. The first live dashboard visit migrates previously imported records and manual order links.

Enter the same public account in **Trade review**. Updates run only when you request them. If the update option is missing, run the original import again. A JSON import alone cannot establish the last verified exchange record.

| Exchange | How to update | What the extension rechecks |
| --- | --- | --- |
| BULK | Choose **Verify and import updates** after a complete direct import. | Recent fills and funding overlap the saved slot range. Closed-position records and current balances are checked again before saving. |
| Pacifica | Choose **Verify and import updates** after a complete direct import. | Recent perpetual fills overlap the saved timestamps. The extension reloads all funding pages and compares position balances before and after the request. |
| Phoenix | Choose **Load history** for the same **Trader PDA index**, select the **Import range** if available, then choose **Verify and import updates**. | The extension fetches fills for new or changed closes and the latest saved close per subaccount in range. It reuses saved fills for other unchanged summaries. For a fresh check of every fill in range, use **Import into Trade review**. |
| Jupiter | Choose **Verify and import updates** after saving verified closes. | The extension rechecks the last saved close and the latest position at each address from entry, including collateral changes. Reused addresses can leave earlier closes unverifiable. |
| GMTrade | Select **Public account (GMTrade)**, choose **Load newer closes**, review the preview, then click **Import into Trade review**. | The indexer must reproduce the last saved close, all overlapping saved events and the openings of newer closes within 30,000 events. RPC and local files cannot serve as the starting point. |

An update can miss earlier corrections outside the checked range. Use **Load history** and repeat the import to review them, or **Load all account history** on GMTrade. If the overlap conflicts or another tab changes the history, the extension stops the update and keeps the saved records.

### GMTrade fees and trade net P&L

For 11 identified SOL, BTC and ETH pools, Perp Atlas deducts order, liquidation, borrowing and paid funding fees from fill P&L. It values each charge at the collateral token’s minimum oracle price when the event occurred. **Trade net P&L** excludes builder fees, swaps and network fees. Your final wallet balance can differ.

The review shows how many closes have verified costs. Only those closes contribute to the trade net total, average, win/loss counts and similar-trade results. Missing or contradictory prices, unresolved funding claims, unidentified pools and unverified local transaction files leave the result unavailable. Reimport older records from the indexer or finalized Solana RPC to check the price range.

Similar-trade statistics from direct GMTrade imports are not saved with a plan. The GMTrade journal compares streaks, initial USD size after wins and waiting time after losses for the same account, market pool and side. It uses the four charges known from trade events at close. Each group opens its current position and prior closing receipts. First trades, break-even outcomes and missing fees or execution order appear separately. Verified trade net P&L is available in safeguard replays and timed exit comparisons. The detailed review of losses after a losing streak uses verified trade net P&L for the same account, pool and side. [GMTrade calculation details and sources (Japanese)](docs/gmtrade-history.md)

## Explore a market, a trade or an open position

Click a market or a row in the exchange’s own interface, or use **Pick candle** to inspect the exchange chart. Perp Atlas changes the analysis in the same panel. If the panel covers a tab, use **Move right**. In the public beta, use **Order**, **Market**, **Pick candle** and **Review** without leaving the exchange. Market, candle and review views follow the selected ticker even when the URL stays the same. If the selector is absent, Perp Atlas checks the exchange URL. Conflicting selections pause market detection. Order estimates also require the market on screen to match the order URL. Returning to **Order** restores the controls and scroll position for the same market. Editing the exchange size updates the estimate.

In the public beta, **Market → Market analysis** shows the selected five-minute candle and relative spot volume. The panel compares USD closing prices using the oracle on Jupiter and GMTrade. For Pacifica and Phoenix, the panel shows the difference in percentage returns because the exchange quotes USDC and spot quotes USD. Choose **Show comparison chart** to inspect the two series. Closing the chart preserves your selection. The standalone dashboard still displays its chart by default.

**Review** shows win rate and net P&L for up to 100 recent closes when a single imported source and account match. It also shows the last plan manually saved in this panel. In the public beta, full charts, trade details, saved plans, AI confirmation and realized P&L entry open in the same panel. Use **Back** or Esc to return to your previous position. Use **Widen** for larger tables and **Market, data & AI settings** to change the market or data source. Select a source to view or copy its URL.

**News for a selected candle.** In the dashboard, open **News for selected candles** and grant access. The invite edition also requires a separate news code. Select a closed candle on the exchange and choose **Find news for this candle** to see headlines, publisher links, UTC publication times and gaps in archive coverage. For the regular edition, start the local market API first.

| On the exchange | What appears in Perp Atlas |
| --- | --- |
| Select a closed candle | [Exchange and spot prices, volume and imported fills](docs/images/click-candle.png) for that interval. |
| Click the current market name or switch markets | The latest closed five-minute price, 15-minute and one-hour changes, and the past hour’s range. Jupiter and GMTrade use oracle prices. When a single source and account match the market, verified net results include win rate and net P&L over up to 100 recent closes. |
| Open order or trade history and click a row | The prices, size and P&L the row identifies. **Position details** opens the matching imported trade, including split fills. For a verified single entry and exit, **Compare 15, 30 and 60 min exits** checks available historical candles on BULK or on verified markets at Pacifica and Phoenix. |
| Open Positions and click a row | A snapshot of the selected position. Where available, see the distance from mark to liquidation. Type a hypothetical exit price or use **−1%** and **+1%** to change it without editing the exchange order. |
| Return to a supported order field | Your pre-trade estimate and the settings for that market. The first link to a size field requires your selection. |

The panel reads recognized rows, including their visible units. A row with missing or ambiguous information may have no estimate. Select a row again to refresh its snapshot. Price scenarios assume a full exit before fees, funding and slippage. Timed comparisons use the first five-minute candle opening at or after each target time and require a closed candle with positive volume. **Change** compares gross P&L with the original exit.

If you imported history before upgrading, open **Trade review** with **Data** set to **Public market** once. The extension builds a local lookup from your imported fills. It does not assume that the imported account is the wallet currently connected to the exchange. The comparison button requests public candles for the relevant market and UTC day. Trade IDs, position sizes and wallet addresses stay out of those requests.

| Market | History | Position |
| --- | --- | --- |
| ![Market snapshot](docs/images/click-market.png) | ![Exit comparison](docs/images/click-history.png) | ![Position scenario](docs/images/click-position.png) |

These examples use synthetic data.

## Inspect a candle without leaving the exchange

1. On a supported chart, click **Pick candle** and select a closed, standard candlestick within 30 seconds. Press Esc to cancel. Ordinary chart clicks leave the panel alone.
2. Check the UTC interval and the exchange prices alongside CoinGecko (GeckoTerminal) spot prices for the selected reference pool. Each move runs from open to close. **Close vs. spot** measures the closing price difference as a percentage of the spot close. Volume compares with the median of the preceding 12 equal intervals. Missing values appear as dashes.
3. When the exchange prices match and a single imported source and account match, see its first 12 execution legs in that interval. Fills exactly at the end belong to the next candle. A reversal has two legs. Where verified, net P&L covers every position fully closed in that candle, including those outside the 12 displayed legs. Direct Jupiter imports show USD sizes. For direct GMTrade imports, **Trade net P&L** shows the total and the number of closes with verified costs out of all closes in the candle.
4. Use **Pick another candle** to change the interval, or **Candle** to return after checking your order. **Backtest with order settings** runs a replay in the panel through the selected close using the displayed side and sizes. Without a linked order, **Backtest this candle** compares $1,000 with $500. If the order changed, check **Order** and select **Candle** again.

If the spot feed returns HTTP 429, wait a moment and click **Candle** to retry the same interval. You can still inspect imported fills when the exchange prices match.

Choose **Position details** on a closing leg or a matched exchange history row to open the full position in the same panel, even if it falls outside the last 100 closes. The one-use link expires after 60 seconds. It contains no wallet or trade IDs. Refreshing market data keeps the selected position. If you reload the exchange page or replace the imported account, select the trade again on the exchange.

## Estimate an order before placing it

1. Open a supported order screen, for example [BULK SOL-USD](https://app.bulk.trade/trade/SOL-USD). Look for the panel in the lower left. Click the extension icon to reopen it.
2. Match the unit to the exchange, click **Select order size field**, then click the exchange’s size input. On GMTrade, select **Size** (サイズ in Japanese). The Japanese form supports estimates and manual saves. Only the English form is a candidate for automatic recording and pauses. With no measured freshness limit in this version, orders go through and plans are not saved automatically in either language. On Jupiter, select the collateral **Amount** field instead. The extension reads the resulting position size shown on the order button.
3. Check the direction, size, price source and timestamp. Change the comparison size, exit prices or estimated costs to see how they affect P&L. **Backtest this size** compares the two sizes in the panel. Check **Method and cost assumptions**, or switch to **Similar trades** to see imported results for the same asset, side, spot direction and volume range.

![English order panel in a simulated BULK tab with synthetic prices](docs/images/english-panel.png)

Estimates depend on the price reference and cost assumptions. They cannot guarantee an execution price or account for every liquidation or liquidity constraint. Perp Atlas does not sign transactions or submit orders.

## Check order safeguards

**This build passes all orders through on all five exchanges.** The production freshness limits for positions and history have yet to be measured. Enabling checks lets you inspect source timestamps and request duration. It does not pause orders or automatically save plans from order clicks. The five-second local expiry is an additional ceiling for a calibrated route. [Exchange-specific clock evidence](docs/detail/order-control.md#鮮度再起動と同時操作)

Link the order field on the exchange, open **Order safeguards** and enter the **Public trading account address** for the account you are using. For a cooldown, set **Loss on close that triggers a pause (USD)** and **Pause duration (min)**. All five exchanges support setting a daily loss limit and its time zone. Choose **Enable in this tab** to send your public address to the exchange or its indexer. Use **Disable** to stop. Saving settings does not enable checks in a new tab.

The following order checks use synthetic tickets and test freshness limits.

| Exchange | Rule settings | Order handling in tests |
| --- | --- | --- |
| BULK | Daily limit and cooldown | Master account and regular base-asset market or limit orders. An opposite-side order can pause when the quantity is on the confirmed market grid and exceeds the open position. |
| Pacifica | Daily limit and cooldown | The standard button can open a confirmation dialog or submit the order. The extension lets the click through and saves no automatic plan. |
| Jupiter | Daily limit and cooldown | Opening or adding to the identified long or short position. Link the collateral **Amount** field and check the base size on the button. |
| Phoenix | Cooldown and choice of daily limit | On the English **Cross** ticket, set **Trader PDA index** and **Subaccount index** to 0. Base-asset **Place Order** clicks qualify for entries, additions, and reversals that still exceed the position after rounding down to market lots. The check pages through the selected subaccount’s history to verify losses over the last 24 hours and assumes 1 USDC = 1 USD. Other account scopes support history review only. |
| GMTrade | Cooldown and choice of daily limit | Choose **Allow access to GMTrade history**. On the English SOL, BTC or ETH market with [USDC-USDC] market or limit ticket, set **Size** to the base asset and leave **Take Profit / Stop Loss** off. Only long or short entries and additions qualify. The cooldown uses [trade net P&L](#gmtrade-fees-and-trade-net-pl) from complete SOL, BTC or ETH closes across pages of the owner’s indexer history. |

On all five exchanges, the posting-day limit adds realized cash across the account’s markets from local midnight. A partial close of −3 USD yesterday, followed by +10 USD and a −2 USD fee today, gives +8 USD today. A verified crossing stays active until the next local day, including after a recovery. Phoenix and GMTrade also offer the final-close basis, which assigns the position’s full result to its closing day. Missing history, an unverified funding claim or an unresolved ordering can leave the daily rule unverified. The cooldown calculation checks verified losses separately.

In these tests, recognized entries and additions that pass through can produce a plan with the account, time, size and any matching estimate. Recording paused clicks in the [pause journal](#review-the-pause-journal) is optional.

Even with a test freshness limit, reductions, closes, cancellations and actions with unclear intent, unknown identity or expired evidence pass through. The checks cover only recognized buttons in the enabled tab. Connected-wallet order handling and execution matching still need end-to-end verification.

## Track daily P&L and set a loss limit

On any of the five exchanges, open **Daily P&L after downside** and select the exchange’s tracking settings. Enter the public trading address and the time zone for the local day. Phoenix also takes the trader PDA and subaccount indices. GMTrade requires access to its history indexer. Tracking sums posted cash across all markets of the selected account through the observation time. Saved plans retain the source, account, day boundaries and exact baseline. Missing coverage and unverified GMTrade funding claims withhold the projection.

For a fresh market entry at both sizes, the daily projection uses the worst 10% of each size’s same-day net receipts from the independent evaluation’s matched cases. A +50 USD baseline and downside means of −30 and −60 USD give +20 and −10 USD. Previously posted costs stay in the baseline. Additions, reductions, closes and reversals remain pending when their fills or additional borrowing and funding at close are unverified. Ineligible samples, an unverified account or an uncertain local posting day also withhold the projection.

On BULK, **Track daily P&L only** sends your public address to BULK and may retrieve fills, settlements and funding history from earlier days to verify today’s total.

- **Track daily P&L only** applies the verified total to both downside estimates without pausing or recording order clicks. Saved plans retain the amount, source and observation time.
- To check the daily loss limit, enter a positive USD amount and click **Enable in this tab**. Orders pass through in this build. In a simulation with a limit of 100, the rule remains active until the next local midnight if P&L reaches −100 USD and later recovers to −20 USD. **Disable** stops tracking in this tab. Re-enable checks after a restart.

BULK counts realized changes on reductions and closes, signed fees, rebates and funding when posted across the master account’s USD markets. It excludes open P&L, transfers, isolated accounts and subaccounts. History expires after at most 30 seconds. Incomplete records leave the total unavailable. Manual entries never trigger safeguards.

In BULK simulations with a test freshness limit, entries and additions can pause. A reversal qualifies only when the base quantity matches the market lot rules and exceeds the open position. Reductions, exits, cancellations and unverified actions pass through.

Switching accounts clears any manual fallback and invalidates the previous entry form. Deleting a saved account’s settings stops checks in every tab using that account. Updating a saved limit leaves tracking-only tabs in tracking mode.

## Track a BULK order and match its fills

1. Start with a plan that already contains a BULK order click. This build does not automatically save clicks or capture order responses. For an estimate saved manually by the first fill, select the entry fill and the plan in **Trade review**.
2. Open **Trade review** for BULK in public market mode. Enter the BULK master account’s public address, choose **Load history**, then **Verify fills and funding, then import into Trade review**. If there are saved clicks for that account, the import also checks open and completed orders.
3. In **Saved plans**, look for **BULK · Order ID matched to response**. In synthetic tests with a test freshness limit, the extension checks for a single matching response within 15 seconds of a verified market or limit order click. It reads the order ID and execution status from that response. Another click, a confirmation dialog, a changed ticket or an ambiguous response can prevent capture.
4. If **BULK · Plan unmatched** appears, compare the full ID under **Possible order IDs** with BULK before choosing **Confirm order ID**. A suggestion alone never links a trade. **Unlink order ID** clears the link and prevents the saved response from linking it again.
5. Import again to refresh status. A confirmed ID groups split fills. If 1 SOL of a 2 SOL order fills before cancellation, the remaining 1 SOL appears separately. Orders canceled without fills and rejected orders have no realized P&L.

An automatic link requires a unique match in independently retrieved order records. A P&L comparison also requires verified fills for that order, including the filled size and weighted average price, and a reconciled close. If the order feed is unavailable or the fills disagree, the comparison stays unavailable. Status reflects the last lookup. Deleting the account’s imported history clears the associated order records, response IDs and links.

Perp Atlas does not modify outgoing requests, sign transactions or place orders. A recorded click alone cannot establish whether BULK accepted or filled an order.

## Language and data

The interface opens in English unless Chrome’s display language is Japanese. To switch, save any unfinished plan, click **English** or **日本語** at the top right of the dashboard, confirm and refresh existing exchange tabs. The choice is saved in that Chrome profile. Exchange controls, custom rule names and imported text keep their original language. The extension listing and toolbar tooltip follow Chrome’s own language.

Plans, rules and imported history stay in the browser. Replay and public-market plans are separate. Live prices use public data providers. Automatic activity is enabled by default. Automatic and manual lookups send the public address to the relevant data provider. The optional local API is only needed for additional market context, on-demand commentary and optional local AI explanations.

## Build and verify a release

Use Node.js 22.13+, Python 3 and Chromium. The following checks use fixtures and local emulation. They do not deploy code or consume paid AI requests.

```sh
npm ci
npx playwright install chromium
npm run test:beta
npm run test:worker
npm run test:demo
npm run test:auto-history
npm run package:release
```

To check a public exchange screen, run `npm run test:chart-live -- pacifica --symbol=BTC --journey`. Choose `bulk`, `pacifica`, `phoenix`, `jupiter` or `gmtrade` and pass the ticker of a listed perpetual market with `--symbol`. In a temporary profile, the test selects a 5-minute candle, zooms and pans the chart, then selects a 15-minute candle. It checks UTC times, OHLC and the cutoff for similar trades. It then changes the size on the same ticket and compares both sets of exit estimates with the saved plan. On Jupiter it changes collateral and checks the displayed position size. The test runs without connecting a wallet, reading account history or placing an order.

The release command builds both ZIPs and the portable HTML under `dist/`, compares them with a separate rebuild and writes `perp-atlas-0.26.1-SHA256SUMS.txt`. Use `npm run check:release` to verify existing files. Run `npm run package:demo` for the portable file alone. To prepare both language walkthroughs, install Playwright’s FFmpeg recorder and the system `ffmpeg` and `ffprobe` commands, then run:

```sh
npm run package:release
npm run record:demo
npm run check:release -- --media
```

The `dist/` folder contains silent English and Japanese MP4s, screenshots of the closed candle and plan comparison, a `*-media.json` file identifying the recorded HTML by SHA-256, and `*-SHA256SUMS-with-media.txt` covering the distribution files and recordings. The recordings use simulated markets and fills and an offline explanation. Verification checks each video’s three-minute limit, image dimensions and file digests.
