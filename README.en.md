# Perp Atlas user guide

[Install the Chrome extension and check a live SOL market](README.md#local-setup-for-judges) · [Supported exchanges](README.md#supported-exchanges) · [Trade history](#import-history-into-trade-review) · [Language and data](#language-and-data)

Perp Atlas supports **BULK, Pacifica, Phoenix Perp, Jupiter Perps and GMTrade only**. Open **Market** beside an exchange chart for an AI review, CoinGecko data and related news. To open the full dashboard, click the Perp Atlas icon on any tab outside these exchanges. Select **Data → Public market** and choose the exchange and symbol.

## Install the extension

1. Download and unzip the [v0.39.2 public beta](https://github.com/yukikm/trade-extension/releases/download/v0.39.2-beta/perp-atlas-0.39.2-beta.zip). Keep the extracted folder. If you are working from a source checkout, use its `extension/` folder directly.
2. Open `chrome://extensions` in desktop Chrome. Enable **Developer mode**, choose **Load unpacked** and select the folder that directly contains `manifest.json`.
3. Pin Perp Atlas in Chrome’s Extensions menu and open a [supported market](README.md#supported-exchanges). If the panel is closed, click the extension icon. The dashboard opens on other sites.

To update an unpacked installation, replace the contents of the same folder, click **Reload** on the extension card and refresh open trading tabs. Removing the extension can erase local data. Keep only one edition active to avoid duplicate panels.

## Choose what to review

| Your question | Where to start |
| --- | --- |
| What is happening now? | **Market** loads the current symbol’s prices and reports. Read the [automatic review](#fundamentals-and-market-data) or expand **Details**. |
| How did similar trades turn out? | **[Pick candle](#inspect-a-candle-without-leaving-the-exchange)** lets you select a closed candle. Run **Backtest this candle** to see wins, average P&L after costs and downside. |
| How did my trade go? | Click a dated fill in the exchange’s history or select a trade in **Review**. [Check the decision and what followed](#review-a-trade) against CoinGecko data and related news. |
| Which patterns keep recurring? | In **Review**, choose **Analyze last 50 with AI** to [compare your recent trades](#review-recent-trading-patterns). The button shows the number available. |
| What could I gain or lose? | **[Simulator](#estimate-an-order-before-placing-it)** estimates P&L after costs if a new position hits your take-profit or stop level. Perp Atlas never places the order. |
| What if I close my open position? | **[Plans](#estimate-a-position-change)** estimates P&L after the closing fee. You can also save a setup from **Simulator** here. |

## Use the local panel

The [public beta](https://github.com/yukikm/trade-extension/releases/tag/v0.39.2-beta) includes hosted market and news reviews. You can skip this setup when using the beta.

For a source checkout, load the `extension/` folder. To add article search and AI reviews, follow the [personal server setup](server/README.md#personal-local-setup) and run `npm run fundamentals`. In **Market → Connect news and AI**, enter the two separate codes from the terminal. Return to the panel and select **Refresh**.

## How market comparisons work

**Market** uses the latest closed five-minute candle. To check a particular interval, use **Pick candle** on the exchange chart and expand **Exchange and spot prices**. The panel uses UTC.

- **Spot price and volume.** [CoinGecko](https://www.coingecko.com/) supplies spot candles through [GeckoTerminal](https://www.geckoterminal.com/). The panel compares the selected candle’s volume with the median of the previous 12 candles. Missing values appear as dashes.
- **Comparable prices.** For USD markets, the panel expresses the difference between exchange and spot closing prices as a percentage of the spot close. For USDC markets it compares the two percentage moves. Jupiter and GMTrade use reference prices. These prices cannot prove an executable fill.
- **Similar trades.** Import an account’s history in **Trade review**. Perp Atlas filters by asset and direction and compares the last closed five-minute spot candle before each entry with the selected candle. It matches the sign of the price change and whether volume was at least the previous 12-candle median. The average includes break-even trades. The worst 10% rounds the number of trades up. Changing the proposed order size leaves historical amounts unchanged.
- **Historical size comparisons.** For the selected-candle condition, the backtest excludes the reference candle and applies the same costs and exits to each size. Entry uses the first price of the five-minute candle starting five minutes after the signal. Overlapping setups count independently. Missing volume history, a zero median or an ambiguous exit can prevent evaluation. Backtest figures are estimates based on historical data. Only reconciled fills establish actual P&L.

When you request missing spot candles, the data provider receives the pool and time range. Account identifiers and individual fills stay out of that request. Public candles without a recorded publication time are assumed to have been available at close. Later revisions cannot establish exactly what a trader saw at that time.

## Fundamentals and market data

In the [public beta](https://github.com/yukikm/trade-extension/releases/tag/v0.39.2-beta), select **Market**, a closed candle or a dated trade. The extension requests CoinGecko data and English reports from [Crypto Briefing](server/fundamentals-collection.md) for that asset and time. The hosted service runs on Cloudflare and requires no personal API key or invitation for these reviews. The [source build](#use-the-local-panel) uses the local API.

1. **AI review** assesses the available market data and reports. Markets and candles open with an **Overview**. Trades show **Decision at the fill** and **What followed**. Expand **Details** or **Decision details** for price and volume, the timing of reports and conflicting signals. Expanding the review uses the same response.
2. **CoinGecko** shows the spot price, changes over about 1 hour, 6 hours, 24 hours and 7 days, daily volume and its change from the previous day, and market cap. The 24-hour graph and range use hourly observations. They can miss intrahour extremes. Open **Market details** for the change in market cap, volume as a share of market cap, pool volume compared with the median of the prior 12 candles and, where available, the exchange move and USD close premium or discount. Check the UTC timestamps. The market snapshot and pool candle may differ in time. Missing comparisons are omitted.
3. **Related news** lists reports from the seven days leading up to the selection. Click the report count near **Refresh** to jump there. Select a linked headline to open the original in a new tab or expand **Summary** in place. For reports without a source URL, the public beta checks [publisher indexes](server/fundamentals-collection.md) for a unique match. Unmatched titles remain plain text. When a feed stops partway through, verified pages stay visible with a coverage warning. Supplemental headlines indexed by CoinGecko are for reading only because their original versions cannot be verified.

**What the AI sees.** Market and candle reviews use available prices and up to five eligible Crypto Briefing headlines and summaries from the preceding week. For past candles, **Following 7 days** displays later reports for reading only. [Trade reviews](#review-a-trade) use up to three earlier and two later reports, plus side and action when known. The search service receives the asset and a rounded time window. OpenAI receives no account, size, P&L or exact fill time. Historical results use the text available today and reported update times. Earlier versions may differ.

**Archived articles.** For dates outside the Crypto Briefing history, the public beta checks the [crypto.news archive](https://crypto.news/) for matching articles. Candle reviews can use up to 20 articles published and last edited before the close. Trade reviews can use up to 10 before and 10 after the fill, with publication and latest edit in the same period. OpenAI receives only the topic categories and dates. Unclassified articles remain available to read. **Cited** marks reports used in the original assessment and **Cited in follow-up** marks those used in the later comparison.

**Auto review is on by default.** Selecting a market, closed candle or trade can send the evidence above to OpenAI. To disable it before your first selection, open Perp Atlas on a non-exchange tab and clear **Public market → AI review → Auto review**. You can also clear **Auto review** in the panel. The setting applies across tabs and survives reloads. You can still read the news and prices. Requests already sent cannot be cancelled. The public beta has no daily review count limit. Reviews share a service budget, and requests that fail after dispatch can still count toward it. Only one review can run at a time from the same IP address. [Comparison explanations](#optional-explanations) run only when you request them.

**If data is missing**, check the coverage message. A market, candle or individual trade review needs at least one source. The separate [review of recent trading patterns](#review-recent-trading-patterns) can use history alone. The review, prices and reports stay visible while you keep that selection open. Check the UTC retrieval time to see how old the data is. **Refresh** reloads the latest market or keeps the selected candle or trade time. A new review uses another request when auto review is on. Leaving the panel open uses no extra requests. See the [design](docs/detail/fundamentals.md) and [server setup](server/README.md#fundamentals-sources-and-ai-analysis).

The source build uses the [local API](server/README.md#personal-local-setup). For optional local market context, run `node server/market-api.js` on the same machine as Chrome and choose the local API as the spot source. To supply server credentials, follow [.env.example](.env.example) and run `node --env-file=.env server/market-api.js`. Keep credentials out of the extension.

## Optional explanations

On the dashboard, choose a question below the relevant table. Pre-trade analysis compares take-profit and stop-loss settings, order sizes, spot and perp moves, and historical estimates against recorded results. Trade review covers take-profit and stop-loss plan gaps, hypothetical pauses, and losses after a losing streak. The detailed comparison needs at least ten losing positions in each group.

In the **public beta**, select **Test other conditions with AI**, **Compare my results with AI** or an eligible AI question. One click sends categories such as the sign of the mean P&L and the trade count range to OpenAI through the hosted service. The model selects a comparison and supporting evidence. The extension fills in amounts locally. Account details, raw fills and notes stay on your device. You need no code, API key or allowance check. Perp Atlas sets no usage cap on these comparisons. If the request fails, you can read the local results and retry. Chrome keeps the two editions’ data separately. Disable the other edition and reload exchange tabs to avoid duplicate panels.

For the local edition, set `OPENAI_API_KEY` in the server's `.env` and run `EXPLANATIONS_ENABLED=1 node --env-file=.env server/market-api.js`. Under **Public market**, open **AI explanations**, enter the pairing code from the terminal and grant host access. Keep the API key on the server. The spot source can stay on GeckoTerminal.

In the local edition, open the question to review the classifications on your device. Choose **Check remaining allowance** to send this connection’s authorization to the explanation server and see how many requests you have left. Check each applicable consent box and choose **Generate this explanation** to send once. OpenAI selects a comparison and evidence. The extension inserts amounts locally. Account identifiers, orders, raw fills and notes stay out of the request. Changes cancel pending requests. Orders, safeguards and saved plans work independently of AI.

## Estimate a position change

Open **Positions** on the exchange and **Plans** in Perp Atlas. If one visible row matches the selected market, **P&L if you close the full position** opens with the side, base quantity and average entry from that row. The estimate follows the displayed mark price when its currency matches the entry. A price you enter yourself stays fixed as the mark changes.

Screen values can be rounded. They are used only for this local estimate, without looking up your account or saving a plan. Hiding the row clears the automatic estimate. If several rows match, the size is only in dollars or the direction is unclear, you can enter the position manually. **Enter manually** and **Use on-screen position** let you switch without losing your manual position.

Check the price source shown beside the estimate. Click the price to change it, or enter an exit quote if none is available. The estimate deducts the closing fee and excludes earlier costs, funding and borrowing. No orders are placed.

- Expand **Costs and breakdown** to adjust fees and slippage in percent. **Test a partial close or reversal** shows a separate estimate for another order size, including any new exposure and opening fee.
- To use verified holdings, expand **Fill from your account**, enter the public address on your order ticket and choose **Track in this tab**. This queries the exchange or Solana RPC. Closing the section stops tracking. With a linked size field, eligible saved plans retain both the current and comparison calculations.
- Scripts on the exchange page may be able to read keystrokes in the panel. To keep inputs separate, open **Estimate a reduction, close or reversal** on the extension dashboard. Refreshing the same market there preserves your quantity and average cost. Changing the asset, exchange or data source clears them.
- In **Reprice with depth or compare order receipts**, compare imported terminal market orders, closing fills and final USD cost statements. [File format](docs/detail/execution-evidence.md)
- For public BULK, Pacifica and Phoenix data, load a [local historical book and mark file](docs/detail/execution-evidence.md). The source is user-declared. Jupiter and GMTrade provide reference prices for hypothetical exit comparisons, with no claim that the trade could fill there. The GMTrade comparison uses up to 1,000 recent candles and the preceding closed five-minute price for BTC and ETH entries.
- For eligible manually saved plans, use **Find in exchange history**. For later Pacifica fills, choose **Update saved order status with Pacifica**. For recorded order clicks in **Saved plans**, register the Pacifica order ID, Phoenix fill ID (slot/slotIndex/eventIndex), Jupiter fill transaction ID or GMTrade order address. The extension rechecks that reference at each import. You can also link a specific entry in Trade review. BULK can match an existing order response to an imported order ID. An order click alone never creates a plan. With a one-shot check, the existing plan records the activation time when its result is verified.

### Compare pause rules

In **Trade review**, open **Test safeguards on past trades**. Choose a count to inspect the underlying positions and the evidence for each decision. The comparison estimates how a rule would have affected the selected history.

The comparison uses all markets on the same account and subaccount to identify triggers. It holds later trades and decisions fixed. It does not change your orders or saved rules.

### Compare markets and sizes

In **Pre-trade analysis**, choose **Public market**, then select an **Asset** or choose **+ Enter ticker** and enter the exchange symbol. On BULK, Pacifica and Phoenix, expand **Exchange market metrics** and request the latest data. Each size uses the same order book independently. When there is enough visible depth, you see the average price and impact relative to the best quote. This snapshot excludes fees and later book changes and does not affect historical results.

BTC uses Orca cbBTC/USDC on Solana as its spot reference. ETH uses Uniswap v3 WETH/USDC on Ethereum. Wrapped assets may diverge from the index. Missing bars stay missing. Jupiter and GMTrade use the latest closed five-minute reference price for BTC and ETH. On Jupiter, use an explicit market such as [BTC with SOL collateral](https://jup.ag/perps/long/SOL-BTC) and check the selected market. Symbols can contain up to 32 letters and digits with internal dots, underscores or hyphens. At least one letter is required. Keep multipliers intact. For an unregistered pool the app searches GeckoTerminal by ticker and verifies token identities before using prices.

**Check historical safeguards.** For an existing BULK order record, select the account in Trade review. Inspect the account-wide receipts, closes, local day and rules that were recorded at the click and still valid at submission. The matching accepted exchange response supplies the order ID and the time of its original post. Test the original settings or different thresholds against the same evidence. Later corrections update the outcome of attributed fills. Unallocated adds, older plans, click-only records and unverified confirmation routes show their hold reason. Estimated losses avoided and gains forgone are displayed separately from self-reported actions.

### Review the pause journal

Perp Atlas lets all orders through on all five exchanges in this build. No new pause entries or automatic plans are created from order clicks. In the exchange panel, choose **Plans → Save plan** to keep an estimate.

For an existing journal, open **Public market → Trade review → Pause journal**. Each entry stores its time, direction, displayed size, rule evidence and your answer. **Delete this account’s pause journal** stops recording for that account and preserves imported history, plans and rules. Removing imported history leaves the journal intact.

## Review a trade

Click a dated fill in the exchange’s trade history. You can also open **Review** in the panel and select any row marked **View AI review**. Check the symbol, direction, action and UTC timestamp before reading the result. With auto review enabled, the panel generates both parts in one request.

| Section | What to check |
| --- | --- |
| **Decision at the fill** | How well did the evidence support this action? The comment identifies a strength or a concern and one check for next time. If the evidence is too thin, it explains what is missing. Expand **Decision details** for the reasoning. |
| **What followed** | Did subsequent prices and reports strengthen or challenge the original reading? Later evidence appears here so you can distinguish hindsight from the decision at the time. |
| **CoinGecko** | Compare the latest verified spot price before the fill with up to four later observations. Each row shows its UTC time. Your actual P&L, when available, appears separately. |
| **Related news** | Check the reports before and after the fill, with separate citation markers for each part of the review. |

The review checks up to seven days on each side of the fill, through the latest available data. For a fill at 10:03 UTC, the assessment uses observations through 10:00 and the follow-up starts at 10:05. This keeps the exact fill time private. If no later evidence is available yet, choose **Refresh** later. Select **Back to trade history** to review another fill.

## Review recent trading patterns

In **Review**, choose **Analyze last 50 with AI** above the history you want to examine. The button counts 2 to 50 dated trades across markets. For example, you can review BTC and ETH trades while the SOL chart is open. Opening the list never starts a group review, even when **Auto review** is on. If the panel’s **Review** tab is disabled, [check which history is available](#when-review-is-unavailable).

| History | What counts as one record | What the outcome counts mean |
| --- | --- | --- |
| Exchange activity | A closed position on BULK or Phoenix, or a fill on the other exchanges. Several fills can belong to one position. | Reported gross results on closes and reductions, before costs. |
| On-screen history | An eligible row from the visible exchange table. The account remains unverified. | Gains, losses and zero results on closes and reductions from an explicitly labeled **Realized P&L** column. Whether the exchange includes fees is unknown. |
| Imported history | A closed position. In **Full trade review**, the selected account and filters apply across pages. | Known net results or [GMTrade trade net results](#gmtrade-fees-and-trade-net-pl). |

Each review uses the newest eligible records from one list across all its markets. The panel keeps exchange activity, visible fills and imported history separate. If your imports span several accounts, subaccounts or sources, select one in **Full trade review**. It skips funding payments and unfilled orders. The trade count can exceed the outcome count. For example, if the screen shows 30 opens or adds and 20 closes with realized results, the button shows 50 and the review counts 20 outcomes. Zeros shown on opens or adds never count as break-even results. Missing values and a generic **P&L** column leave the outcome unknown.

When BULK omits the time zone and the order and spacing of the trades are clear, one click reviews the history alone. The date range uses the BULK clock. Choose **Include market data** and the matching time zone to add prices and news. When clocks differ or the local hour repeats, choose the correct time zone first.

Open **Counts and date range** to compare the earlier and later halves, long and short positions, actions and known holding times. Closely spaced records and repeated directions refer to adjacent records in the same market. They can reflect split fills.

**Trading patterns**, **What worked**, **What to improve** and **Next time** come from one standard AI request. Hiding and showing the result uses no further allowance. **Analyze again** starts a new request.

**Market coverage and privacy.** The extension can search up to three market windows using the asset and a rounded hour. It compares roughly hourly CoinGecko moves before and after the fill, excluding the five-minute interval containing it, and counts trades with eligible reports in the preceding or following 24 hours. Check the coverage line to see how many records matched. If none matched, the review uses history alone. OpenAI receives aggregate counts, including known wins, losses and break-even results, along with the source type and outcome basis. Account details, raw trades, amounts, exact times and article text stay out of this request.

## View history without saving

**Enable the extension and open your usual trading page.** The panel checks for recent activity on BULK, Pacifica, Phoenix, Jupiter Perps and GMTrade. Availability depends on the connected account, market and visible history.

**New listings appear automatically.** The extension reads the selected market, trading URL and instrument column in the exchange history. Screen reading requires no maintained list of coins. Contract multipliers matter, so 1000PEPE and PEPE remain separate. On Jupiter, the collateral can differ from the position asset. Each visible record carries its own ticker, even when the chart shows a different one.

- Open **Review** for recent activity and AI trade reviews. Select a market in **Public market** to inspect its data. Each live feature checks its required evidence, including order units, contract identity and price history.
- When the connected account and instrument match, the extension fetches recent activity from the exchange. Account checks use standard trading URLs without a query string or fragment. They cover BULK standard accounts, Pacifica in English, Phoenix in English (Cross, PDA 0, subaccount 0), Jupiter Perps and GMTrade. GMTrade requires a supported USDC-USDC market to verify the account and includes trades from all recognized pools. BULK and Phoenix return closed positions.
- If the account or instrument cannot be verified, or the API has too few records for a group review, the extension can show identifiable rows from the visible history table, labelled **Account unverified**. It skips order books, public prints, unfilled orders and hidden rows. A missing table, unfamiliar layout or ambiguous ticker can prevent display.
- While visible, the panel checks about every four seconds and reuses results for about 90 seconds. It shows up to 50 trades from the first API page or visible table. Pacifica can also show up to 50 funding records alongside fills. Automatic activity is temporary. [Trend reviews](#review-recent-trading-patterns) can use this preview. Journal totals and plan matching use separately imported history.
- Account lookups send the connected public address to the exchange API. The GMTrade history indexer is used only if access was already granted. Automatic activity never requests a signature or additional permission. Choose **Review** → **Turn off auto view** to disable it across tabs.
- When a BULK row omits the time zone, the panel can check up to 500 recent fills in one additional lookup. This requires an identified account and automatic activity enabled. If there is no match, selecting the row can fetch public BULK minute candles for the market and a window rounded to whole hours. The extension checks UTC and local time against the price range and volume on your device. A single plausible time is labelled as an estimate. Use **Change time zone** to correct it. If the time remains ambiguous, choose the time zone used by the exchange display. If a row has no usable date, select a dated fill or import your history.

### When Review is unavailable

**GMTrade.** The seven-column **Trades** layout has no explicit time column. Automatic lookup requires a recognized connected account, a supported USDC-USDC pool and previously granted access to the GMTrade history indexer. When manual import is the only option, the extension temporarily disables **Review** in the exchange panel.

**All five exchanges.** The same rule applies when the only available records are visible rows and the extension cannot read a trade time from any of them. The tab becomes available again when automatic activity loads or the panel recognizes a dated fill. One eligible fill supports an individual review. A group review needs at least two. The tab stays enabled if you have reviewable imports for this exchange. This check leaves your settings and permissions unchanged.

**To look up a different account or older activity**, click the Perp Atlas icon on a non-exchange tab and choose **Data → Public market → Trade review → Look up history by public address**. Enter the address and choose **View history without saving**. Phoenix also requires the trader PDA index. Use **Import from file** for an existing JSON file. [Manual imports](#import-history-into-trade-review) remain available in the dashboard while the panel tab is disabled.

## Compare a plan with executions

To compare a trade with your original plan on Pacifica, Phoenix, Jupiter or GMTrade, link the size field and, for a limit order, the limit price. In **Plans**, [fill the position from your account](#estimate-a-position-change) and keep tracking on. Check the account and direction, then choose **Save plan** before submitting. Saving is optional. Fills alone cannot recover the original plan.

Open **Saved plans** → **Find in exchange history** for eligible opening or increase plans. Select the order or fill and confirm. The extension reads the history again before saving its ID and supporting details to the plan. When the units cannot be compared, as with Jupiter’s rounded display size, the ID is for reference only. For a separate submission check on Jupiter or GMTrade, enter the public transaction link in the saved plan and allow the Solana RPC lookup. For BULK, compare the opening fills in Trade review.

Use **Trade review** to select the entry and a plan saved by the first fill. A normalized import may include a `planId`. For base-asset plans the comparison totals split fills and calculates the weighted average execution price. For USD plans it compares the filled notional. Jupiter records USD amounts. A partial exit changes the remaining position, while the original amount filled stays visible.

Open **Saved plans** after settlement to compare the realized result with the take-profit and stop-loss estimates. The difference includes size, entry, exit and verified costs. Multiple unmatched entries or conflicting IDs can prevent attribution. Review the underlying exchange records before accepting a link.

Historical pool quotes and margin requirements require separate records if they are missing from trade history.

## Check one submission result

1. For Pacifica, Phoenix, Jupiter and GMTrade, verify the account, direction and linked fields. Use a standard opening order or increase with no outstanding orders. Expand **Automatic submission check**. For Jupiter, enter the exact USD order notional. Collateral and rounded token sizes cannot substitute for it.
2. Choose **Save plan and check next submission**. Jupiter and GMTrade require Solana RPC read access. Use **Stop checking** to cancel. The extension never submits or signs orders.
3. GMTrade supports market orders on the English form. Use USD for BTC and ETH. SOL quantities require a full fill. Check limit orders manually.
4. After a standard order button activation before expiry, a new visible notification can supply a Pacifica order ID, Phoenix order coordinates or transaction link, or a Jupiter or GMTrade transaction link. The extension checks exchange history or finalized transaction details before updating **Saved plans**. Import history to reconcile fills.

Dialogs, competing candidates, account changes, unsupported notifications, and conflicting times or units can leave the check on hold. **Find in exchange history** remains available. Notification formats have not been verified on connected order screens.

[Jupiter margin analysis](docs/detail/jupiter-margin.md) requires historical isolated position records, settings, oracle updates and an independently recorded liquidation price. Missing evidence excludes the case from normal exits.

For AI pause suggestions, choose new entries, increases or both. Changing the selection turns off observation and extra pauses and clears the comparison log. All five venues remain observation-only pending [freshness measurements](docs/detail/order-control.md).

## Import history into Trade review

1. In the dashboard, select **Public market**, choose the exchange and open **Trade review** → **Look up history by public address**. Enter your public Solana address and choose **Load history**. For Phoenix, set the **Trader PDA index** as well. GMTrade also accepts a position address for Solana RPC lookup or a local transaction JSON file.
2. For BULK, choose **Verify fills and funding, then import into Trade review**. Pacifica saves verified fills and funding when loaded. For Phoenix, Jupiter and GMTrade, review the results, click **Import into Trade review**, then **View saved history**.
3. Under **Account**, select the source and subaccount. Filter by period, symbol and direction. Click a row marked **AI review** to see the assessment, fills and fees. Select **Back to history** to return to the list. Repeat the lookup and import to refresh the history.

BULK may report a weighted opening time after an increase, using the remaining size and the added size. Trade review uses the first fill as the opening time. When coverage is unconfirmed, totals include only verified positions. Choose **Load history** to refresh them.

When a partial liquidation falls between lot sizes, Trade review can use the reduction recorded by the surrounding funding balances if it is unambiguous and agrees with the balances and settlement. Trade details show both the original and verified sizes. Use **Load history** to refresh these records.

| Exchange | Which closes are saved |
| --- | --- |
| Phoenix | Select the last 100 closes or all loaded history when more than 100 are available. The extension requests fills across the selected PDA’s subaccounts and saves positions that reconcile with settlement totals. It assumes 1 USDC = 1 USD. |
| Jupiter | Only closes reconciled against the latest position for each position address qualify. Sizes are in USD. Borrow fees are separated from total fees and deducted once. |
| GMTrade | Only complete positions from a single owner qualify. The review shows gross P&L for every imported close and [trade net P&L](#gmtrade-fees-and-trade-net-pl) where costs can be verified. |

For these three exchanges, preview filters do not limit the import. Reimporting updates matching positions on this device and keeps other saved positions. The **Account** menu distinguishes **Exchange history** from **JSON**, even for the same public address. **Delete this account’s history** removes only the selected source, account and subaccount. There is no background sync.

When a normalized JSON file first supplies two or more events for the same exchange, account, subaccount and symbol at exactly the same time (including sub-millisecond precision), give each event its exchange execution order in `sourceOrder`. Supply all those values again when adding or reordering an event at that time. Use unique integers from 0 to 9007199254740991 within that group. Assign earlier fills smaller values.

### Streaks and holding periods

In **Trade review**, choose **Compare P&L after winning and losing streaks**. Select a run of two to five consecutive wins or losses. Only trades closed before the next entry on that account and subaccount can establish the streak. A break-even result interrupts it. Insufficient history or an ambiguous order of closes leaves the classification pending.

**Compare exits by holding time** keeps actual entries and opening fees fixed. It compares the recorded result with estimated exits after 5, 15, 30 or 60 minutes. Only positions with evidence for every selected period enter the comparison. The first five-minute opening at or after each target becomes eligible once that candle closes. Missing prices, unresolved additions or incomplete costs can exclude a position. Changing the selected periods can change the eligible set.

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

Similar-trade statistics from direct GMTrade imports are not saved with a plan. The GMTrade journal compares streaks, initial USD size after wins and waiting time after losses for the same account, market pool and side. It uses the four charges known from trade events at close. Each group opens its current position and prior closing receipts. First trades, break-even outcomes and missing fees or execution order appear separately. Verified trade net P&L is available in historical safeguard checks and timed exit comparisons. The detailed review of losses after a losing streak uses verified trade net P&L for the same account, pool and side. [GMTrade calculation details and sources (Japanese)](docs/gmtrade-history.md)

## Explore a market, a trade or an open position

Click a market or a row in the exchange’s own interface, or use **Pick candle** to inspect the exchange chart. Switch between **Simulator**, **Market**, **Pick candle**, **Review** and **Plans** without leaving the exchange. Market, candle and review views follow the selected ticker even when the URL stays the same. If the selector is absent, Perp Atlas checks the exchange URL. Conflicting selections pause market detection. Order estimates also require the market on screen to match the order URL. Returning to **Simulator** restores the controls and scroll position for the same market. Editing a linked size field on the exchange updates the estimate.

**Move and resize the panel.** Drag the title bar to move the panel and a corner to change its width and height. The browser remembers your layout for each exchange. Double-click an empty part of the title bar to reset it. For keyboard control, focus the dots at the top left or the grip at the bottom right and use the arrow keys.

**Review** shows win rate and net P&L for up to 100 recent closes when a single imported source and account match. It also shows the last plan manually saved in this panel. In the public beta, full charts, trade details, saved plans, AI confirmation and realized P&L entry open in the same panel. Use **Back** or Esc to return to your previous position. Use **Widen** for larger tables and **Market, data & AI settings** to change the market or data source. Select a source to view or copy its URL.

**Review a specific entry or exit.** In **Review → Full trade review**, select a position in your imported history. **AI trade review and evidence** opens at the closing fill for a closed position or the entry for an open one. Switch between **At open** and **At close** for a closed trade. Each change selects a different fill and can start a new review. Collapsing and expanding the same review uses no additional request.

| On the exchange | What appears in Perp Atlas |
| --- | --- |
| Select a closed candle | The market and news at that close, an optional backtest and any matching imported fills. |
| Click the current market name or switch markets | **AI review**, **CoinGecko** and **Related news** for the selected symbol. |
| Open order or trade history and click a fill | The trade time, available P&L and [a review of the decision and what followed](#review-a-trade). **Position details** opens a matching imported trade. For a verified single entry and exit, **Compare 15, 30 and 60 min exits** checks available candles on BULK or on verified Pacifica and Phoenix markets. |
| Open Positions and click a row | A snapshot of the selected position. Where available, see the distance from mark to liquidation. Type a hypothetical exit price or use **−1%** and **+1%** to change it without editing the exchange order. |
| Return to a supported order field | Your pre-trade estimate and the settings for that market. The first link to a size field requires your selection. |

The panel reads recognized rows, including their visible units. A row with missing or ambiguous information may have no estimate. Select a row again to refresh its snapshot. Price scenarios assume a full exit before fees, funding and slippage. Timed comparisons use the first five-minute candle opening at or after each target time and require a closed candle with positive volume. **Change** compares gross P&L with the original exit.

If you imported history before upgrading, open **Trade review** with **Data** set to **Public market** once. The extension builds a local lookup from your imported fills. It does not assume that the imported account is the wallet currently connected to the exchange. The comparison button requests public candles for the relevant market and UTC day. Trade IDs, position sizes and wallet addresses stay out of those requests.

## Inspect a candle without leaving the exchange

If the panel says the symbol or chart is still loading, wait for both to appear and try again. You can switch directly to **Pick candle** while choosing a size or price field.

1. Click **Pick candle** in the trading panel. When the button turns orange and reads **Picking candle**, click a closed, standard candlestick on the exchange chart. Click **Picking candle** again or press Esc to cancel. Selection mode ends automatically after 30 seconds. Outside this mode, ordinary chart clicks leave the panel alone.
2. Check the UTC interval. The [three review sections](#fundamentals-and-market-data) use the close as their cutoff. Expand **Exchange and spot prices** for the open, high, low, close and volume comparison. If the candle is still forming, wait for it to close.
3. Choose **Backtest this candle**. With no linked order, it compares $1,000 and $500 positions held for 15 minutes in similar five-minute spot conditions. It uses up to three days of prices through the selected close. With a linked estimate, choose **Backtest with order settings** to use your sizes and rules.
4. Read **Simulated net P&L**. Compare **Wins / total**, **Average** and **Worst 10% avg.** after assumed costs. Open **Method and cost assumptions** for the details. If no setups qualify, choose another candle or change the conditions in **Backtest details**. These results describe past setups and cannot predict a profit.
5. **Pick candle** stays visible so you can select another candle. Choose **Candle** to reopen the previous result. If you changed your order, check **Simulator** and select **Candle** again.

When the exchange prices and one imported account match, the panel shows the first 12 execution legs in that interval. Fills exactly at the end belong to the next candle. A reversal has two legs. Where verified, net P&L covers every position fully closed in that candle, including those outside the 12 displayed legs. Direct Jupiter imports show USD sizes. For direct GMTrade imports, **Trade net P&L** shows the total and the number of closes with verified costs out of all closes in the candle.

If the spot feed returns HTTP 429, wait a moment and click **Candle** to retry the same interval. You can still inspect imported fills when the exchange prices match.

Choose **Position details** on a closing leg or a matched exchange history row to open the full position in the same panel, even if it falls outside the last 100 closes. The one-use link expires after 60 seconds. It contains no wallet or trade IDs. Refreshing market data keeps the selected position. If you reload the exchange page or replace the imported account, select the trade again on the exchange.

## Estimate an order before placing it

Open a supported trading screen such as [BULK SOL-USD](https://app.bulk.trade/trade/SOL-USD) and choose **Simulator**. You can start without connecting a wallet or linking the order form.

1. Choose **Manual**. Select long or short and enter a quantity in the asset or a notional in USD. Leave the entry price blank to follow the market. Enter a price to try a different entry or if no quote is available.
2. Check **Take profit (%)** and **Stop loss (%)**. The defaults are 2% and 1%. The panel estimates P&L at each exit using a 0.035% fee and 0.02% slippage per side, with no hourly holding cost by default.
3. Under **How did it perform?**, check average P&L, win rate and the number of trades. Each historical trade uses the same USD notional at the price available then. By default the panel looks for similar five-minute spot moves and volume and tests a 15-minute holding limit. With fewer than ten usable matches, the panel tests entries on the hour over the last 72 hours, then every 15 minutes if needed. These scheduled tests can run on perp data alone when the spot feed is unavailable. The panel uses the first sample with at least ten completed trades, regardless of profit. If all samples fall short, it shows the largest available count and flags insufficient data.

In the public beta, choose **Test other conditions with AI** when at least ten entry signals are available. Compare your plan and the AI pick by win rate and average P&L after costs. Both figures use the same market signals. If AI picked your own setup, the panel shows it once.

- If the alternative improved the result, the panel highlights the changed settings and shows the gain in average net P&L as a percentage or an amount. Otherwise, it highlights your plan if it stayed profitable.
- If neither setup made money after costs, the panel says so. It reports too few trades and mixed results separately.

Expand **Test details** for the breakdown of 800 default combinations of direction, entry time, holding time, target and stop. AI picks one of up to four candidates using only the first 70% of the timeline. The comparison uses signals from the remaining period where both setups could be tested. Each setup needs at least ten trades overall, five in the selection period and three in the test period, including at least three shared test signals.

The panel checks each setup’s average on shared test signals and again across all its trades in the test period. A profit requires both averages to be positive. An improvement also requires a higher displayed average on shared signals. If both setups break even or lose money on both checks, the result is no profit. The full-period ranking uses hindsight and has no effect on the verdict.

**Save your estimate.** Open **Plans** to check your entry, target and stop. Choose **Save plan** or **View backtest**. To adjust holding time and costs, open **Simulation settings, accounts and alerts → Timing, costs and saved settings**.

**Compare with your own trades.** If imported trades match the market, direction and similar price and volume conditions, **My results in similar markets** appears under **Trade plan**. Choose **View matches** to inspect them. **Compare my results with AI** requires at least ten eligible results in each group and verified market and cost data. To review past trades on their own, open **[Review](#review-a-trade)**.

**Optional exchange link.** Choose **Order form**, click **Select order size field**, then click the exchange’s size input. The panel detects the unit and asks for the side when needed. On GMTrade, select **Size**. On Jupiter, choose **Select Amount (collateral) field** and click **Amount**. The extension uses the position size displayed on the order button. To use a limit price, select that field separately. Returning to **Manual** unlinks the fields and restores your typed size, side and price.

Estimates depend on the price reference and cost assumptions. They cannot guarantee an execution price or account for every liquidation or liquidity constraint. Perp Atlas does not sign transactions or submit orders.

## Automatic reminders

With [auto view](#view-history-without-saving) on, a reminder appears at the top of every panel tab after **5 fills in 5 minutes** or **3 losing closes in 30 minutes** on the selected market. Partial closes count when available. BULK and Phoenix automatic previews only report closed positions, so both checks use closes there. The threshold requires distinct timestamps. If both apply, the loss reminder takes priority. Choose **×** to dismiss it.

The check runs locally on up to 50 dated trades from one source, either recent exchange activity or the visible history table. Exchange losses use gross P&L. On-screen losses require a value explicitly marked as realized, and the account may be unverified. Imported history, funding and unfilled orders are excluded.

Reminders need no loss limit, make no extra network or AI requests and never block orders. **Review → Turn off auto view** stops both automatic history lookups and these reminders.

## Check order safeguards

**This build passes all orders through on all five exchanges.** The production freshness limits for positions and history have yet to be measured. Enabling checks lets you inspect source timestamps and request duration. It does not pause orders or automatically save plans from order clicks. The five-second local expiry is an additional ceiling for a calibrated route. [Exchange-specific clock evidence](docs/detail/order-control.md)

For optional account-wide loss alerts, link the exchange order field and open **Plans → Simulation settings, accounts and alerts → Account and loss alerts**. Enter the **Public trading account address**. For a cooldown, set **Loss on close that triggers a pause (USD)** and **Pause duration (min)**. All five exchanges support setting a daily loss limit and its time zone. Choose **Enable in this tab** to send your public address to the exchange or its indexer. Use **Disable** to stop. Saving settings does not enable checks in a new tab.

The following table describes the controls the extension recognizes for observation.

| Exchange | Rule settings | Eligible order controls |
| --- | --- | --- |
| BULK | Daily limit and cooldown | Master account and regular base-asset market or limit orders. The reversal check requires a quantity on the confirmed market grid that exceeds the open position. |
| Pacifica | Daily limit and cooldown | The standard button can open a confirmation dialog or submit the order. The extension lets the click through and saves no automatic plan. |
| Jupiter | Daily limit and cooldown | Opening or adding to the identified long or short position. Link the collateral **Amount** field and check the base size on the button. |
| Phoenix | Cooldown and choice of daily limit | On the English **Cross** ticket, set **Trader PDA index** and **Subaccount index** to 0. Base-asset **Place Order** clicks qualify for entries, additions, and reversals that still exceed the position after rounding down to market lots. The check pages through the selected subaccount’s history to verify losses over the last 24 hours and assumes 1 USDC = 1 USD. Other account scopes support history review only. |
| GMTrade | Cooldown and choice of daily limit | Choose **Allow access to GMTrade history**. On the English SOL, BTC or ETH market with [USDC-USDC] market or limit ticket, set **Size** to the base asset and leave **Take Profit / Stop Loss** off. Only long or short entries and additions qualify. The cooldown uses [trade net P&L](#gmtrade-fees-and-trade-net-pl) from complete SOL, BTC or ETH closes across pages of the owner’s indexer history. |

On all five exchanges, the posting-day limit adds realized cash across the account’s markets from local midnight. A verified crossing stays active until the next local day, including after a recovery. Phoenix and GMTrade also offer the final-close basis, which assigns the position’s full result to its closing day. Missing history, an unverified funding claim or an unresolved ordering can leave the daily rule unverified. The cooldown calculation checks verified losses separately.

## Track daily P&L and set a loss limit

Open **Plans → Simulation settings, accounts and alerts → Include realized P&L in the plan**. Choose the local time zone and **Enter realized P&L** to save today’s result alongside your plan. Enter losses as negative amounts. Manual amounts never trigger reminders.

For automatic tracking, open **Account and loss alerts** in the same settings. Enter the public trading address and time zone. Phoenix also takes the trader PDA and subaccount indices. GMTrade requires access to its history indexer. Tracking sums posted cash across all markets of the selected account through the observation time. Saved plans retain the source, account, day boundaries and exact baseline. Missing coverage and unverified GMTrade funding claims withhold the projection.

The daily projection requires a linked USD market order that opens a new position, a verified account with no working orders and eligible settlement data. It adds the average of the worst 10% of same-day net receipts from matched cases to today’s P&L. Previously posted costs stay in the baseline. A manual simulation saves the daily amount without projecting a total.

On BULK, **Track daily P&L only** sends your public address to BULK and may retrieve fills, settlements and funding history from earlier days to verify today’s total.

- **Track daily P&L only** applies the verified total to the downside estimate without pausing or recording order clicks. Saved plans retain the amount, source and observation time.
- To check the daily loss limit, enter a positive USD amount and click **Enable in this tab**. Orders pass through in this build. **Disable** stops tracking in this tab. Re-enable checks after a restart.

BULK counts realized changes on reductions and closes, signed fees, rebates and funding when posted across the master account’s USD markets. It excludes open P&L, transfers, isolated accounts and subaccounts. History expires after at most 30 seconds. Incomplete records leave the total unavailable. Manual entries never trigger safeguards.

Switching accounts clears any manual fallback and invalidates the previous entry form. Deleting a saved account’s settings stops checks in every tab using that account. Updating a saved limit leaves tracking-only tabs in tracking mode.

## Track a BULK order and match its fills

1. Start with a plan that already contains a BULK order click. This build does not automatically save clicks or capture order responses. For an estimate saved manually by the first fill, select the entry fill and the plan in **Trade review**.
2. Open **Trade review** for BULK in public market mode. Enter the BULK master account’s public address, choose **Load history**, then **Verify fills and funding, then import into Trade review**. If there are saved clicks for that account, the import also checks open and completed orders.
3. In **Saved plans**, look for **BULK · Order ID matched to response**. A recorded response must identify the same order as the exchange history. A click alone cannot establish this link.
4. If **BULK · Plan unmatched** appears, compare the full ID under **Possible order IDs** with BULK before choosing **Confirm order ID**. A suggestion alone never links a trade. **Unlink order ID** clears the link and prevents the saved response from linking it again.
5. Import again to refresh status. A confirmed ID groups split fills. Partially filled orders show the remaining amount separately. Orders canceled without fills and rejected orders have no realized P&L.

An automatic link requires a unique match in independently retrieved order records. A P&L comparison also requires verified fills for that order, including the filled size and weighted average price, and a reconciled close. If the order feed is unavailable or the fills disagree, the comparison stays unavailable. Status reflects the last lookup. Deleting the account’s imported history clears the associated order records, response IDs and links.

Perp Atlas does not modify outgoing requests, sign transactions or place orders. A recorded click alone cannot establish whether BULK accepted or filled an order.

## Language and data

On first use, the interface opens in English unless Chrome’s display language is Japanese. To switch, save any unfinished plan, use the language button at the top right of the dashboard, confirm and refresh existing exchange tabs. The choice is saved in that Chrome profile. Exchange controls, custom rule names and imported text keep their original language. The extension listing and toolbar tooltip follow Chrome’s own language.

Plans, rules and imported history stay in the browser. Live prices use public data providers. Automatic activity is enabled by default. Automatic and manual lookups send the public address to the relevant data provider. The optional local API is only needed for additional market context, on-demand commentary and optional local AI explanations.

## Build and verify a release

Use Node.js 24, npm, Python 3 and Chromium for development. Run these commands from the repository root. Loading the unpacked extension does not require this setup.

```sh
npm ci
npx playwright install chromium
npm run package
```

The build creates `dist/perp-atlas-0.39.2.zip` with `manifest.json` at the archive root. This is the local edition. Use the public beta download for hosted news analysis.

For release checks, run `npm run package:release` to build and verify the local ZIP, hosted beta ZIP and offline demo. Run `npm run check:release -- --browser` to test both packaged editions and the demo in Chromium. Packaging leaves the hosted service unchanged.

To check a public exchange screen, run `npm run test:chart-live -- pacifica --symbol=BTC --journey`. Choose `bulk`, `pacifica`, `phoenix`, `jupiter` or `gmtrade` and pass the ticker of a listed perpetual market with `--symbol`. In a temporary profile, the test selects a 5-minute candle, zooms and pans the chart, then selects a 15-minute candle. It checks UTC times, OHLC and the cutoff for similar trades. It then changes the size on the same ticket and compares both sets of exit estimates with the saved plan. On Jupiter it changes collateral and checks the displayed position size. The test runs without connecting a wallet, reading account history or placing an order.

For targeted checks, see [formal verification](verification/README.md), the [market API](server/README.md), [exchange integration notes](docs/exchange-integration.md) and the [distribution checks](docs/detail/distribution-regressions.md). The optional history and account checks use the access and data sources described above.
