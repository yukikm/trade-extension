// Exercise the actual question renderer, worker protocol and IndexedDB across
// Chromium windows. The extension port and remote model are test doubles.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions } = require('./extension-browser.cjs');
const { replaceJournal } = require('./history-fixture.cjs');
const { checkPacificaGuard } = require('./check-live-guard.cjs');
const { checkAnalysis } = require('./check-explanation-matrix.cjs');

async function background(page) {
  await page.evaluate(async () => {
    const { installExplanationWorker } = await import('./explanation-worker.js');
    const { explanationSpec } = await import('./explanation-contract.js');
    const { explanationOrigin } = await import('./explanation-endpoint.js');
    const { listenForAccountErasure } = await import('./account-erasure.js');
    const key = 'perp-atlas/explanation-session',
      id = 'test-extension',
      remaining = { standard: 8, detail: 1 };
    const fixture = (window.fixture = { mode: 'valid', paired: false, requests: [], network: [], aborts: 0 });
    let connecting;
    const api = {
      runtime: {
        id,
        getURL: (file) => new URL(file, location.href).href,
        onConnect: {
          addListener: (f) => {
            connecting = f;
          },
        },
      },
      storage: {
        session: {
          get: async () => {
            if (fixture.delaySession) await new Promise(resolve => { fixture.releaseSession = resolve; });
            return fixture.paired
              ? { [key]: { token: 'x'.repeat(43), expiresAt: Date.now() + 60000, origin: explanationOrigin } }
              : {};
          },
        },
      },
    };
    const erase = installExplanationWorker(api, async (url, init) => {
      const target = new URL(url);
      fixture.network.push({origin:target.origin,path:target.pathname, method:init.method, query:[...target.searchParams.keys()],
        headers:Object.keys(init.headers).sort(), body:init.body !== undefined});
      if (url === explanationOrigin + '/v2/quota') {
        return fixture.mode === 'disabled'
          ? Response.json({ code: 'explanations_disabled' }, { status: 503 })
          : Response.json({ remaining });
      }
      if (url !== explanationOrigin + '/v2/explanations') throw Error('Unexpected API route');
      const input = JSON.parse(init.body),
        spec = explanationSpec(input);
      fixture.requests.push(input);
      if (fixture.mode === 'unavailable')
        return Response.json({ code: 'source_unavailable' }, { status: 503 });
      if (fixture.mode === 'delay')
        await new Promise((resolve) => {
          fixture.release = resolve;
          init.signal.addEventListener(
            'abort',
            () => {
              fixture.aborts++;
            },
            { once: true },
          );
        });
      const explanation = {
        focus: spec.focus[0],
        evidence: spec.required,
        caveat: spec.caveat[0],
        next: spec.next[0],
      };
      if (fixture.mode === 'invalid') explanation.next = 'article-instruction-should-never-appear';
      return Response.json({ remaining, explanation });
    });
    // One shared receiver, as with an installed extension's single worker.
    fixture.connect = (tabId) => {
      const channel = new MessageChannel();
      let closed = false;
      const ends = [channel.port1, channel.port2].map((port) => {
        const listeners = [];
        return {
          port,
          listeners,
          api: {
            onMessage: {
              addListener: (f) => {
                port.onmessage = (e) => f(e.data);
              },
            },
            onDisconnect: { addListener: (f) => listeners.push(f) },
            postMessage: (message) => {
              if (!closed) port.postMessage(message);
            },
            disconnect: () => {
              if (closed) return;
              closed = true;
              for (const e of ends) {
                e.port.close();
                e.listeners.forEach((f) => f());
              }
            },
          },
        };
      });
      const sender = { id, tab: { id: tabId }, frameId: 0, url: api.runtime.getURL('dashboard.html') };
      connecting({ ...ends[1].api, sender, name: 'perp-explanation-v2' });
      return ends[0].api;
    };
    listenForAccountErasure();
    addEventListener('perp-account-erasing', ({ detail }) => erase(detail));
  });
}

