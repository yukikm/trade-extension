// Shared synthetic BULK and spot candles for the local and hosted ZIP checks.
// Abort all other HTTP(S) requests from the dashboard document.
module.exports = async function openSyntheticComparison(browser, { worker, manifest }, errors, pattern, timeout = 6500) {
  const page = await browser.newPage();
  page.setDefaultTimeout(timeout);
  page.on('pageerror', error => errors.push(error.message));
  await page.route(/^https?:/, route => route.abort());
  // Dashboard reads now go through the MV3 service worker. Keep the caller's
  // strict pairing and explanation transport for every non-fixture request.
  await worker.evaluate(() => {
    const guardedFetch = globalThis.fetch;
    globalThis.fetch = (target, init) => {
      const url = new URL(target);
      const spot = url.origin === 'https://api.geckoterminal.com' &&
        url.pathname === '/api/v2/networks/solana/pools/Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE/ohlcv/minute';
      const perp = url.origin === 'https://mainnet-api1.bulk.trade' && url.pathname === '/api/v1/klines' &&
        url.searchParams.get('symbol') === 'SOL-USD';
      if ((!spot && !perp) || (init?.method ?? 'GET') !== 'GET' || init?.body || init?.headers)
        return guardedFetch(target, init);
      const end = spot ? (Number(url.searchParams.get('before_timestamp')) + 1) * 1000
        : Number(url.searchParams.get('endTime')) + 1;
      const bars = Array.from({ length: 80 }, (_, i) => [(end - (80 - i) * 300_000) / (spot ? 1000 : 1), 100, 101, 99, 101, 10]);
      return Promise.resolve(Response.json(spot ? { data: { attributes: { ohlcv_list: bars } } } : bars));
    };
  });
  await page.goto('chrome-extension://' + manifest.id + '/dashboard.html?venue=bulk&symbol=SOL');
  await page.locator('#save:enabled').waitFor();
  // The OS permission sheet has no DOM in headless Chromium.
  await page.evaluate(pattern => {
    chrome.permissions.request = async ({ origins }) => origins.length === 1 && origins[0] === pattern;
  }, pattern);
  return page;
};
