import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

// Exercise actual old and current storage modules against separate browser
// profiles. Both historical v7 producers used the same store layout as v6.
export async function checkRollbackSchema(browser, candidate, rollback) {
  for (const version of [6,7]) {
    const context=await browser.newContext();
    try {
      const page=await context.newPage();
      await page.route('http://localhost/**',route=>{
        const path=new URL(route.request().url()).pathname;
        if(path==='/') return route.fulfill({contentType:'text/html',body:'<!doctype html><title>Local journal migration</title>'});
        const match=/^\/(old|rollback|candidate)\/([a-z0-9-]+\.js)$/.exec(path);
        if(!match) return route.abort();
        const [,edition,file]=match;
        const body=edition==='old' && file==='storage.js' ? rollback.originalStorage :
          readFileSync(join(edition==='candidate'?candidate.root:rollback.root,'extension',file));
        return route.fulfill({contentType:'text/javascript',body});
      });
      await page.goto('http://localhost/');
      const result=await page.evaluate(async version=>{
        const legacy=await import('/old/storage.js'), compat=await import('/rollback/storage.js');
        const owner='historical-receipt-owner';
        const plan={id:'receipt',account:owner,execution:{basis:'order-receipts'}};
        const captured={...plan,id:'native',dataMode:'live-order',capture:{clickedAt:1}};
        await legacy.addPlan({...plan,mode:'demo'});
        await legacy.addPlan({...captured,mode:'demo'});
        const initial=await legacy.database();
        await new Promise((resolve,reject)=>{
          const tx=initial.transaction('journalMeta','readwrite');
          tx.objectStore('journalMeta').put('superseded','derivedRevision');
          tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
        });
        initial.close();
        if(version===7) await new Promise((resolve,reject)=>{
          const req=indexedDB.open('perp-atlas',7);
          req.onsuccess=()=>{req.result.close();resolve();};req.onerror=()=>reject(req.error);
        });
        const refused=await compat.database().then(()=>false,()=>true);
        const before=(await indexedDB.databases()).find(db=>db.name==='perp-atlas').version;
        const current=await import('/candidate/storage.js');
        const db=await current.database();
        const marker=await new Promise((resolve,reject)=>{
          const req=db.transaction('journalMeta').objectStore('journalMeta').get('derivedRevision');
          req.onsuccess=()=>resolve(req.result??null);req.onerror=()=>reject(req.error);
        });
        const receipt=await current.getPlan('receipt'),native=await current.getPlan('native');
        const evidence={id:'verified',mode:'demo',gmSubmission:{signature:'synthetic',revision:'new-evidence'}};
        await current.addPlan(evidence);
        const oldRead=await compat.getPlan('verified');
        const rejected=await compat.removePlan('verified').then(()=>false,()=>true);
        const eraser=await import('/rollback/account-erasure.js');
        const erasureBlocked=await eraser.confirmErasure({venue:'bulk',account:'1'.repeat(32)},null,[])
          .then(()=>false,error=>error.message==='Use the current release to erase account data.');
        const blockedWrite=await compat.database().then(handle=>{
          try {handle.transaction('journalDerived','readwrite');return false;} catch {return true;}
        });
        await compat.addPlan({id:'added-in-rollback',mode:'demo',side:'long'});
        return {refused,before,after:db.version,marker,receipt,native,owner,oldRead,evidence,rejected,blockedWrite,erasureBlocked,
          saved:await current.getPlan('added-in-rollback'),restored:await current.getPlan('verified')};
      },version);
      assert.equal(result.refused,true);
      assert.equal(result.before,version);
      assert.equal(result.after,8);
      assert.equal(result.receipt.receiptAccount,result.owner);
      assert.ok(!Object.hasOwn(result.receipt,'account'));
      assert.equal(result.native.account,result.owner);
      assert.equal(result.marker,null);
      assert.deepEqual(result.oldRead,result.evidence);
      assert.deepEqual(result.restored,result.evidence);
      assert.ok(result.rejected && result.blockedWrite && result.erasureBlocked);
      assert.equal(result.saved.side,'long');
      console.log('PASS IndexedDB',version,'→ 8 migration, compatibility journal protection and old-plan write');
    } finally {await context.close();}
  }
}