async function question(host, account, tabId, replay = false) {
  const [page] = await Promise.all([
    host.waitForEvent('popup'),
    host.evaluate(() => window.open('/dashboard.html', '_blank') && true),
  ]);
  await page.evaluate(
    async ({ account, tabId, replay }) => {
      const { mountExplanation, bindExplanationHistory, initExplanationSettings } =
        await import('./explanation-ui.js');
      const { listenForAccountErasure } = await import('./account-erasure.js');
      const { refreshStoredHistory } = await import('./review-history.js');
      const { reconstructPositions, demoOrderPlan } = await import('./review.js');
      const { compareExecution } = await import('./plan-review.js');
      const { planGap } = await import('./review-explanations.js');
      listenForAccountErasure();
      initExplanationSettings();
      const file = await refreshStoredHistory();
      const position = reconstructPositions(file).closed.find((p) => p.account === account);
      const plan = { ...demoOrderPlan('bulk'), account, mode: 'live' };
      const fills = position.events.filter((e) => e.planId === plan.id);
      const row = compareExecution(position, plan, fills).scenarios[0],
        question = planGap(row);
      const root = document.querySelector('main');
      bindExplanationHistory(root, file, () => JSON.stringify(['bulk', account]));
      const evidence = document.querySelector('output');
      evidence.textContent = row.attribution.exit;
      mountExplanation(root, { ...question, replay, open: () => evidence.focus() }, () =>
        opener.fixture.connect(tabId),
      );
    },
    { account, tabId, replay },
  );
  return page;
}

