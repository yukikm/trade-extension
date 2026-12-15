// Shared browser setup for the two distinct acceptance paths.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const extension = path.resolve(__dirname, '../extension');

function launchOptions(installed, headless = true, locale = 'ja-JP', extensionPath = extension) {
  const configured = process.env.CHROMIUM_PATH;
  const executablePath = configured || [chromium.executablePath(), '/usr/bin/chromium'].find(fs.existsSync);
  if (!executablePath) throw Error('Chromiumが必要です。npx playwright install chromium で用意できます。');
  return {
    executablePath,
    headless,
    locale,
    viewport: { width: 1440, height: 980 },
    // The original fixture assertions exercise Japanese captions.
    args: ['--lang=' + locale, ...(installed
      ? ['--load-extension=' + extensionPath, '--disable-extensions-except=' + extensionPath] : [])],
    ...(installed ? { ignoreDefaultArgs: ['--disable-extensions'] } : {}),
  };
}

// Launch an installed extension with a specific Chrome UI language. On macOS
// --lang alone does not reliably localize the manifest. Pass AppleLanguages to
// just this process. Skip that wrapper in offline runs because Chromium
// interprets its separate "(en-US)" argument as an HTTP startup navigation.
async function launchInstalled(locale, extraArgs = [], { offline = false, extensionPath = extension } = {}) {
  const options = launchOptions(true, true, locale, extensionPath);
  options.args.push(...extraArgs);
  if (offline) {
    options.offline = true;
    // The extension worker can start before Playwright returns the context.
    // Cover IP literals and implicit loopback bypasses from process launch.
    options.args.push('--disable-background-networking', '--proxy-server=http://127.0.0.1:9',
      '--proxy-bypass-list=<-loopback>');
  }
  if (offline || process.platform !== 'darwin') return chromium.launchPersistentContext('', options);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perp-atlas-locale-'));
  try {
    const launcher = path.join(dir, 'chromium');
    fs.writeFileSync(launcher, '#!/bin/sh\nexec "$TEST_CHROME" -AppleLanguages "($TEST_UI_LANGUAGE)" "$@"\n', { mode: 0o700 });
    options.ignoreDefaultArgs.push('about:blank');
    options.env = { ...process.env, TEST_CHROME: options.executablePath, TEST_UI_LANGUAGE: options.locale };
    options.executablePath = launcher;
    return await chromium.launchPersistentContext('', options);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function pauseUntil(read, timeout = 10000, label = 'state change') {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await read();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw Error('Timed out waiting for ' + label);
}

// Set a saved language only for scenarios whose controls expect that language.
// Tests of Chrome's default locale call this without a preference.
async function workerInfo(context, locale) {
  const worker = await pauseUntil(
    () =>
      context
        .serviceWorkers()
        .find((item) => /^chrome-extension:\/\/[a-p]{32}\/background\.js$/.test(item.url())),
    9000,
    'the installed Perp Atlas MV3 service worker (check extension installation policy)'
  );
  const manifest = await worker.evaluate(() => {
    const { manifest_version, name, version } = chrome.runtime.getManifest();
    return { id: chrome.runtime.id, manifest_version, name, version };
  });
  if (manifest.manifest_version !== 3 || manifest.name !== 'Perp Atlas') throw Error('Unexpected extension');
  if (locale !== undefined) {
    const language = new Intl.Locale(locale).language;
    if (!['ja', 'en'].includes(language)) throw Error('Unsupported test locale: ' + locale);
    await worker.evaluate(language => chrome.storage.local.set({ 'perp-atlas/language': language }), language);
  }
  return { worker, manifest };
}

// Inspect the rendered closed shadow root through DevTools, as a browser test.
// Click via the real mouse; it is important that isTrusted checks run unchanged.
async function panelDriver(page) {
  const session = await page.context().newCDPSession(page);
  async function read(fn, ...params) {
    const { root } = await session.send('DOM.getDocument', { depth: 1 });
    const { nodeId } = await session.send('DOM.querySelector', {
      nodeId: root.nodeId,
      selector: 'aside[aria-label="Perp Atlas"]',
    });
    if (!nodeId) return null;
    const { node } = await session.send('DOM.describeNode', { nodeId, depth: 0, pierce: true });
    const shadow = node.shadowRoots?.[0];
    if (!shadow) return null;
    const { object } = await session.send('DOM.resolveNode', { backendNodeId: shadow.backendNodeId });
    try {
      const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: 'function(...args) { return (' + fn.toString() + ')(this, ...args); }',
        arguments: params.map((value) => ({ value })),
        returnByValue: true,
      });
      if (exceptionDetails) throw Error(result.description || exceptionDetails.text);
      return result.value;
    } finally {
      await session.send('Runtime.releaseObject', { objectId: object.objectId });
    }
  }
  async function click(label) {
    const point = await pauseUntil(
      () =>
        read((root, label) => {
          const node = [...root.querySelectorAll('button,a[href]')].find(
            (item) =>
              item.textContent.trim() === label ||
              item.getAttribute('aria-label') === label ||
              '#' + item.id === label
          );
          if (!node || node.disabled || !node.checkVisibility()) return null;
          node.scrollIntoView({ block: 'nearest' });
          // Inline links can wrap. Their bounding box can have empty space between lines.
          for (const rect of node.getClientRects()) {
            const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
            if (document.elementFromPoint(x, y) === root.host && node.contains(root.elementFromPoint(x, y)))
              return [x, y];
          }
          return null;
        }, label),
      10000,
      label
    );
    await page.mouse.click(...point);
  }
  async function select(id, value) {
    // Set the native select as Playwright's selectOption does. The controls live
    // in a closed shadow root, and keyboard navigation varies by operating system.
    const selected = await read(
      (root, id, value) => {
        const field = root.getElementById(id);
        if (!field?.checkVisibility() || ![...field.options].some((o) => o.value === value && !o.disabled))
          return false;
        if (field.value === value) return true;
        if (field.disabled) return false;
        field.value = value;
        field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
        return field.value === value;
      },
      id,
      value
    );
    if (!selected) throw Error('Cannot select ' + id + '=' + value);
  }
  async function manage() {
    if (!await read(root => root.getElementById('manage')?.checkVisibility())) await click('#manage-tab');
  }
  async function simulator() {
    if (!await read(root => root.getElementById('trade')?.checkVisibility())) await click('#panel-order');
  }
  async function setUnit(unit) {
    if (!await read(root => root.getElementById('unit')?.checkVisibility())) await click('#link-mode');
    await select('unit', unit);
  }
  function observation() {
    return read((root) => {
      const get = (id) => root.getElementById(id),
        text = (id) => get(id)?.textContent.trim() || '';
      const number = (s) =>
        /^[+−-]?(?:US)?\$?[+−-]?\d/.test(s) ? Number(s.replace(/[−]/g, '-').replace(/(?:US)?\$|,/g, '')) : null;
      const size = text('size').match(/^([\d,.]+) ([A-Z0-9._-]{1,32})$/);
      const entry = text('basis').match(/^(?:入口|Entry) ([\d,.]+)/);
      return {
        ready: !get('save')?.disabled,
        quantity: size ? number(size[1]) : null,
        unit: size?.[2],
        side: get('side')?.value,
        entryPrice: entry ? number(entry[1]) : null,
        entrySource: get('source')?.value,
        notional: number(text('n1')),
        takeProfit: number(text('t1')),
        stopLoss: number(text('s1')),
      };
    });
  }
  // Only interact with the installed extension in this trading document.
  // Watch creation directly to catch transient popups.
  async function openDetail(label, readySelector = '#mode') {
    const context = page.context();
    const { manifest } = await workerInfo(context);
    const url = page.url();
    const existing = new Set(page.frames());
    const opened = [];
    const record = tab => opened.push(tab);
    context.on('page', record);
    try {
      await click(label);
      const frame = await pauseUntil(() => {
        assert.equal(opened.length, 0, label + ' opened a browser tab');
        return page.frames().find(frame => {
          if (existing.has(frame) || frame.parentFrame() !== page.mainFrame()) return false;
          const target = new URL(frame.url() || 'about:blank');
          return target.protocol === 'chrome-extension:' && target.hostname === manifest.id &&
            target.pathname === '/panel.html';
        });
      }, 8000, 'extension detail frame for ' + label);
      await frame.locator(readySelector).waitFor({ state: 'attached', timeout: 8000 });
      assert.equal(page.url(), url, 'the trading route must stay unchanged');
      assert.equal(opened.length, 0, label + ' opened a browser tab');
      assert.ok(await read(root => root.getElementById('detail-back')?.checkVisibility()));
      return frame;
    } finally {
      context.off('page', record);
    }
  }
  async function waitForClose(frame) {
    await pauseUntil(() => frame.isDetached(), 5000, 'return to the trading panel');
  }
  async function closeDetail(frame) {
    await click('#detail-back');
    await waitForClose(frame);
  }
  return { read, click, select, manage, simulator, observation, openDetail, closeDetail, waitForClose, setUnit };
}

// With no account snapshot, the order panel's exit amounts assume that
// the entire order opens new exposure. Compare the current size after saving.
async function savedEntryOutcomes(plan) {
  const table = plan.getByRole('table', { name: '全量を新規と仮定した参考試算', exact: true });
  await table.waitFor({ timeout: 5000 });
  return table.locator('tbody tr').evaluateAll(rows =>
    rows.map(row => [...row.cells].slice(1).map(cell =>
      Number(cell.textContent.replace(/[$,\s]/g, '').replace('−', '-'))
    ))
  );
}

async function openDailyEditor(page, panel) {
  await panel.read(root => { root.getElementById('daily').open = true; });
  const editor = await panel.openDetail('#edit-daily', '#baseline:enabled');
  assert.equal(editor.page(), page);
  return editor;
}

module.exports = { extension, launchOptions, launchInstalled, workerInfo, panelDriver, pauseUntil, openDailyEditor, savedEntryOutcomes };
