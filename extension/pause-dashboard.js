// The dashboard is the only sender to the model worker. This local link to
// the original, top-level ticket carries signed indicators, never order APIs.
import { journalBaseline, storedHistory } from './review-history.js';
import { contextFromUrl } from './venue-context.js';

export function watchPauseSources(api,changed) {
  const ports=new Set(), sources=new Map();
  let closed=false;
  async function start() {
    if (!api.tabs?.query || !api.tabs.connect) return;
    const panel = globalThis.PerpAtlasDetail;
    const tabs = panel ? [await api.tabs.get(panel.tabId)] : await api.tabs.query({});
    const name = panel ? 'perp-pause-source-v1/' + panel.key : 'perp-pause-source-v1';
    if (closed) return;
    for (const tab of tabs) {
      const context=contextFromUrl(tab.url);
      if (!context?.symbol || !Number.isInteger(tab.id)) continue;
      let port;
      try { port=api.tabs.connect(tab.id,{frameId:0,name}); } catch {continue;}
      ports.add(port);
      port.onDisconnect.addListener(()=>{
        ports.delete(port);
        if(sources.delete(port) && !closed) changed();
      });
      port.onMessage.addListener(message=>{
        if(closed || !ports.has(port)) return;
        if(message?.op==='withdraw' && sources.get(port)?.id===message.id) {
          sources.delete(port); changed(); return;
        }
        if(message?.op!=='source' || message.venue!==context.venue || message.symbol!==context.symbol ||
          !['long','short'].includes(message.side) || !['observe','enforce'].includes(message.mode) ||
          !Number.isSafeInteger(message.until) || message.until<=Date.now() || !message.id) return;
        sources.set(port,{...message,port}); changed();
      });
    }
  }
  void start().catch(()=>{});
  function read() {
    if(closed || sources.size!==1) return null;
    const [source]=sources.values();
    const {venue,account,id,values,until}=source;
    if(Date.now()>=until) return null;
    const revision=journalBaseline(storedHistory(),venue,account);
    return revision ? {owner:{venue,account,revision},revision:id,values,pause:source} : null;
  }
  return {read,close(){
    closed=true; sources.clear();
    for (const port of ports) port.disconnect();
    ports.clear();
  }};
}
