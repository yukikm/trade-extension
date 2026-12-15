# Perp Atlas market API

Run the API on the same machine as your browser. From the repository root, use Node.js 22.13 or later. The default setup needs no additional packages.

```sh
node server/market-api.js
```

The server listens on `http://127.0.0.1:8787`. Keep the default port when selecting the local API in the extension’s **Public market** view. For standalone use, set `PORT` to change it.

## Authentication

Set `COINGECKO_PRO_API_KEY` to use the Pro host and authentication header or `COINGECKO_DEMO_API_KEY` for Demo. If neither is set, the server treats `COINGECKO_API_KEY` as a Pro key. With no keys, it queries the public host anonymously. News and historical coverage vary by plan. Pass keys to the server process. To load an environment file, run `node --env-file=.env server/market-api.js`.

## REST API

For tickers outside the spot pool registry, the server checks the target token against GeckoTerminal search results. Dynamic candle market IDs use `gt:<ticker>:<network>:<pool>`. The server repeats the search and accepts only the same pool. Asset snapshots and public articles also accept `asset:<ticker>`. Timestamps are UTC Unix milliseconds. Prices and volume are in USD. Replace the market ID in the examples to query another market.

| Market ID | Pool for five-minute candles | Asset for aggregate prices, volume and articles |
| --- | --- | --- |
| `orca-sol-usdc` | Orca SOL/USDC on Solana | Solana |
| `orca-cbbtc-usdc` | Orca cbBTC/USDC on Solana | Bitcoin |
| `uniswap-weth-usdc` | Uniswap v3 WETH/USDC on Ethereum | Ethereum |
| `orca-bonk-usdc` | Orca BONK/USDC on Solana | Bonk |

BTC and ETH candles use USD values of wrapped assets. They may differ from aggregate prices of the underlying assets or exchange indices. The server skips candles if it cannot verify the token and quote addresses and CoinGecko ID. Each market has its own cache and correction history.

| Operation | Request |
| --- | --- |
| Aggregate spot price and 24-hour volume | `GET /v1/markets/orca-sol-usdc/snapshot?quote=USD` |
| Spot and perpetual metrics for a specific contract | `GET /v1/markets/orca-sol-usdc/snapshot?quote=USD&venue=pacifica` |
| Five-minute Orca candles | `GET /v1/markets/orca-sol-usdc/bars?quote=USD&intervalMs=300000&from=1796516700000&to=1796517300000&knownThrough=1796517310000` |
| Public articles about SOL | `GET /v1/markets/orca-sol-usdc/materials?from=1796516700000&to=1796517000001&knownThrough=1796517000000` |
| Market commentary | `POST /v1/commentaries` |

The candle interval `[from,to)` must start and end on five-minute boundaries and span at most 1,000 intervals per request. The server looks up the network, pool and token address in the shared [asset registry](../extension/spot-series.js). Each response identifies the sources and units for spot prices and volume.

### Contracts and units

For `snapshot`, set `venue` to `bulk`, `pacifica`, `phoenix`, `jupiter` or `gmtrade`. Omit it for spot data alone. When supplied, the `contract` field includes the contract version, effective period, spot pool, exchange market ID, quote currency, size unit and multiplier. The effective start date marks the beginning of verified [contract registry](../extension/contract-registry.js) coverage. The server does not apply the contract to earlier fills.

The server matches the exchange site to CoinGecko’s exchange record and verifies the underlying asset, quote currency and perpetual contract for each ticker. A unique match on market, symbol and index in `/derivatives` and a verified public trade on the exchange are required. The response then reports the last price, unit, event time and retrieval time from each source.

