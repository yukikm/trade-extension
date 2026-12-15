// Shared by the isolated panel, journal, extension worker and AI server.
// Only stats can cross the AI boundary. Points are for local market lookups.
(() => {
  const limit = 50;
  const sides = ['long', 'short'];
  const actions = ['open', 'add', 'reduce', 'close'];
  const durations = ['under15m', 'from15mTo1h', 'atLeast1h'];
  const halves = ['newer', 'older'];
  const repeats = ['within5m', 'sameSide'];
  const groups = ['total', ...sides, ...actions, ...durations, ...halves, ...repeats];
  const fields = ['count', 'wins', 'losses', 'flat'];
  const sources = ['auto', 'screen', 'import'];
  const unknown = g => g.count - g.wins - g.losses - g.flat;
  const exact = (obj, keys) => obj !== null && typeof obj === 'object' && !Array.isArray(obj) &&
    Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));

  function validStats(stats) {
    if (!exact(stats, ['source', 'basis', ...groups]) || !sources.includes(stats.source)) return false;
    const { source, basis, total } = stats;
    for (const key of groups) {
      const g = stats[key];
      if (!exact(g, fields) || !fields.every(k => Number.isInteger(g[k]) && g[k] >= 0 && g[k] <= limit) ||
          unknown(g) < 0) return false;
    }
    if (!total.count || stats.newer.count !== Math.ceil(total.count / 2)) return false;
    if (basis === 'none') {
      if (unknown(total) !== total.count) return false;
    } else if (unknown(total) === total.count ||
        !(source === 'auto' && basis === 'gross' || source === 'screen' && basis === 'realized' ||
          source === 'import' && ['net', 'tradeNet'].includes(basis))) return false;
    // Each partition must fit the sample, including its unknown outcomes.
    // Some rows lack a direction, action or verified opening time.
    function fits(keys, complete = false) {
      const sum = read => keys.reduce((n, key) => n + read(stats[key]), 0);
      return fields.every(k => sum(g => g[k]) <= total[k]) && sum(unknown) <= unknown(total) &&
        (!complete || sum(g => g.count) === total.count);
    }
    return fits(halves, true) && fits(sides) && fits(actions) && fits(durations) &&
      repeats.every(k => stats[k].count < total.count && fits([k])) &&
      stats.sameSide.count <= Math.max(0, stats.long.count - 1) + Math.max(0, stats.short.count - 1) &&
      (source === 'import' ? stats.close.count === total.count : durations.every(k => !stats[k].count)) &&
      ['wins','losses','flat'].every(k => stats.close[k] + stats.reduce[k] === total[k]);
  }

  function outcome(row, basis, action) {
    if (basis === 'none' || !['close','reduce'].includes(action)) return;
    // Screen previews distinguish explicitly realized values from generic
    // P&L. Use only their sign, without assuming how fees were handled.
    if (basis === 'realized' && row.pnlKind !== 'realized') return;
    const amount = basis === 'gross' || basis === 'realized' ? row.pnl :
      Object.hasOwn(row, basis + 'Exact') ? row[basis + 'Exact'] : row[basis];
    if (!(typeof amount === 'number' || (typeof amount === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(amount))) ||
        !Number.isFinite(Number(amount))) return;
    return amount > 0 ? 'wins' : amount < 0 ? 'losses' : 'flat';
  }

  // Callers supply a single source and account scope. Never merge imported
  // positions with a preview, or guess a time zone from an unresolved row.
  function observations(rows, source, symbol, now) {
    const market = globalThis.PerpAtlasHistoryMarket;
    if (!sources.includes(source) || !Array.isArray(rows) || !Number.isSafeInteger(now)) return null;
    const imported = source === 'import';
    const selected = [];
    for (const row of rows) {
      if (!row || row.unfilled || row.kind === 'funding' || row.activity === 'funding') continue;
      const time = imported ? row.closedAt : row.time;
      if (!Number.isSafeInteger(time) || time < Date.UTC(2020, 0, 1) + 300_000 || time > now ||
          (imported && row.closedAfterMs && time === now)) continue;
      const asset = imported && row.symbol != null ? market.spotReferenceAsset(row) : row.symbol ?? symbol;
      if (!market.isMarketSymbol(asset) || (symbol && asset !== symbol)) continue;
      selected.push({ row, time, asset });
    }
    // The ledger resolves sub-ms and chain-order ties. Stable sort preserves
    // that order and never conflates distinct fills in the same second.
    const sample = selected.sort((a,b) => b.time - a.time).slice(0, limit);
    if (!sample.length) return null;
    const tradeNet = ({ row }) => Object.hasOwn(row, 'tradeNet') || Object.hasOwn(row, 'tradeNetExact');
    const basis = source === 'screen' ? 'realized' : !imported ? 'gross' :
      sample.every(tradeNet) ? 'tradeNet' : sample.some(tradeNet) ? 'none' : 'net';
    for (const point of sample) {
      const { row } = point;
      const kind = row.activity ?? row.kind;
      const type = imported ? 'close' : kind === 'increase' ? 'add' : kind === 'decrease' ? 'reduce' :
        actions.includes(kind) ? kind : row.action ?? (row.exit > 0 ? 'close' : null);
      point.action = actions.includes(type) ? type : null;
      point.result = outcome(row, basis, point.action);
    }
    return { sample, basis };
  }

  // Recheck against wall time even when the current preview is cached. A
  // burst of fills with one timestamp cannot trigger a notice by itself.
  function recentActivity(rows, { source, symbol, now = Date.now() } = {}) {
    if (!['auto', 'screen'].includes(source) || !globalThis.PerpAtlasHistoryMarket.isMarketSymbol(symbol)) return null;
    const sample = observations(rows, source, symbol, now)?.sample;
    if (!sample) return null;
    function notice(kind, minutes, minimum) {
      const recent = sample.filter(({ time, result }) =>
        time >= now - minutes * 60_000 && (kind !== 'losses' || result === 'losses'));
      if (new Set(recent.map(point => point.time)).size < minimum) return null;
      return { kind, count:recent.length, minutes, latest:recent[0].time,
        expires:recent.at(-1).time + minutes * 60_000 + 1 };
    }
    return notice('losses', 30, 3) ?? notice('pace', 5, 5);
  }

  function summarize(rows, { source, symbol, now = Date.now() } = {}) {
    const records = observations(rows, source, symbol, now);
    if (!records) return null;
    const { sample, basis } = records;
    const imported = source === 'import';
    const stats = { source, basis };
    for (const key of groups) stats[key] = { count:0, wins:0, losses:0, flat:0 };
    const points = sample.map(({ row, time, asset, action, result }, index) => {
      const side = sides.includes(row.side) ? row.side : null;
      function add(key) {
        stats[key].count++;
        if (result) stats[key][result]++;
      }
      add('total');
      add(index < Math.ceil(sample.length / 2) ? 'newer' : 'older');
      if (side) add(side);
      if (action) add(action);
      if (imported && Number.isSafeInteger(row.openedAt) && row.openedAt > 0 && row.openedAt <= time) {
        const held = time - row.openedAt;
        add(held < 900_000 ? 'under15m' : held < 3_600_000 ? 'from15mTo1h' : 'atLeast1h');
      }
      // Adjacent observations describe cadence only. A pair of fills can
      // belong to the same position, and two closes can overlap.
      const prior = sample[index + 1];
      if (prior && time > prior.time && asset === prior.asset && row.market === prior.row.market &&
          row.symbol === prior.row.symbol) {
        if (time - prior.time <= 300_000) add('within5m');
        if (side && side === prior.row.side) add('sameSide');
      }
      return { time, asset, side, action };
    });
    if (unknown(stats.total) === stats.total.count) stats.basis = 'none';
    return { stats, points };
  }

  globalThis.PerpAtlasTradeTrends = Object.freeze({ limit, summarize, validStats, recentActivity });
})();
