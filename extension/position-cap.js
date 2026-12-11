// One net position and a fixed book of ordinary orders, in exact base lots.
// Account, market and snapshot freshness must be verified by the caller.
(() => {
  const { decimal } = globalThis.PerpAtlasOrderDecision;
  const maxOrders = 256;
  const magnitude = n => n < 0n ? -n : n;
  const sign = side => side === 'buy' ? 1n : -1n;
  function parse(input) {
    if (!Array.isArray(input?.orders) || input.orders.length > maxOrders ||
        (input.mode !== undefined && input.mode !== 'net')) return null;
    const read = s => typeof s === 'string' && s.length <= 58 ? decimal(s) : null;
    const step = read(input.step);
    if (!(step > 0n)) return null;
    function lots(s) {
      const value = read(s);
      return value !== null && value % step === 0n ? value / step : null;
    }
    function format(value) {
      const digits = (magnitude(value) * step).toString().padStart(19, '0');
      const fraction = digits.slice(-18).replace(/0+$/, '');
      return (value < 0n ? '-' : '') + digits.slice(0, -18) + (fraction ? '.' + fraction : '');
    }
    const cap = lots(input.cap), position = lots(input.position);
    if (!(cap > 0n) || position === null) return null;
    const orders = new Map();
    for (const row of input.orders) {
      if (typeof row?.id !== 'string' || !row.id || row.id.length > 128 || row.id.trim() !== row.id ||
          orders.has(row.id) || !['buy', 'sell'].includes(row.side) ||
          (row.reduceOnly !== undefined && row.reduceOnly !== false)) return null;
      const remaining = lots(row.remaining);
      if (!(remaining > 0n)) return null;
      orders.set(row.id, { id: row.id, side: row.side, remaining });
    }
    return { cap, position, orders, format, lots };
  }

  function bounds({ cap, position, orders, format }) {
    let upper = position, lower = position, legacyAllowed = magnitude(position) <= cap;
    for (const { side, remaining } of orders.values()) {
      if (side === 'buy') upper += remaining;
      else lower -= remaining;
      if (magnitude(position + sign(side) * remaining) > cap) legacyAllowed = false;
    }
    return { upper: format(upper), lower: format(lower), allowed: upper <= cap && lower >= -cap, legacyAllowed };
  }

  function positionCapBounds(input) {
    const state = parse(input);
    return state && bounds(state);
  }

  // An amendment replaces the remaining size with a smaller positive one.
  // Increasing size or changing side requires a fresh admission check.
  function transitionPositionCap(input, event) {
    const state = parse(input);
    const order = state?.orders.get(event?.id);
    if (!order) return null;
    const { action } = event;
    if (action === 'cancel') state.orders.delete(order.id);
    else {
      const amount = state.lots(event.quantity);
      if (!(amount > 0n) || amount > order.remaining ||
          (event.side !== undefined && event.side !== order.side)) return null;
      if (action === 'amend' && amount < order.remaining) order.remaining = amount;
      else if ((action === 'partial' && amount < order.remaining) ||
               (action === 'fill' && amount === order.remaining)) {
        state.position += sign(order.side) * amount;
        order.remaining -= amount;
        if (!order.remaining) state.orders.delete(order.id);
      } else return null;
    }
    return {
      position: state.format(state.position), cap: input.cap, step: input.step,
      orders: Array.from(state.orders.values(), row => ({ ...row, remaining: state.format(row.remaining) })),
    };
  }

  function searchPositionCap(input) {
    const state = parse(input), depth = input?.depth;
    if (!state || !Number.isInteger(depth) || depth < 1 || depth > 8)
      return { status: 'pending', reason: input?.orders?.length > maxOrders ? 'budget' : 'input', visited: 0, path: [] };
    const { cap, position, orders, format } = state;
    const result = { ...bounds(state), depth, visited: 1 };
    function witness(value, path) {
      const extra = value > cap ? value - cap : value + cap;
      return { ...result, status: 'counterexample', path, position: format(value),
        upUsd: format(5n * extra), downUsd: format(-5n * extra) };
    }
    if (magnitude(position) > cap) return witness(position, []);

    // After k actions at most k distinct buy orders can have contributed.
    // Filling the k largest completely reaches the maximum; partial fills,
    // cancellations, decreases and sells cannot raise it. Symmetric for the
    // minimum. Search these reachable extremes breadth first, even when an
    // order contains billions of lots, without claiming a machine proof.
    const branches = ['buy', 'sell'].map(side => ({
      value: position, path: [],
      queue: [...orders.values()].filter(row => row.side === side)
        .sort((a, b) => a.remaining > b.remaining ? -1 : a.remaining < b.remaining ? 1 : 0),
    }));
    for (let i = 0; i < depth; i++) {
      for (const branch of branches) {
        const order = branch.queue[i];
        if (!order) continue;
        const { id, side, remaining } = order;
        branch.value += sign(side) * remaining;
        branch.path.push({ id, side, action: 'fill', quantity: format(remaining), position: format(branch.value) });
        result.visited++;
        if (magnitude(branch.value) > cap) return witness(branch.value, branch.path);
      }
    }
    return { ...result, status: 'bounded', path: [], position: format(position) };
  }
  globalThis.PerpAtlasPositionCap = Object.freeze({ searchPositionCap, positionCapBounds, transitionPositionCap });
})();