`pricePerUnderlying` gives the price per unit of the underlying asset. One Pacifica kBONK represents 1,000 BONK. Divide its price by 1,000 and multiply its quantity by 1,000. The response distinguishes USD spot prices from USDC fills. See the [CoinGecko API specification](https://github.com/coingecko/coingecko-api-oas/blob/c48b4b2299bc74a4c9135438ddfb87aa968027e3/pro-api.json#L4872), [Pacifica contract specifications](https://docs.pacifica.fi/trading-on-pacifica/contract-specifications/market-specifications) and [Pacifica unit checks](https://github.com/nemanull/arbitrage-observatory/blob/ea99d6df18a145a2fa906ce049f80e5484902e02/docs/profiles/pacifica/rest.md#L90).

The server reports `gaps` for ambiguous names, missing listings, contract version boundaries and unverified multipliers. It defers conversion to contract counts for Jupiter USD notionals, unspecified GMTrade pools and unverified BTC or ETH index quantity precision. CoinGecko funding rates lack a verified period and unit, so the server reports the missing rate separately from any fill price it could verify. See [GMTrade units by market](../docs/gmtrade-history.md).

### Timing, revisions and coverage

The extension combines concurrent local candle requests for the same market and interval into one request with `knownThrough=latest`. The API returns its current set of revisions. The extension selects the available revisions and coverage for each original query time. For numeric `knownThrough` values, the API filters on the server.

The first backfill of a closed candle records the revision and assumes the close was available at the end of the interval. Subsequent changes carry their actual observation times. Revisions after `knownThrough` are excluded.

Each process keeps the latest 12,000 candles per market and up to 16 revisions per candle. Revalidating dynamic pools every five minutes preserves history for the same pool. A process holds up to 32 market IDs, including `asset:<ticker>` aliases. At capacity, new IDs return HTTP 503 (`market_capacity`). Existing histories remain available for revalidation and updates. Failed initial lookups consume no slots. Restarting clears the history and frees all slots. The next backfill marks closed candles as `assumed`.

For each headline version, the server uses the publisher’s update time or the first time the service observed that version. The same rule applies after a restart. A publication time in range with no verifiable headline at the time yields `headline_version_unavailable`. Periods older than the accessible feed get `archive_unverified`. If a retrieval limit or network failure interrupts pagination, the unverified range includes the timestamp of the oldest article retrieved.

The server combines in-flight requests with the same destination and parameters. It reuses `snapshot` responses for 30 seconds and `bars` and `materials` responses for 60 seconds. These intervals govern local refreshes. Check the observation times, `coverage` and `gaps` for each interval. If a refresh fails and a previous value exists, the server returns it with `freshness=stale` and the original retrieval time. Without a previous value, rate limits return HTTP 429, retrieval failures 503 and timeouts 504. Responses omit keys and raw upstream error bodies.

## Market commentary

Commentary is off by default. Start the server with `COMMENTARY_ENABLED=1` and `OPENAI_API_KEY`. When a user requests commentary, the server sends only approved numbers and timestamps to `gpt-4.1-mini`. It does not cache commentary or log inputs or outputs.

```sh
curl -sS http://127.0.0.1:8787/v1/commentaries \
  -H 'Content-Type: application/json' \
  -d '{"market":"orca-sol-usdc","asOf":1796517002000,"metrics":{"spotReturnPct":"0.43","volumeVsMedianRatio":"1.16","baselineBarCount":12}}'
```

## AI comparison explanations (v2)

This feature is off by default and runs independently of market data and commentary. For personal use, set `OPENAI_API_KEY` in `.env` and run the following command.

```sh
EXPLANATIONS_ENABLED=1 node --env-file=.env server/market-api.js
```

Allow the local connection in the extension dashboard and enter the pairing code printed in the terminal. Keep the OpenAI key on the server. An interactive terminal generates a code at startup. For a fixed code or a noninteractive session, set `EXPLANATIONS_PAIRING_CODE` to an unpredictable value such as the output of `openssl rand -hex 16`. Use 16–128 printable ASCII characters without spaces. Keep the code and `.env` private. Run only one personal server process over loopback on the same computer.

| Endpoint | Contract |
| --- | --- |
| `POST /v2/pair` | Checks the JSON body `{"code":"…"}` and returns `token`, `expiresAt` (UTC Unix ms) and `remaining` (the `standard` and `detail` counts). Sessions expire after one hour or on server restart. |
| `GET /v2/quota` | Returns the current `remaining` counts without calling the model. |
| `POST /v2/explanations` | Use a new UUID v4 for `X-Request-Id` on each request. Send up to 4 KiB of JSON containing only [allowed classifications](../extension/explanation-contract.js). Returns `explanation` and `remaining`. |
| `POST /v2/unpair` | Revokes the session and stops waiting for pending responses. Data already sent cannot be recalled. |

All endpoints except pairing require `Authorization: Bearer <token>`. The five standard questions cover size differences, plan deviations, market comparisons, similar trades and pause replay. They use `gpt-6.1-terra` with reasoning disabled, a 15-second timeout and up to 400 output tokens. The separate detailed comparison after a losing streak uses `gpt-6.2-sol` with low reasoning, a 15-second timeout and up to 600 output tokens.

The OpenAI Responses API receives only classifications, fixed instructions and a schema. The server checks results against the evidence and suppresses refusals, incomplete results and inconsistencies. It never switches models or retries automatically.

All sessions on a device share 10 standard requests and two detailed requests per UTC day, with one request in flight at a time. The rolling seven-day budget is USD 10. Using the [standard rates in the design](../docs/detail/ai-explanations.md), the server reserves the cost of a conservative input token estimate based on bytes sent plus the maximum output. It reconciles the reservation against actual token usage, excluding discounts and taxes. When the cost is unknown, as after a connection failure, the reservation remains. Resubmitting the same request ID cannot trigger another model call.

| HTTP status | Reason |
| --- | --- |
| 401 | Authentication failed |
| 409 | Duplicate request |
| 429 | Quota, concurrency or upstream rate limit |
| 503 | Disabled feature, invalid response or connection failure |
| 504 | Timeout |

The CLI stores only the device-wide quota name, request ID hash, acceptance time, standard or detailed classification and cost in millionths of a US dollar in `~/.perp-atlas/explanations-usage.json`. The next reservation removes records older than seven days. The ledger excludes inputs, outputs and credentials. OpenAI requests specify `store: false`. [OpenAI’s data retention rules](https://developers.openai.com/api/docs/guides/your-data), including abuse monitoring, apply separately.

## Public comparisons on Cloudflare Workers

The v0.39.1 beta sends one `POST /v2/public/explanations` when a user requests a comparison with enough data for AI selection. The Worker checks the pinned extension origin, request ID and the [eight allowed comparison formats](../extension/explanation-contract.js). It accepts categorical fields only. The model key stays in Worker Secrets. This path needs no invite, authorization token or allowance check. Simultaneous identical requests share one in-flight response. The comparison service keeps no completed results or usage ledger.

For `strategy_select`, the extension tests setups locally and shortlists up to four using the first 70% of the time window. Candidates need five early trades. OpenAI receives only early performance ranks, P&L signs and sample size bands. It returns a candidate and a selection criterion. The extension calculates win rates and average net P&L locally on the same later signals for both setups. A verdict requires at least ten trades per setup overall, five early and three later, with at least three shared later signals. Exact settings, prices, amounts, timestamps and identifiers stay on the device.

Earlier clients can still use `bracket_compare` to explain exit-only comparisons. In v0.39.1, opening the exit-only table uses the same local candles without another model request.

The public route has no application-level count or spending cap. The extension ID is public and an origin header cannot authenticate callers. Increased traffic can increase operator costs. Provider limits can still interrupt requests. Run `npm run worker -- deploy-code` to update the Worker while preserving existing secrets. Run `npm run worker -- package` to build the hosted ZIP.

## Invite-only comparisons on Cloudflare Workers

The following pairing and quota settings apply to legacy clients and the separate invitation-only tools.

The comparison API launched at `perp-atlas-explanations.perp-atlas.workers.dev` on December 10, 2026. The dedicated routes below also depend on licensing and configuration. The root page and the `/v1/` market and commentary routes return 404. The extension adds only this host and pins its [ID derived from the public key](../scripts/beta-identity.js). The extension ID is public. Give each user their own invitation code privately.

### Manage the Worker

1. On the administrator’s computer, run `npm ci` and `npx wrangler login`. Verify the account and subdomain. For comparisons, only `OPENAI_API_KEY` is needed from the project’s root `.env` file.
2. Use a unique administrative label for each new user, as in `npm run worker -- invite beta01`. Only the administrator keeps `~/.perp-atlas/worker-invites/` and its `.json` files (mode `0600`). Existing files are never overwritten.
3. Run `npm run worker -- deploy` for the first deployment and to update invites or keys. It sets the API key and an allowlist built from all invite files on that machine in Worker Secrets. **Deploying from another machine revokes any invitations absent there.** The command uploads random user IDs and SHA-256 hashes of the codes. Names and raw codes stay local. An empty list disables connections. **For code-only updates, use `npm run worker -- deploy-code`.** This [preserves existing settings](https://developers.cloudflare.com/workers/wrangler/commands/workers/) and skips reading invites or updating secrets.
4. Run `npm run worker -- check beta01` to test pairing and unpairing without calling the model. To revoke an invite, rename its file to end in `.json.disabled` and redeploy. If other invites remain, verify that the old code and sessions return 401 and other users’ quota requests return 200 once changes propagate. Revoking the last invite makes pairing, quota checks and generation return 503 (`explanations_disabled`). A still-valid session can unpair with 200, then receives 401. To reissue, keep the disabled file, run `npm run worker -- reissue LABEL` and then `deploy`. The active file holds only the new code. The user ID and quota carry over. Old sessions may still work until the change propagates. Never reuse a code.
5. Run `npm run worker -- package` to build `dist/perp-atlas-0.39.1-beta.zip`. Only users of invitation-only tools need a code. Share each code privately. If the account or host changes, update the endpoint in the [management script](../scripts/worker.mjs) and rebuild the ZIP.

The [Worker](worker/index.js) centralizes authentication and usage checks in a single SQLite-backed Durable Object. Sessions last one hour. Each source can have up to eight authentication failures per fixed minute. The application does not store raw IP addresses or session tokens in plaintext.

Each invitation has the daily limits above. Invited sessions share the seven-day USD 10 budget for these authenticated routes. The Worker reserves the maximum cost before sending a request and retains the reservation if the result is unknown. If processing stops unexpectedly, the concurrency lock expires after 30 seconds. Usage and active sessions survive Worker restarts. Actual charges may differ from the application’s estimate.

### Test the Worker

- `npm run test:worker` checks the Worker in Miniflare, SQLite, the local API, ZIP and Chrome UI without a live model.
- `npm run test:simulator:beta` tests the packaged ZIP on synthetic trades with a simulated server.
- `npm run worker -- preview` verifies the ZIP and the public route’s preflight response without calling the model.
- `npm run worker -- browser` sends one paid size comparison from the ZIP using synthetic data. The legacy `npm run worker -- live beta01` test sends six paid examples with a dedicated invitation.

You can reproduce load from 20 users on one market or across 15 markets, invite revocation and reissue, budget exhaustion and failure recovery offline. See the [beta load tests](../docs/detail/beta-load.md) for commands, measurements by source, cost and rollback.

## Self-host the Node.js service

Use a dedicated HTTPS host with a reverse proxy for TLS termination. Keep the server bound to `127.0.0.1`. Run one dedicated process and configure the following variables on the server only.

- Set `EXPLANATIONS_ENABLED=1` and `OPENAI_API_KEY` to enable the model.
- Set `EXPLANATIONS_INVITES_FILE` to the absolute path of a private JSON file outside the repository and distribution. Use a regular file of at most 64 KiB with owner-only read and write permissions (`0600`). Symlinks are rejected.
- Set `EXPLANATIONS_EXTENSION_ORIGIN` to `chrome-extension://` followed by the 32-character extension ID. Separate multiple origins with commas. Confirm the pinned ID for the HTTPS ZIP in `chrome://extensions/`. Wildcards are rejected.

The invite file is an array of `user` and `code` pairs. Each `user` is a UUID v4. Each `code` uses 32–128 letters, digits, hyphens or underscores. Both fields must be unique. This command creates one initial entry in a private directory and refuses to overwrite an existing file.

```sh
node --input-type=module -e '
  import { randomBytes, randomUUID } from "node:crypto";
  import { writeFileSync } from "node:fs";
  const invite = { user: randomUUID(), code: randomBytes(32).toString("base64url") };
  writeFileSync(process.env.EXPLANATIONS_INVITES_FILE, JSON.stringify([invite]), { flag: "wx", mode: 0o600 });
'
```

Generate fresh randomness for each participant and give them only their code. Rotate a code by replacing `code` for the same `user`. Revoke access by removing the entry. Update the file by replacing it with a temporary file. The server rereads it during authentication and before returning each model response. Deleted or changed invitations invalidate existing sessions. A missing file, invalid format or incorrect permissions disable all access without falling back to the personal code.

Per-user daily limits and the one-request concurrency limit persist across reconnections and code changes. The seven-day budget is shared. A separate ledger at `~/.perp-atlas/explanations-beta-usage.json` identifies each participant only by `user`.

Forward only the four `/v2/` routes above and their preflight requests. Set the upstream `Host` to `127.0.0.1:8787` or the configured port. Preserve `Origin`, `Authorization` and `X-Request-Id`. Disable automatic retries, caching and logging of bodies, credentials and queries. Rate-limit each source. In invite mode the server also rejects `/v1/`. Build the extension with `npm run package -- --explanation-origin=https://ai.example.org`, replacing the example host with your dedicated HTTPS host.

## Verify the APIs

- `node --test test/market-api.test.js` starts a loopback HTTP server with fixed CoinGecko and model responses. It covers revisions, gaps, concurrent requests, publication timing and failures after cache expiry. See the [market data and optional commentary contract](../docs/detail/market-api.md).
- `node --test test/explanations-api.test.js` uses fixtures for authentication, all six contracts, refusals, incomplete responses, duplicates, quotas, cost reconciliation across restarts, invite rotation and revocation, and concurrent reservations by several users.
- `node --env-file=.env scripts/check-explanations-live.js` is a **paid developer test** that sends six synthetic examples to OpenAI. It uses neither extension trade history nor the normal usage ledger.

## News for a selected candle in the invitation build

The same host accepts `GET /news/v1/markets/{market}/materials` for the UTC interval of one closed candle on a verified asset. The device sends only the market ID, start and end times and a news-specific code. Trade and AI explanation data stay out of this request. Each invitation permits 12 requests in the 60 seconds starting with the first request. CoinGecko may also limit requests.

Run `npm run worker -- news-invite LABEL` to create a news invitation. The local `~/.perp-atlas/news-invites/LABEL.json` is for the designated user. After deploying the code to the approved host, run `npm run worker -- deploy-news-access` to update the list of active news code hashes. Set `NEWS_COINGECKO_PRO_API_KEY` or `NEWS_COINGECKO_DEMO_API_KEY` in the deployment environment according to your plan. The Worker keeps the market data key in its secrets. This setup also supports a news-only deployment.

To revoke a code, rename its file to end in `.json.disabled` and update the list again. Use `news-rotate LABEL` to rotate an active code or `news-reissue LABEL` to reissue a revoked invite. Users can select **Remove news code** in the analysis view to remove the saved code on their device.

### Optional feature permissions

On the local server and invitation Worker, set `ASSISTANCE_FEATURES` to a comma-separated subset of `direction,size,behavior,news,chat,pause`. All are disabled by default. `POST /v2/assistance` validates the request contract for each feature. Existing comparison explanations use `POST /v2/explanations`. Users must also grant permission for each enabled feature and confirm each submission on the device. See [request fields and cost limits](../docs/detail/ai-explanations.md).

## Fundamentals, sources and AI analysis

Each review of a market, closed candle or trade loads [CoinGecko history](https://docs.coingecko.com/reference/coins-id-market-chart-range) and [Crypto Briefing](https://cryptobriefing.com/api/docs/) in parallel for the same asset. Publisher articles have links to the originals. Stories and official announcements can appear as attributed summaries without a link. When Crypto Briefing coverage is sparse, the service can request one page of [CoinGecko news](https://docs.coingecko.com/reference/news) with an eligible paid key. These headlines are only for display. A single market history request covers the 172 hours before the rounded hour and, for intraday searches, up to seven days afterward. Market history and supplemental news share the CoinGecko daily limit. For older dates beyond the Crypto Briefing archive, the public Worker checks the [crypto.news archive](fundamentals-collection.md) and returns matching links. The service keeps a temporary snapshot for each search and never reuses it across searches.

Omit `symbols` in `FUNDAMENTALS_LICENSE` or set it to `"*"` to cover all symbols. If the feed license limits coverage, supply an array of authorized symbols. For unregistered tickers the server verifies the selected symbol through spot pool search using CoinGecko in the public beta and GeckoTerminal elsewhere. It requests articles only when the underlying asset maps to a unique CoinGecko ID. Search and AI generation are disabled by default. Review the [search and licensing settings](fundamentals-collection.md) and run `npm ci` before starting.

### Cloudflare public beta

The [v0.39.1 public beta](https://github.com/yukikm/trade-extension/releases/tag/v0.39.1-beta) ZIP built with `npm run worker -- package` pins the endpoint and extension ID. Installation grants access to that HTTPS host. Users do not enter a pairing code. Selecting a market, closed candle or dated trade starts a search. The panel shows **AI review**, **CoinGecko** and **Related news**. Auto review is on by default. Users can turn it off in the dashboard before opening a review or from the panel for later selections. This preference persists across tabs. The server advertises `reviewDetail: true` on review searches. New clients send `detail: true` with the analysis request to receive the overview and three detail sections in one standard generation. Earlier clients still receive a summary. [Review controls and data sharing](../README.en.md#fundamentals-and-market-data)

- The public routes are `POST /v2/public/fundamentals/{search,quota,analyze,trends}`. The extension worker generates a random 32-byte bearer for each new search. The initial search, subsequent pages, quota check (empty object) and `analyze` share this value. The extension never writes it to storage. These snapshot reviews enforce the model input hash, single-use rule and five-minute maximum lifetime. The open panel keeps its rendered review, prices and news after that deadline. **Refresh** starts a separate search with a new bearer. [Trend reviews](#trend-reviews) use a separate bearer.
- The server uses a secret key to compute an HMAC over the source IP from Cloudflare and the UTC date. Operations from the same IP share a search rate limit and a single in-flight generation slot. The IP does not establish ownership of results and is never stored in plaintext. A change in IP or UTC date requires a new search. A fixed origin cannot authenticate a user, so both search and generation enforce limits.
- Dedicated Durable Object instances handle public access and feed retrieval. They have separate authentication and budgets from comparison explanations and invite-only searches. Public reviews have no per-IP daily count limit. The quota and analysis responses set `remaining.standardDailyLimit` to `null`. For installed beta clients, `remaining.standard: 1` signals that the next single-use review can proceed to the budget check. The shared rolling seven-day budget is specified in millionths of a US dollar. The service reserves the maximum cost before sending and reconciles it when usage is known. Actual charges may differ from this estimate.
- Administrators run `npm run worker -- deploy-code` to preserve existing secrets. Set the Cloudflare secrets `OPENAI_API_KEY`, `CRYPTOBRIEFING_KEY`, the CoinGecko key, `FUNDAMENTALS_PUBLIC_SALT` (at least 32 random bytes encoded as base64url), `FUNDAMENTALS_PUBLIC_BUDGET_MICROS` (a positive integer) and `FUNDAMENTALS_PUBLIC_LICENSE` (JSON covering `scope: "public"`, Crypto Briefing and AI under the [license settings](fundamentals-collection.md)). Set `FUNDAMENTALS_PUBLIC=1` to enable the service. The public service does not inherit personal or invite-only settings. Set `FUNDAMENTALS_PUBLIC` to `0` to stop it without affecting invitation features.

### Personal local setup

Configure the [three keys](fundamentals-collection.md#%E5%80%8B%E4%BA%BA%E7%94%A8%E3%81%AE%E8%B5%B7%E5%8B%95) and run `npm run fundamentals` in a terminal. Startup issues distinct pairing codes for article search and AI explanations. Load the standard `extension/` directory in Chrome. Open **Market → Connect news and AI** on a supported exchange and use the two codes to connect to `127.0.0.1:8787`. Return to the panel and select **Refresh**.

To configure these features individually at normal server startup, use the following settings.

- Set `FUNDAMENTALS_EXTENSION_ORIGIN` to `chrome-extension://` followed by the actual extension ID, without a trailing slash. Only loopback clients can connect. Keep this route private when using the Node.js invitation proxy.
- Generate a dedicated random `FUNDAMENTALS_PAIRING_CODE` with a command such as `openssl rand -hex 32`. Use 32–128 letters, digits, hyphens or underscores. Generate the AI explanation code separately.
- Set `FUNDAMENTALS_SEARCH=1` and configure the local feed license. Search and unpairing work without an OpenAI key. Only query counts and costs go into `~/.perp-atlas/fundamentals-budget.db`. Articles stay in memory for review for up to five minutes. Exiting the process discards them and the search sessions.
- Only enable `FUNDAMENTALS_AI=1` with the [AI comparison settings](#ai-comparison-explanations-v2) if the license also permits external AI processing and display of derivative works. Pair both search and AI explanations in the extension.

### Invitation Worker for earlier versions

Use `npm run worker -- fundamentals-reader LABEL` to create an invitation for a search-only user. For existing AI explanation users, `npm run worker -- fundamentals-invite LABEL` copies only the user ID from the AI invitation with the same label. Share the `code` from `~/.perp-atlas/fundamentals-invites/LABEL.json` only with its intended recipient.

- Rotate codes with `fundamentals-rotate LABEL`. To revoke, rename the file to end in `.json.disabled`. To reissue, run `fundamentals-reissue LABEL`.
- After each addition, rotation or revocation, run `npm run worker -- deploy-fundamentals-access` from the administrator’s computer. This updates `FUNDAMENTALS_INVITE_HASHES` with the user IDs and SHA-256 hashes of all active search invites. Feed licenses, upstream API keys and feature flags remain unchanged.
- `ExplanationGate` handles authentication and temporary material for review. `FundamentalsCollection` handles API calls and budgets at search time. Searches run only on demand and exclude personal codes and AI sessions from upstream requests. Before launch, check license terms for retention and deletion against your operations, including SQLite backups.

### API contract and costs

Local and legacy invite-only deployments accept `POST /v2/fundamentals/{pair,search,analyze,trends,unpair}` and preflight requests from an allowed extension origin. Send UTF-8 JSON up to 4 KiB. Search codes yield bearer tokens valid for at most one hour. Each user may have one active search session. Reissuing or unpairing invalidates pending material. Each user can start up to 12 searches per rolling 60 seconds, subject to lower license limits. A cursor retrieves the next page once without consuming another search.

Every new search queries the API for a rounded time range. The server retrieves up to five pages using the provider’s page size and returns completed results in pages of up to 50 items. Historical analysis uses the content available at retrieval and the provider’s update timestamps. Original text from the selected time may differ. Material expires within five minutes of retrieval and is available only for pagination and submission after confirmation. A new search fetches fresh material.

For `analyze`, submit the same user’s AI bearer, a UUID v4 `X-Request-Id`, material from all pages and the confirmed model input hash. Each submission reserves one standard request. Failures and interruptions after dispatch count toward usage. To try again, repeat the search and confirmation. The usage ledger excludes raw inputs and responses. See [time windows and submitted fields](../docs/detail/fundamentals.md).

For searches with `reviewVersion: 1`, the server expands the rounded hour to cover seven days before and after the selected time, subject to the provider’s history limit and the present time. Market and candle assessments use up to five eligible reports and CoinGecko observations through the selected cutoff. Later reports on a candle are for reading only. If one source is unavailable, a review can still use the remaining evidence. Without evidence the model is never called.

**Trade reviews.** For intraday searches, the first page advertises `tradeReview: true` and can include `coinGeckoAfter` for observations beyond the rounded hour. Only clients sending `tradeReview: true` with `review.kind: "trade"` opt into the two-part assessment. The server reconstructs both periods from the complete snapshot. Clients cannot submit later prices, headlines or archive labels. Each section has its own validated citations, and both sections use one generation.

| Model input | Selection and output |
| --- | --- |
| `coinGecko`, `priorObservations`, `articles`, `archive` | Use the last closed five-minute bar as the cutoff. Compare the latest CoinGecko observation with the previous day and available samples near one hour, six hours and one week earlier. The assessment in `synthesis.summary` and optional `detail` can cite up to three earlier Crypto Briefing reports (F) and ten archive topics (A). |
| `retrospective` | From the end of the five-minute interval containing the fill, use up to four later observations, two new Crypto Briefing reports (L) and ten archive topics (B). When any later evidence is available, `synthesis.retrospective` contains its own `summary` and `refs`. Otherwise the response omits that section. |

**Archive and licensing.** The public Worker can also classify up to 20 crypto.news articles for a candle. Publication and latest edit must both precede the close. For a trade both dates must fall on the same side of the fill. Only fixed categories and dates enter the model. Archived titles, summaries, text and URLs stay outside the request. Market reviews exclude the archive. The [feed configuration](fundamentals-collection.md) checks `fetch`, `process`, `store` and `display` for search and additionally `externalAI`, `translate`, `derivatives` and `retention` for analysis. Check provider permissions for the intended use, including both time periods, before enabling the service.

Before sending, the server reproduces the article selection across all pages and checks the input hash. The `review` field identifies a market, candle or trade. Trade reviews may include side and action. Exact fill times, account identifiers, size and P&L stay on the device. Compatibility searches without `reviewVersion` keep the original 25-hour or 48-hour bucket and stricter evidence requirements.

### Trend reviews

[History availability](../README.en.md#when-review-is-unavailable) is checked in the extension. The panel temporarily disables **Review** when its only records are screen rows without readable trade times. GMTrade’s seven-column **Trades** layout omits the time. Automatic lookup there requires an identified account, existing indexer permission and a supported USDC-USDC pool. The panel restores the tab when it obtains automatic history or recognizes a dated fill. Dashboard imports remain available. This check adds no permissions or server settings.

A [review of recent trading patterns](../README.en.md#review-recent-trading-patterns) runs only when the user requests it. The extension sends `POST /v2/public/fundamentals/trends` in the public beta or `POST /v2/fundamentals/trends` for paired users. Both require a UUID v4 `X-Request-Id`. Public clients create a fresh bearer for this operation. Paired clients use the AI bearer of a user authorized for fundamentals. Each review reserves one standard generation. The public service applies a separate rate limit to trend requests from the same IP. Trend and individual reviews share the existing in-flight generation limit and budget.

The [input contract](../extension/trend-review.js) accepts `version` 1, `locale` (`ja` or `en`), [`stats`](../extension/trade-trends.js) for 2–50 records and optional [`marketContext`](../extension/trend-context.js). The extension computes counts for one history source, including known outcomes by group. It can run up to three asset and rounded-hour searches, each under the usual search limits. It computes market and news counts locally and can proceed with history alone when no context matches. The trend request accepts no snapshot ID, raw records, timestamps, account identifiers, amounts or article text.

For on-screen history (`source` = `screen`), the account remains unverified. Only closes and reductions with explicitly labeled realized P&L contribute to gain, loss and zero counts (`basis` = `realized`). Opens and additions count toward the sample size even if they show zero, but contribute no outcomes. When no qualifying result is available, `basis` is `none`. The extension sends the counts and their basis without any amounts. Fee treatment stays unknown.

The server returns `analysis` with `summary`, `strengths`, `weaknesses` and `next`, plus the `remaining` allowance. The server and extension validate the four sections before display.

### Verify fundamentals

- `npm run test:fundamentals` runs regression tests for on-demand search, the local API, the invitation Worker and the extension. It uses no live feeds or models.
- `node --test test/trade-trends.test.js` checks the sample and allowed counts. `node scripts/check-trade-trends.cjs` exercises the manual review in Chromium with a mock service.
- `python3 docs/studies/verify-benzinga.py` queries a pinned version of Alpaca’s public documentation. For a live feed check within your license, set `APCA_API_KEY_ID` and `APCA_API_SECRET_KEY` and pass `--live`. This early study covers three assets and up to 50 requests. Alpaca has stopped distributing Benzinga, so the study is outside the current Crypto Briefing acceptance checks.
- `npm run test:fundamentals-live -- --confirm-paid` fetches a recent closed five-minute BTC candle, Crypto Briefing articles and CoinGecko history. Append an option such as `--asset=ETH` to select another asset. With sufficient evidence, the test sends at most one request to OpenAI and reports a Japanese analysis, the cited articles’ reporting times and estimated cost based on usage. Article queries share the local server’s allowance. **OpenAI charges accrue separately from the extension’s usage ledger and standard quota.** The test never retries automatically.
- `npm run test:fundamentals-live -- --confirm-paid --review --asset=SOL` tests the current Market view with the same billing conditions. The optional `--review` flag selects `reviewVersion: 1` and checks the Japanese assessment and citations against the available market data and up to five reports from the preceding week. A partial source failure can still lead to one paid request if other evidence is available. The check uses public data only and never sends account or trade details.
