import { tr } from './i18n.js';

function conflict() {
  throw Error(tr('Phoenixの同じ市場の建玉が重複しているか、約定順が矛盾しています。履歴を再取得してください。',
    'Phoenix positions overlap or the fill order conflicts in the same market. Reload the history.'));
}

function coordinates(fill) {
  if (typeof fill.id !== 'string' || !/^\d{1,16}\/\d{1,16}\/\d{1,16}$/.test(fill.id)) conflict();
  const key = fill.id.split('/').map(Number);
  if (!key.every(Number.isSafeInteger) || key.join('/') !== fill.id) conflict();
  return key;
}

const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
export const comparePhoenixEvents = (a, b) => compare(coordinates(a), coordinates(b));
const later = (a, b) => a.time > b.time || (a.time === b.time && (a.subMs ?? '') > (b.subMs ?? ''));

// The trade endpoint identifies a position by wallet, Trader PDA and ID.
// A linked position may legitimately be outside the imported range.
const positionKey = (p, id) => JSON.stringify([p.account, p.subaccount.split(' / ')[0], id]);

// One Phoenix trade may be split into a close and a new position. It has
// one key, timestamp, execution direction and price, but two sizes and fees.
function reversal(previous, next) {
  const close = previous.events.at(-1), open = next.events[0];
  return previous.side !== next.side && close.action === '決済' && open.action === '新規' &&
    close.side === open.side && close.price === open.price &&
    close.time === open.time && (close.subMs ?? '') === (open.subMs ?? '') &&
    (previous.reversedInto === undefined || previous.reversedInto === next.nativeId) &&
    (next.reversedFrom === undefined || next.reversedFrom === previous.nativeId);
}

// Only a single position may be active per market within a Phoenix subaccount.
// Compare chain coordinates even when both fills have the same wall-clock time.
export function checkPhoenixOverlap(positions) {
  const groups = new Map(), ids = new Set();
  for (const p of positions) {
    if (p.venue !== 'phoenix' || !p.native) continue;
    const id = positionKey(p, p.nativeId);
    if (ids.has(id)) conflict();
    ids.add(id);
    const key = JSON.stringify([p.account, p.subaccount, p.symbol]);
    if (!groups.has(key)) groups.set(key, []);
    let first, last, previous;
    for (const fill of p.events) {
      const current = coordinates(fill);
      if (last && (compare(last, current) >= 0 || later(previous, fill))) conflict();
      first ??= current;
      last = current;
      previous = fill;
    }
    groups.get(key).push({ p, first, last });
  }
  for (const rows of groups.values()) {
    rows.sort((a, b) => compare(a.first, b.first));
    for (let i = 0; i < rows.length; i++) {
      const a = rows[i], b = rows[i+1];
      if (b) {
        const order = compare(a.last, b.first);
        if (order > 0 || later(a.p.events.at(-1), b.p.events[0]) ||
            (order === 0 && !reversal(a.p, b.p))) conflict();
        if (order === 0) {
          a.into = b.p.nativeId;
          b.from = a.p.nativeId;
        }
      }
      for (const [id, partner] of [[a.p.reversedFrom, a.from], [a.p.reversedInto, a.into]]) {
        if (id == null) continue;
        if (typeof id !== 'string' || !id.trim() || (id !== partner && ids.has(positionKey(a.p, id)))) conflict();
      }
    }
  }
  return positions;
}
