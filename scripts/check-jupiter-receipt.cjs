// Exercise the saved-plan controls and local receipt storage with finalized public-RPC fixtures.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions } = require('./extension-browser.cjs');
(async () => {
  const { plan, sig, create, fill, close, transaction } = await import('./jupiter-receipt-fixture.mjs');
  let unavailable=false;
  const txs = [transaction(1, [create()]), transaction(2, [fill(40000000)]), transaction(3, [close(false)])];
  const browser = await chromium.launch(launchOptions(false, true));
  try {
    for (const locale of ['ja-JP', 'en-US']) {
      unavailable=false;
      const page = await browser.newPage({ locale });
      await page.addInitScript(() => {
        window.chrome = {
          permissions: { request: async (p) => p.origins[0] === 'https://api.mainnet-beta.solana.com/*' },
        };
      });
      await page.route('**/*', async (route) => {
        const u = new URL(route.request().url());
        if (u.origin === 'https://api.mainnet-beta.solana.com') {
          const { method, params } = route.request().postDataJSON();
          const result =
            method === 'getSignaturesForAddress'
              ? txs
                  .map((t) => ({ signature: t.transaction.signatures[0], slot: t.slot, err: null }))
                  .reverse()
              : unavailable ? null : txs.find((t) => t.transaction.signatures[0] === params[0]);
          return route.fulfill({ json: { jsonrpc: '2.0', id: 1, result } });
        }
        if (u.origin !== 'http://localhost:9264') return route.abort();
        if (u.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<main></main>' });
        if (!/^\/[a-z0-9-]+\.js$/.test(u.pathname)) return route.abort();
        return route.fulfill({
          contentType: 'application/javascript',
          path: path.join(extension, u.pathname.slice(1)),
        });
      });
      await page.goto('http://localhost:9264/');
      await page.evaluate(async (plan) => {
        const { addPlan, getPlan } = await import('./storage.js'),
          { jupiterReceiptControl } = await import('./jupiter-receipt-ui.js');
        await addPlan(plan);
        const root = document.querySelector('main');
        async function show() {
          root.replaceChildren();
          jupiterReceiptControl(root, await getPlan(plan.id), false, show);
        }
        await show();
      }, plan);
      const initialRead=await page.evaluate(async()=>(await import('./storage.js')).getPlan('P'));
      const panel = page.locator('.jupiter-receipt');
      await panel.locator('summary').click();
      await panel.locator('input').fill('https://solscan.io/tx/' + sig(1));
      await panel.locator('button[type=submit]').click();
      await page.waitForFunction(() =>
        /部分成立後の取消|Partially filled · remainder canceled/.test(
          document.querySelector('summary')?.textContent,
        ),
      );
      await panel.locator('summary').click();
      assert.match(await panel.innerText(), /100 \/ 40 \/ 60/);
      assert.ok((await panel.innerText()).includes(sig(2)));
      unavailable=true;
      await panel.locator('button[type=submit]').click();
      await panel.getByText(/保存済みの結果を維持|Preserved the saved result/).waitFor();
      assert.match(await panel.innerText(), /100 \/ 40 \/ 60/);
      unavailable=false;
      const firstReceipt=await page.evaluate(async()=>(await (await import('./storage.js')).getPlan('P')).jupiterReceipt);
      await panel.locator('button[type=button]').click();
      await page.waitForFunction(() =>
        /未確認|Unconfirmed/.test(document.querySelector('summary')?.textContent),
      );
      assert.equal(
        await page.evaluate(async () => !!(await (await import('./storage.js')).getPlan('P')).jupiterReceipt),
        false,
      );
      const fenced=await page.evaluate(async({initialRead,firstReceipt})=>{
        const {replaceJupiterReceipt,replaceEntryReference,getPlan}=await import('./storage.js');
        const afterUnlink=await getPlan('P');
        const stale=await Promise.allSettled([replaceJupiterReceipt(initialRead,firstReceipt,()=>true),replaceEntryReference(initialRead,firstReceipt.submit,()=>true)]);
        await replaceJupiterReceipt(afterUnlink,firstReceipt,()=>true);
        const linkedAgain=await getPlan('P');
        await replaceJupiterReceipt(linkedAgain,null,()=>true);
        await replaceEntryReference(await getPlan('P'),firstReceipt.submit,()=>true);
        await replaceEntryReference(await getPlan('P'),null,()=>true);
        const delayed=await Promise.allSettled([replaceJupiterReceipt(afterUnlink,firstReceipt,()=>true)]);
        return [stale.every(r=>r.status==='rejected'),delayed[0].status,!!(await getPlan('P')).jupiterReceipt,
          afterUnlink.jupiterReceiptRevision!==linkedAgain.jupiterReceiptRevision];
      },{initialRead,firstReceipt});
      assert.deepEqual(fenced,[true,'rejected',false,true]);
      await page.evaluate(async()=>{
        const {getPlan}=await import('./storage.js'),{jupiterReceiptControl}=await import('./jupiter-receipt-ui.js');
        const root=document.querySelector('main');root.replaceChildren();
        jupiterReceiptControl(root,await getPlan('P'),false,()=>{});
      });
      // A second saved click from another tab fits the same on-chain request,
      // even though it does not have a registered signature of its own.
      await page.evaluate(async plan=>(await import('./storage.js')).addPlan({...plan,id:'Q',time:plan.time+1}),plan);
      await panel.locator('summary').click();
      await panel.locator('input').fill(sig(1));
      await panel.locator('button[type=submit]').click();
      await panel.getByText(/別の計画|Another saved plan/).waitFor();
      assert.equal(await page.evaluate(async()=>!!(await (await import('./storage.js')).getPlan('P')).jupiterReceipt),false);
      // A valid USD receipt does not attest to a displayed SOL quantity.
      await page.evaluate(async({plan,firstReceipt})=>{
        const {jupiterReceiptControl}=await import('./jupiter-receipt-ui.js');
        const root=document.querySelector('main');root.replaceChildren();
        jupiterReceiptControl(root,{...plan,capture:undefined,inputUnit:'SOL',inputValue:0.01,
          savedAt:plan.time,validUntil:plan.time+1,observation:{account:plan.account,fetchedAt:plan.time-1},
          orderIntent:{orderType:'market',purpose:'open-or-increase',rawQuantity:'0.01'},
          jupiterReceipt:firstReceipt},false,()=>{});
      },{plan,firstReceipt});
      assert.match(await panel.locator('summary').innerText(), /計画との照合は保留|Plan match on hold/);
      await panel.locator('summary').click();
      const text=await panel.innerText();
      assert.match(text,/100 \/ 40 \/ 60/);
      assert.match(text,/約定を自動で紐付けません|fills are not linked automatically/);
      assert.doesNotMatch(text,/取引履歴の照合待ち|Awaiting matching/);
      await page.close();
    }
    console.log('Jupiter receipt: EN/JA controls, finalized RPC, partial cancellation and unlink');
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
