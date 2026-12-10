// Shared synthetic BULK and spot candles for the local and hosted ZIP checks.
// Abort all other HTTP(S) requests from the dashboard document.
module.exports = async function openSyntheticComparison(browser, manifest, errors, pattern, timeout = 6500) {
  const page = await browser.newPage();
  page.setDefaultTimeout(timeout);
  page.on('pageerror', error => errors.push(error.message));
  await page.route(/^https?:/, route => {
    const url = new URL(route.request().url());
    const spot = url.hostname === 'api.geckoterminal.com';
    if (!spot && (url.hostname !== 'mainnet-api1.bulk.trade' || url.pathname !== '/api/v1/klines'))
      return route.abort();
    const end = spot ? (Number(url.searchParams.get('before_timestamp')) + 1) * 1000
      : Number(url.searchParams.get('endTime')) + 1;
    const bars = Array.from({ length: 80 }, (_, i) => [(end - (80 - i) * 300_000) / (spot ? 1000 : 1), 100, 101, 99, 101, 10]);
    return route.fulfill({ json: spot ? { data: { attributes: { ohlcv_list: bars } } } : bars });
  });
  await page.goto('chrome-extension://' + manifest.id + '/dashboard.html?venue=bulk&symbol=SOL');
  await page.locator('#save:enabled').waitFor();
  // The OS permission sheet has no DOM in headless Chromium.
  await page.evaluate(pattern => {
    chrome.permissions.request = async ({ origins }) => origins.length === 1 && origins[0] === pattern;
  }, pattern);
  return page;
};
