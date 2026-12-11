// Each message contains a complete executable L2 snapshot. Keep the exchange
// clock, slot and prices from that one message together.
import { orderBook } from './book-impact.js';

const source = 'wss://perp-api.phoenix.trade/v1/ws';

export function phoenixBookFrame(raw, symbol, fetchedAt) {
  const row = JSON.parse(raw, (key, value, context) =>
    (key === '0' || key === '1') && typeof value === 'number' ? context?.source ?? null : value);
  if (row?.channel !== 'l2Book' || row.coin !== symbol || row.bypassExecutionBand === true ||
      !Number.isSafeInteger(row.timestamp) || row.timestamp <= 0 || !Number.isSafeInteger(row.timestamp * 1000) ||
      !Number.isSafeInteger(row.slot) || row.slot <= 0 ||
      (row.slotIndex != null && (!Number.isSafeInteger(row.slotIndex) || row.slotIndex < 0))) return null;
  const levels = orderBook([row.bids, row.asks], pair => Array.isArray(pair) && pair.length === 2 ? pair : []);
  return { source, observedAt: row.timestamp * 1000, timeUnit: 's', slot: row.slot, slotIndex: row.slotIndex,
    fetchedAt, levels, errorCode: levels ? undefined : 'invalid' };
}

export function readPhoenixBook(symbol, boundary, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(source);
    let latest;
    function finish(error, value) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      socket.close();
      if (error) reject(error);
      else resolve(value ?? { source, errorCode: 'missing' });
    }
    const abort = () => finish(signal.reason);
    const timer = setTimeout(() => finish(null, latest), Math.min(8000, Math.max(1, boundary - Date.now())));
    signal?.addEventListener('abort', abort, { once: true });
    socket.onopen = () => socket.send(JSON.stringify({ type: 'subscribe', subscription: { channel: 'l2Book', coin: symbol } }));
    socket.onclose = socket.onerror = () => finish(null, latest);
    socket.onmessage = event => {
      try {
        const snapshot = phoenixBookFrame(event.data, symbol, Date.now());
        if (!snapshot) return;
        latest = snapshot;
        // An off-boundary snapshot is kept as an explicitly unverified sample.
        if (boundary - snapshot.fetchedAt > 5000 || snapshot.observedAt >= boundary - 5000) finish(null, snapshot);
      } catch { finish(null, latest); }
    };
  });
}
