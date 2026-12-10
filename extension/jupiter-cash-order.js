// The trade API gives seconds, USD deltas and transaction identities. Only a
// schedule consistent with every affected PDA can witness a cash drawdown.
const min = (a,b) => a < b ? a : b;
const max = (a,b) => a > b ? a : b;

export function jupiterCashBounds(transactions) {
  const groups = new Map(), pdas = new Map();
  let freeGain = 0n, freeLoss = 0n, freeUnknown = false, total = 0n, losses = 0n;
  for (const {amount,moves} of transactions) {
    if (amount != null) {
      total += amount;
      losses += min(amount,0n);
    }
    if (!moves.length) {
      if (amount == null) freeUnknown = true;
      else if (amount > 0n) freeGain += amount;
      else freeLoss += amount;
      continue;
    }
    const seen = new Set();
    const steps = moves.map(move => {
      if (!pdas.has(move.pda)) pdas.set(move.pda,{index:pdas.size,...move});
      const {index} = pdas.get(move.pda);
      seen.add(index);
      return {index,delta:move.delta};
    }).sort((a,b) => a.index - b.index);
    if (seen.size !== moves.length) return {invalid:true};
    const key = JSON.stringify([amount?.toString(),steps.map(s=>[s.index,s.delta.toString()])]);
    const group = groups.get(key) ?? {amount,steps,count:0};
    group.count++;
    groups.set(key,group);
  }
  const kinds = [...groups.values()], balances = [...pdas.values()];
  const independentPdas = kinds.every(k=>k.steps.length === 1);
  const outer = {total,worst:losses,best:transactions.some(t=>t.amount == null) ? 0n : min(total,0n)};
  if (independentPdas && outer.worst === outer.best) return outer;

  // Equal economic changes are interchangeable. Each mixed-radix state
  // represents the set of executed transactions, not its permutations.
  // Bound work on exceptionally dense seconds: the independent-order bounds
  // still prove any order-invariant crossing without fabricating an order.
  let states = 1;
  for (const group of kinds) {
    group.stride = states;
    states *= group.count + 1;
    if (states * kinds.length > 500000) return independentPdas ? outer : {invalid:true};
  }
  const best = new Array(states), worst = new Array(states);
  best[0] = worst[0] = 0n;
  for (let id = 0; id < states-1; id++) {
    if (best[id] == null) continue;
    const held = balances.map(p=>p.held), used = balances.map(()=>0);
    let cash = 0n, hasUnknown = false;
    const counts = kinds.map(group => {
      const count = Math.floor(id / group.stride) % (group.count+1);
      if (count) {
        const n = BigInt(count);
        if (group.amount == null) hasUnknown = true;
        else cash += n * group.amount;
        for (const {index,delta} of group.steps) {
          held[index] += n*delta;
          used[index] += count;
        }
      }
      return count;
    });
    for (const [i,group] of kinds.entries()) {
      if (counts[i] === group.count) continue;
      if (group.steps.some(({index,delta}) => {
        const after = held[index]+delta, p = balances[index];
        return after < 0n || (delta <= 0n && !held[index]) ||
          (p.latest && !after && used[index]+1 < p.count);
      })) continue;
      const next = id+group.stride;
      // An unknown payment could cover all later losses. Keep only the
      // minimum reached before that payment on this feasible path.
      const stops = hasUnknown || group.amount == null;
      const high = stops ? best[id] : min(best[id],cash+group.amount);
      const low = stops ? worst[id] : min(worst[id],cash+group.amount);
      best[next] = best[next] == null ? high : max(best[next],high);
      worst[next] = worst[next] == null ? low : min(worst[next],low);
    }
  }
  if (best.at(-1) == null) return {invalid:true};
  const unknown = transactions.some(t=>t.amount == null);
  // Unconstrained gains can precede all constrained transactions on the
  // best path, losses can follow them. Reverse those placements for the worst.
  const high = freeUnknown ? 0n : min(0n,freeGain + best.at(-1));
  return {total,worst:freeLoss+worst.at(-1),best:unknown ? high : min(high,total)};
}
