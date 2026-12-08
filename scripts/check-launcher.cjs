// Offline integration with a real DOM. The default uses an explicit messaging
// fixture. Pass --installed on an unmanaged Chromium to exercise the actual MV3.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

const extension = path.resolve(__dirname, '../extension');
const installed = process.argv.includes('--installed');
const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const fixture =
  '<!doctype html><html><title>Offline venue fixture</title><form><button>Venue control</button></form></html>';

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'perp-atlas-launcher-'));
  const context = await chromium.launchPersistentContext(profile, {
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    headless: true,
    ...(installed
      ? {
          ignoreDefaultArgs: ['--disable-extensions'],
          args: ['--load-extension=' + extension, '--disable-extensions-except=' + extension],
        }
      : {}),
  });
  try {
    context.setDefaultTimeout(10000);
    const launched = [];
    await context.route('https://**/*', (route) =>
      route.fulfill({ contentType: 'text/html', body: fixture })
    );
    if (installed) {
      const worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
      assert.match(worker.url(), /^chrome-extension:\/\/[^/]+\/background\.js$/);
    } else {
      // Exercise the real service worker listener with sender metadata supplied by the fixture.
      let receive;
      globalThis.chrome = {
        action: { onClicked: { addListener() {} } },
        runtime: {
          id,
          getURL: () => 'chrome-extension://' + id + '/',
          onMessage: {
            addListener(fn) {
              receive = fn;
            },
          },
        },
        tabs: { create: async ({ url }) => launched.push(new URL(url).search) },
      };
      await import(pathToFileURL(path.join(extension, 'background.js')).href);
      await context.exposeBinding(
        'sendToFixtureWorker',
        ({ frame, page }, message) =>
          new Promise((resolve) => {
            if (
              !receive(
                message,
                { id, url: frame.url(), tab: {}, frameId: frame === page.mainFrame() ? 0 : 1 },
                resolve
              )
            ) {
              resolve(null);
            }
          })
      );
      await context.addInitScript(() => {
        window.fixtureMessages = [];
        window.chrome = {
          ...window.chrome,
          runtime: {
            sendMessage: async (message) => {
              const response = await window.sendToFixtureWorker(message);
              window.fixtureMessages.push(response);
              return response;
            },
          },
        };
      });
    }
    const page = await context.newPage();
    await page.goto('https://jup.ag/swap');
    if (!installed) await page.addScriptTag({ path: path.join(extension, 'content.js') });
    const host = page.locator('aside[aria-label="Perp Atlas"]');
    assert.equal(await host.count(), 0);
    // An existing document can enter the perps UI through history.pushState.
    await page.evaluate(() => history.pushState({}, '', '/perps/short/SOL?ref=private'));
    await host.waitFor();
    await page.evaluate(() => {
      window.submits = 0;
      document.querySelector('form').addEventListener('submit', (event) => {
        event.preventDefault();
        window.submits++;
      });
    });
    await page.getByRole('button', { name: 'Venue control' }).click();
    assert.equal(await page.evaluate(() => window.submits), 1);
    async function launchAndCheck(expected) {
      const box = await host.boundingBox();
      const opening = installed ? context.waitForEvent('page') : null;
      // Closed shadow root isolates the control from the venue. Use a trusted click.
      await page.mouse.click(box.x + 30, box.y + box.height / 2);
      if (opening) {
        const dashboard = await opening;
        await dashboard.waitForURL((url) => url.pathname === '/dashboard.html' && url.search === expected);
        await dashboard.close();
      } else {
        await page.waitForFunction(() => window.fixtureMessages?.some((item) => item?.opened === true));
        assert.equal(launched.at(-1), expected);
      }
    }
    await launchAndCheck('?venue=jupiter&symbol=SOL&side=short');
    await page.evaluate(() => history.pushState({}, '', '/swap/USDC'));
    await host.waitFor({ state: 'detached' });
    for (const [url, query] of [
      ['https://app.bulk.trade/trade/SOL-USD?wallet=private', '?venue=bulk&symbol=SOL'],
      ['https://app.pacifica.fi/trade/BTC', '?venue=pacifica&symbol=BTC'],
      ['https://gmtrade.xyz/', '?venue=gmtrade'],
      ['https://www.phoenix.trade/', '?venue=phoenix'],
    ]) {
      await page.goto(url);
      if (!installed) await page.addScriptTag({ path: path.join(extension, 'content.js') });
      await host.waitFor();
      await launchAndCheck(query);
    }
    console.log(
      installed
        ? 'Installed MV3 launcher passed (offline venue)'
        : 'DOM and message fixture passed (offline venue)'
    );
  } finally {
    await context.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
