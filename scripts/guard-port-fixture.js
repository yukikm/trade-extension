// Isolated-page counterpart of chrome.runtime.Port. The worker integration
// connects this to a MessageChannel owned by the actual Chromium service worker.
(() => {
  const connections = new Map();
  globalThis.fixtureGuardConnect = ({name}) => {
    if (name !== 'perp-atlas-guard') throw Error('Unexpected guard connection');
    const id = crypto.randomUUID(), notices = [], closed = [];
    connections.set(id, {notices, closed});
    globalThis.connectFixtureWorker?.(id);
    return {
      onMessage:{addListener:fn=>notices.push(fn)},
      onDisconnect:{addListener:fn=>closed.push(fn)},
      postMessage() {
        if (!connections.has(id)) throw Error('Disconnected guard port');
      },
      disconnect() {
        connections.delete(id);
        globalThis.disconnectFixtureWorker?.(id);
      },
    };
  };
  globalThis.receiveFixturePort = (id, message) => {
    const link = connections.get(id);
    if (!link) return;
    if (message) link.notices.forEach(fn=>fn(message));
    else {
      connections.delete(id);
      link.closed.forEach(fn=>fn());
    }
  };
})();
