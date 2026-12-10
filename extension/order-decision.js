// Shared by the order-rule simulator and the isolated content script.
(() => {
  const tr = globalThis.PerpAtlasI18n?.tr ?? ((ja) => ja);
  const factor = 10n ** 18n;
  function decimal(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    const match = /^(-?)(\d{1,38})(?:\.(\d{1,18}))?$/.exec(String(value));
    if (!match) return null;
    const magnitude = BigInt(match[2]) * factor + BigInt((match[3] || '').padEnd(18, '0'));
    return match[1] ? -magnitude : magnitude;
  }

  const validTime = (t) => Number.isSafeInteger(t) && Math.abs(t) < 8.64e15;
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  function validPublicKey(key) {
    if (typeof key !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(key)) return false;
    let n = 0n;
    for (const c of key) n = n * 58n + BigInt(alphabet.indexOf(c));
    const bytes = n ? Math.ceil(n.toString(2).length / 8) : 0;
    return bytes + /^1*/.exec(key)[0].length === 32;
  }

  function validCoordinate(value) {
    return Number.isSafeInteger(value?.slot) && value.slot > 0 && Number.isSafeInteger(value.slotIndex) && value.slotIndex >= 0;
  }
  function chainOrder(a,b) { return a.slot - b.slot || a.slotIndex - b.slotIndex; }

  function acceptedLotQuantity(raw, lot, symbol, now) {
    if (!lot || lot.unit !== symbol || !['exact','floor'].includes(lot.rounding) ||
        !validTime(lot.observedAt) || !validTime(lot.validUntil) || now < lot.observedAt || now >= lot.validUntil) return null;
    const quantity = decimal(raw), step = decimal(lot.step);
    if (quantity === null || step === null || quantity <= 0n || step <= 0n) return null;
    const remainder = quantity % step;
    if (lot.rounding === 'exact' && remainder !== 0n) return null;
    const rounded = quantity - remainder;
    if (rounded <= 0n) return null;
    const digits = rounded.toString().padStart(19, '0');
    const fraction = digits.slice(-18).replace(/0+$/, '');
    return digits.slice(0, -18) + (fraction ? '.' + fraction : '');
  }

  function purposeOf(order) {
    if (order.routeVerified !== true) return 'unknown';
    if (order.operation === 'cancel' || order.operation === 'reduceOnly') return order.operation;
    if (!['order', 'replace'].includes(order.operation) || order.positionFresh !== true) return 'unknown';

    const position = decimal(order.position);
    const quantity = decimal(order.quantity);
    return classifyPosition(order, position, quantity);
  }

  // Both live estimates and the guard classify in their native fixed-point precision.
  function classifyPosition(order, position, quantity) {
    if (position === null || quantity === null || quantity <= 0n || !['buy', 'sell'].includes(order.side))
      return 'unknown';
    if (order.mode === 'hedge') {
      // position is the nonnegative remaining quantity of the *identified* leg.
      if (position < 0n || !['long', 'short'].includes(order.leg)) return 'unknown';
      const increasesLeg = order.side === (order.leg === 'long' ? 'buy' : 'sell');
      if (order.effect === 'open' && increasesLeg) return position === 0n ? 'open' : 'increase';
      if (order.effect !== 'close' || increasesLeg || quantity > position) return 'unknown';
      return quantity === position ? 'close' : 'reduce';
    }
    if (order.mode !== 'net') return 'unknown';
    if (position === 0n) return 'open';
    if (position > 0n === (order.side === 'buy')) return 'increase';
    const remaining = position > 0n ? position : -position;
    if (quantity === remaining) return 'close';
    return quantity < remaining ? 'reduce' : 'reverse';
  }

  function evaluateOrder(order = {}) {
    const purpose = purposeOf(order);
    const result = (decision, reason, activeRules = []) => ({ decision, purpose, reason, activeRules });
    if (purpose === 'unknown')
      return result('unknown', tr('確定経路・建玉・注文数量を照合できないため通過します。', 'Allowed. Could not verify the confirmation step, position or order size.'));
    if (['cancel', 'reduceOnly', 'reduce', 'close'].includes(purpose)) {
      return result('pass', tr('取消または建玉を減らす操作のため通過します。', 'Allowed. This action cancels an order or reduces a position.'));
    }
    if (!validTime(order.now) || !Array.isArray(order.rules))
      return result('unknown', tr('休止条件を照合できないため通過します。', 'Allowed. Could not verify the pause conditions.'));
    const active = order.rules.filter(
      (rule) => rule?.status === 'active' && validTime(rule.until) && rule.until > order.now
    );
    if (active.length) return result('pause', tr('新規建玉を含み、休止条件に達しています。', 'Paused. This order adds exposure and a pause condition was met.'), active);
    if (order.rules.some((rule) => rule?.status !== 'inactive'))
      return result('unknown', tr('休止条件の根拠が不足しているため通過します。', 'Allowed. Insufficient data to verify a pause condition.'));
    return result('pass', tr('有効な休止条件に達していないため通過します。', 'Allowed. No enabled pause condition was met.'));
  }
  globalThis.PerpAtlasOrderDecision = Object.freeze({ decimal, validTime, validPublicKey, validCoordinate, chainOrder, acceptedLotQuantity, classifyPosition, evaluateOrder });
})();