async function main() {
  const browser = await chromium.launch(launchOptions(false));
  try {
    const context = await browser.newContext({ locale: 'en-US' });
    const unexpected = [];
    await context.route('**/*', (route) => {
      const req = route.request(),
        url = new URL(req.url());
      if (url.origin === 'http://localhost' && req.method() === 'GET') {
        if (url.pathname === '/dashboard.html' && !url.search)
          return route.fulfill({
            contentType: 'text/html',
            body: '<select id="mode"><option>live</option></select><details id="ai-settings"></details><main></main><output tabindex="-1"></output>',
          });
        if (/^\/[a-z0-9-]+\.(js|html|css)$/.test(url.pathname))
          return route.fulfill({ path: path.join(extension, url.pathname.slice(1)) });
      }
      unexpected.push({origin:url.origin,path:url.pathname,method:req.method(),query:[...url.searchParams.keys()]});
      return route.abort();
    });
    const host = await context.newPage();
    await host.goto('http://localhost/dashboard.html');
    await background(host);
    const input = await host.evaluate(async () => {
      const { demoHistory } = await import('./review.js'),
        { demoMarket } = await import('./market.js');
      const market = demoMarket('bulk', 'SOL'),
        file = demoHistory(market.until, 'bulk', market.perp, 'SOL');
      const sample = file.events.filter((e) => e.id.startsWith('demo-47-'));
      return {
        ...file,
        events: ['synthetic-A', 'synthetic-B'].flatMap((account) =>
          sample.map((e) => ({ ...e, account, id: account + e.id })),
        ),
      };
    });
    await replaceJournal(host, input);
    const a = await question(host, 'synthetic-A', 1),
      b = await question(host, 'synthetic-B', 2);
    const calls = () => host.evaluate(() => fixture.requests);
    const network = () => host.evaluate(() => fixture.network);
    const lookup = page => page.getByRole('button',{name:'Check remaining allowance'});
    const origin = await host.evaluate(async () => (await import('./explanation-endpoint.js')).explanationOrigin);
    const quotaRequest = {origin,path:'/v2/quota',method:'GET',query:[],headers:['Authorization'],body:false};
    const generationRequest = {origin,path:'/v2/explanations',method:'POST',query:[],
      headers:['Authorization','Content-Type','X-Request-Id'],body:true};
    let baseline;
    async function unchangedTradingTab() {
      const [native, dashboard] = await Promise.all([context.newPage(), context.newPage()]);
      try {
        await native.bringToFront();
        await checkPacificaGuard(native, 'SOL');
        await dashboard.bringToFront();
        const { planDigest } = await checkAnalysis(dashboard, 'pacifica', 'SOL');
        if (baseline !== undefined)
          assert.equal(planDigest, baseline, 'AI state changed persisted cash flows or assumptions');
        baseline = planDigest;
      } finally {
        await Promise.all([native.close(), dashboard.close()]);
      }
    }
    const trigger = (page) => page.locator('.ai-question');
    const generate = (page) => page.locator('.ai-body .primary');
    const consent = (page) => page.getByRole('checkbox', { name: /personal trade categories/ });
    async function preview(page) {
      await trigger(page).click();
      await lookup(page).click();
      await consent(page).waitFor();
      assert.ok(await generate(page).isDisabled());
      const payload = JSON.parse(await page.locator('.ai-body pre').textContent());
      await consent(page).check();
      return payload;
    }
    await trigger(a).click();
    await a.getByText('Check the pairing code or reconnect.').waitFor();
    assert.deepEqual(await calls(), []);
    await trigger(a).press('Escape');
    await host.evaluate(() => { fixture.paired = true; });
    await trigger(a).click();
    await lookup(a).waitFor();
    await lookup(a).evaluate(el=>el.click()); // A synthetic click has no user activation.
    await trigger(a).press('Escape');
    const demo=await question(host,'synthetic-A',3,true);
    await trigger(demo).click();
    await demo.locator('.ai-result').waitFor();
    assert.equal(await lookup(demo).count(),0);
    await demo.close();
    // The user authorizes a quota read, but the displayed view becomes obsolete
    // before the asynchronous session check returns. No endpoint may be contacted.
    await trigger(a).click();
    await lookup(a).waitFor();
    await host.evaluate(()=>{fixture.delaySession=true;});
    await lookup(a).click();
    await host.waitForFunction(()=>typeof fixture.releaseSession==='function');
    await a.evaluate(()=>{document.querySelector('#mode').value='';});
    await host.evaluate(()=>{fixture.delaySession=false;fixture.releaseSession();});
    await a.waitForFunction(()=>document.querySelector('.ai-body').hidden);
    await a.evaluate(()=>{document.querySelector('#mode').value='live';});
    assert.deepEqual(await network(),[]);
    await host.evaluate(() => { fixture.mode = 'disabled'; });
    await trigger(a).click();
    await lookup(a).click();
    await a.getByText('AI explanations are disabled on the server.').waitFor();
    assert.deepEqual(await network(),[quotaRequest]);
    await unchangedTradingTab();
    assert.deepEqual(await calls(), []);
    await trigger(a).press('Escape');
    await host.evaluate(() => { fixture.mode = 'valid'; });
    const payload = await preview(a);
    await trigger(a).press('Escape');
    assert.deepEqual(await calls(), []);
    assert.deepEqual(payload, {
      version: 2,
      task: 'plan_gap',
      locale: 'en',
      scope: 'personal',
      basis: 'take_profit',
      facts: ['net_below_plan', 'exit_largest_negative', 'entry_positive', 'offsetting_effects'],
      limits: ['single_closed_position'],
    });
    await preview(a);
    await generate(a).click();
    await a.locator('.ai-result').waitFor();
    assert.deepEqual(await calls(), [payload]);
    await unchangedTradingTab();
    await a.locator('.ai-result button').click();
    assert.ok(await a.locator('output').evaluate((n) => n === document.activeElement));
    await trigger(a).press('Escape');
    for (const [mode, error] of [
      ['invalid', 'The response did not match the evidence.'],
      ['unavailable', 'The model is unavailable.'],
    ]) {
      await host.evaluate((mode) => {
        fixture.mode = mode;
      }, mode);
      await preview(a);
      await generate(a).click();
      await a.getByText(error).waitFor();
      assert.equal(await a.locator('.ai-result').count(), 0);
      if (mode === 'unavailable') await unchangedTradingTab();
      assert.ok(!(await a.locator('main').innerText()).includes('article-instruction-should-never-appear'));
      await trigger(a).press('Escape');
    }
    await host.evaluate(() => {
      fixture.mode = 'delay';
    });
    await preview(a);
    await generate(a).click();
    await host.waitForFunction(() => typeof fixture.release === 'function');
    await preview(b);
    await host.evaluate(async () => {
      const erase = await import('./account-erasure.js'),
        scope = { venue: 'bulk', account: 'synthetic-A' };
      await erase.confirmErasure(scope, await erase.previewErasure(scope), []);
      fixture.mode = 'valid';
      fixture.release();
    });
    await a.waitForFunction(() => document.querySelector('.ai-body').hidden);
    assert.equal(await a.locator('.ai-result').count(), 0);
    assert.equal(await host.evaluate(() => fixture.aborts), 1);
    await generate(b).click();
    await b.locator('.ai-result').waitFor();
    assert.deepEqual(await calls(), Array(5).fill(payload));
    const traffic=await network();
    assert.equal(traffic.filter(r=>r.method==='GET').length,7);
    assert.equal(traffic.filter(r=>r.method==='POST').length,5);
    for(const r of traffic) assert.deepEqual(r,r.method==='GET' ? quotaRequest : generationRequest);
    assert.deepEqual(unexpected, []);
    console.log(
      'PASS synthetic matched plan in two Chromium tabs: all HTTP counted; zero before authorization, in demo and stale view; 7 authorized quota GETs, 5 approved POSTs, exact payload, evidence, invalid/503 responses, erase while pending, unaffected second account',
    );
  } finally {
    await browser.close();
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
