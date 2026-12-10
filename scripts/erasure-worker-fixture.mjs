// Run the production MV3 message handler inside a Chromium service worker.
// Only tab delivery and the native tab inventory are substituted.
import { accountGeneration } from './storage.js';
import './worker-chrome.js';
import './background.js';
const state = globalThis.erasureFixture;
self.onmessage = event => event.waitUntil((async()=>{
  const {op,scope,mode} = event.data;
  const port = event.ports[0];
  if (op !== 'erase') return port.postMessage(await accountGeneration(event.data));
  state.delivery=mode;
  const start=Date.now();
  const response = await new Promise(resolve=>state.handler({type:'erase-account-notice',...scope,markets:['bulk/SOL']},
    {id:state.id,frameId:0,tab:{id:1},url:chrome.runtime.getURL('dashboard.html')},resolve));
  port.postMessage({response,elapsed:Date.now()-start,notice:state.lastNotice});
})().catch(error=>event.ports[0].postMessage({error:String(error)})));
