// At one timestamp, orders established by a single source are preserved.
// Separate markets or transactions can interleave. Work with the lowest
// balance over *every* such interleaving without enumerating permutations.
export function cashStreams(rows) {
  const groups = new Map(), streams = [];
  for (const row of rows) {
    if (row.stream == null || !Number.isSafeInteger(row.streamOrder)) {
      streams.push([row]);
      continue;
    }
    if (!groups.has(row.stream)) groups.set(row.stream,[]);
    groups.get(row.stream).push(row);
  }
  for (const group of groups.values()) {
    group.sort((a,b) => a.streamOrder - b.streamOrder);
    if (group.some((r,i) => i && r.streamOrder === group[i-1].streamOrder)) {
      for (const row of group) streams.push([row]);
    } else streams.push(group);
  }
  return streams;
}

// Cut a chain at its highest balance. On the way to the peak, split whenever
// we recover the starting balance. Each resulting block can run given a
// minimum reserve (need) and leaves a nonnegative gain. An unfinished block
// cannot finance another chain. Fold easier successors into a harder
// predecessor so sorting all blocks by need respects each chain's constraints.
function addBlocks(chain, from, to, step, blocks) {
  let sum = 0n, need = 0n, previous;
  for (let i = from; i !== to; i += step) {
    sum += step === 1 ? chain[i].amount : -chain[i].amount;
    if (sum < 0n) {
      if (-sum > need) need = -sum;
    } else {
      if (previous && previous.need >= need) { previous.gain += sum; previous.end = i; }
      else { previous = {chain,need,gain:sum,end:i}; blocks.push(previous); }
      sum = need = 0n;
    }
  }
}

function reserve(blocks) {
  blocks.sort((a,b) => a.need < b.need ? -1 : a.need > b.need ? 1 : 0);
  let gain = 0n, required = 0n;
  for (const block of blocks) {
    if (block.need - gain > required) required = block.need - gain;
    gain += block.gain;
  }
  return required;
}

export function prefixBounds(streams, checkBudget) {
  let worst = 0n, total = 0n;
  const forward = [], backward = [], lows = new Map();
  for (const chain of streams) {
    let amount = 0n, low = 0n, high = 0n, peak = 0;
    for (const [i,row] of chain.entries()) {
      amount += row.amount;
      if (amount < low) low = amount;
      if (amount > high) { high = amount; peak = i + 1; }
    }
    lows.set(chain,low);
    worst += low;
    total += amount;
    addBlocks(chain,0,peak,1,forward);
    addBlocks(chain,chain.length-1,peak-1,-1,backward);
  }
  // At the combined peak the two schedules meet. Running the tail backward
  // from the common final balance yields its required reserve in forward USD.
  const first = -reserve(forward), last = total - reserve(backward);
  if (checkBudget != null) {
    // Run every affordable gain first. Any other unfinished block consumes
    // reserve, so it cannot extend the reachable prefix of a target chain.
    let available = checkBudget;
    const progress = new Map();
    for (const block of forward) {
      if (available <= block.need) break;
      available += block.gain;
      progress.set(block.chain,block.end);
    }
    for (const chain of streams) {
      let left = available, prior = 0n, low = 0n, reachable = true;
      const end = progress.get(chain) ?? -1;
      for (const [i,row] of chain.entries()) {
        row.mustHitBefore = !reachable;
        row.canHitBefore = checkBudget + worst - lows.get(chain) + low <= 0n;
        prior += row.amount;
        if (prior < low) low = prior;
        if (i > end) {
          left += row.amount;
          if (left <= 0n) reachable = false;
        }
      }
    }
  }
  return {worst,best:first < last ? first : last,total};
}

// Phoenix indexes trades within the slot. Funding without an index may be
// posted anywhere in it. Legs sharing a chain coordinate settle atomically.
export function slotPrefixBounds(rows) {
  const indexed = new Map(), funding = [];
  for (const row of rows) {
    if (!Number.isSafeInteger(row.sequence)) {
      if (row.amount == null) return {best:0n};
      funding.push([row]);
      continue;
    }
    const trade = indexed.get(row.sequence) ?? {sequence:row.sequence,amount:0n};
    trade.amount = row.amount == null || trade.amount == null ? null : trade.amount + row.amount;
    indexed.set(row.sequence,trade);
  }
  const trades = [...indexed.values()].sort((a,b) => a.sequence - b.sequence);
  const missing = trades.findIndex(t => t.amount == null);
  if (missing < 0) return prefixBounds([...funding,trades]);

  // A missing payment can cover all later losses. For the most favorable
  // balance before it, apply all unordered credits first and defer debits.
  let balance = 0n, best = 0n;
  for (const [receipt] of funding) if (receipt.amount > 0n) balance += receipt.amount;
  for (let i = 0; i < missing; i++) {
    balance += trades[i].amount;
    if (balance < best) best = balance;
  }
  return {best};
}
