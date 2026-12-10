// Run the production MV3 message handler inside a Chromium service worker.
// Only tab delivery and the native tab inventory are substituted.
import { accountGeneration } from './storage.js';
const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
let handler, delivery = 'ack', lastNotice;
globalThis.chrome = {
  runtime:{id,getURL:path=>new URL(path,location.href).href,onMessage:{addListener:fn=>{handler=fn;}}},
  action:{onClicked:{addListener(){}}},
  tabs:{
    query:async()=>[{id:2,url:'https://app.bulk.trade/trade/SOL-USD'}],
    sendMessage:async(_id,notice)=>{
      lastNotice=notice;
      if (delivery==='frozen') return new Promise(()=>{});
      if (delivery==='missing') throw Error('No receiver');
      return {invalidated:true};
    },
  },
};
await import('./background.js');
self.onmessage = event => event.waitUntil((async()=>{
  const {op,scope,mode} = event.data;
  const port = event.ports[0];
  if (op !== 'erase') return port.postMessage(await accountGeneration(event.data));
  delivery=mode;
  const start=Date.now();
  const response = await new Promise(resolve=>handler({type:'erase-account-notice',...scope,markets:['bulk/SOL']},
    {id,frameId:0,tab:{id:1},url:chrome.runtime.getURL('dashboard.html')},resolve));
  port.postMessage({response,elapsed:Date.now()-start,notice:lastNotice});
})().catch(error=>event.ports[0].postMessage({error:String(error)})));
