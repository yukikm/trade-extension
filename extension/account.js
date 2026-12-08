// Read-only public schemas from pacifica-fi/pacifica-mcp (account.ts, orders.ts)
// and Bulk-trade/bulk-client (bulk_api/messages/history.py).
import { decimal as fixedDecimal, textAmount } from './decimal.js';

const PACIFICA = 'https://api.pacifica.fi/api/v1/';
const BULK = 'https://mainnet-api1.bulk.trade/api/v1/account';
const MAX_ROWS = 30_000;
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function fail(message) {
  throw new Error(message);
}

function publicKey(input) {
  const key = String(input).trim();
  if (key.length >= 32 && key.length <= 44 && [...key].every((c) => ALPHABET.includes(c))) {
    let n = 0n;
    for (const c of key) n = n * 58n + BigInt(ALPHABET.indexOf(c));
    const bytes = n ? Math.ceil(n.toString(2).length / 8) : 0;
    if (bytes + /^1*/.exec(key)[0].length === 32) return key;
  }
  fail('32バイトのSolana公開アドレスを入力してください。');
}

async function request(fetcher, url, init = {}) {
  let response;
  try {
    response = await fetcher(url, {
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(15_000),
      ...init,
    });
  } catch {
    fail('取引所APIに接続できません。通信と拡張のサイト権限を確認してください。');
  }
  if (!response.ok) fail('取引所APIの取得に失敗しました（HTTP ' + response.status + '）。');
  const raw = await response.text();
  try {
    // BULK timestamps are u64 nanoseconds. Preserve large integer literals before conversion.
    return JSON.parse(raw, (_key, value, context) => {
      if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
        if (context?.source && /^\d+$/.test(context.source)) return context.source;
        throw new Error('unsupported integer');
      }
      return value;
    });
  } catch {
    fail('APIの数値または応答形式を読み取れません。');
  }
}

async function collectPages(readPage, decode, keepRow) {
  const rows = [],
    seen = new Set();
  let cursor = null;
  for (let page = 0; page < 300; page++) {
    const { data, next } = decode(await readPage(cursor));
    if (!Array.isArray(data)) fail('履歴ページの明細が欠けています。');
    const selected = keepRow ? data.filter(keepRow) : data;
    if (rows.length + selected.length > MAX_ROWS) fail('履歴が取込上限を超えています。');
    rows.push(...selected);
    if (next == null) return rows;
    if (!data.length || typeof next !== 'string' || !next || seen.has(next))
      fail('履歴のページ送りを完了できません。');
    cursor = next;
    seen.add(next);
  }
  fail('履歴ページ数が上限に達しました。');
}

function nextCursor(more, next) {
  if (more === false && next == null) return null;
  if (more === true && typeof next === 'string' && next) return next;
  fail('APIのページ送り情報が不完全です。');
}

function decimal(value, field, positive = false) {
  let str = String(value);
  if (typeof value === 'number' && Number.isFinite(value) && /e/i.test(str)) {
    if (Math.abs(value) < 1e-18) fail(field + ' の精度が取込上限を超えています。');
    str = textAmount(fixedDecimal(value));
  }
  if (!/^-?\d{1,32}(?:\.\d{1,18})?$/.test(str) || (positive && !(Number(str) > 0)))
    fail(field + ' の数値を確認できません。');
  return str;
}

function units(str) {
  const [whole, fraction = ''] = str.split('.');
  return BigInt(whole + fraction.padEnd(18, '0'));
}

function bigint(value, field) {
  if ((typeof value === 'number' && !Number.isSafeInteger(value)) || !/^\d{1,20}$/.test(String(value)))
    fail(field + ' が不正です。');
  return BigInt(value);
}

function timestamp(value) {
  if (!Number.isSafeInteger(value) || value < Date.UTC(2000, 0) || value > 8.64e15)
    fail('履歴の日時を読み取れません。');
  return value;
}

function instrument(row) {
  if (typeof row?.symbol !== 'string' || !row.symbol.trim() || row.symbol.length > 100)
    fail('銘柄が不明です。');
  return row.symbol;
}

function pacificaPage(body) {
  if (body?.success !== true) fail('Pacificaが履歴取得に失敗しました。');
  return { data: body.data, next: nextCursor(body.has_more, body.next_cursor) };
}

function pacificaInstrumentTypes(body) {
  if (body?.success !== true || !Array.isArray(body.data)) fail('Pacificaの市場種別を取得できません。');
  const types = new Map();
  for (const row of body.data) {
    const symbol = instrument(row);
    if (types.has(symbol)) fail('Pacificaの市場種別を一意に確認できません。');
    types.set(symbol, row.instrument_type);
  }
  return types;
}

function positions(envelope) {
  if (envelope?.success !== true || !Array.isArray(envelope.data)) fail('現在の建玉を照合できません。');
  const values = new Map();
  for (const row of envelope.data) {
    const symbol = instrument(row);
    if (values.has(symbol) || !['bid', 'ask'].includes(row.side)) fail('建玉の区分を特定できません。');
    const qty = units(decimal(row.amount, '建玉数量', true));
    values.set(symbol, [row.side === 'bid' ? qty : -qty, timestamp(row.updated_at)]);
  }
  return values;
}

function normalizePacifica(account, fills, funding, balance) {
  if (fills.length + funding.length > MAX_ROWS) fail('履歴が取込上限を超えています。');
  const records = [],
    ids = new Set();
  const base = (row, type) => {
    const symbol = instrument(row);
    const id = bigint(row.history_id, '履歴ID').toString();
    const identity = type + '/' + id;
    if (ids.has(identity)) fail('履歴のページ間でIDが重複しました。再取得してください。');
    ids.add(identity);
    return { type, account, venue: 'pacifica', symbol, time: timestamp(row.created_at), id };
  };
  for (const row of fills) {
    if (!['open_long', 'open_short', 'close_long', 'close_short'].includes(row.side))
      fail('約定の増減区分が不明です。');
    const buy = row.side === 'open_long' || row.side === 'close_short';
    const quantity = decimal(row.amount, '約定数量', true);
    const event = {
      ...base(row, 'fill'),
      side: buy ? 'buy' : 'sell',
      quantity,
      price: decimal(row.price, '約定価格', true),
      fee: decimal(row.fee, '手数料'),
    };
    records.push({ event, qty: units(quantity) * (buy ? 1n : -1n), opening: row.side.startsWith('open_') });
  }
  for (const row of funding) {
    if (!['bid', 'ask'].includes(row.side)) fail('資金調達履歴の保有方向が不明です。');
    const payout = decimal(row.payout, '資金調達額');
    const amount = payout.startsWith('-') ? payout.slice(1) : '-' + payout;
    records.push({
      event: { ...base(row, 'funding'), amount },
      qty: units(decimal(row.amount, '資金調達時の建玉', true)) * (row.side === 'bid' ? 1n : -1n),
    });
  }
  records.sort((a, b) => a.event.time - b.event.time || (BigInt(a.event.id) < BigInt(b.event.id) ? -1 : 1));
  const held = new Map(),
    last = new Map();
  for (const { event: e, qty, opening } of records) {
    const before = held.get(e.symbol) ?? 0n;
    const prev = last.get(e.symbol);
    if (prev && prev.time === e.time && prev.type !== e.type)
      fail('同時刻の約定と資金調達の順序を確認できません。');
    last.set(e.symbol, e);
    if (e.type === 'funding') {
      if (before !== qty) fail('資金調達時の建玉と復元した数量が一致しません。');
    } else {
      const after = before + qty;
      if ((opening && before * qty < 0n) || (!opening && (before * qty >= 0n || before * after < 0n)))
        fail('建玉ゼロの開始点から約定を復元できません。');
      held.set(e.symbol, after);
    }
  }
  for (const symbol of new Set([...held.keys(), ...balance.keys()])) {
    if ((held.get(symbol) ?? 0n) !== (balance.get(symbol)?.[0] ?? 0n))
      fail('現在の建玉と履歴の数量が一致しません。');
  }
  return { version: 1, startsFlat: true, events: records.map((record) => record.event) };
}

export async function loadPacificaHistory(input, { fetcher = globalThis.fetch } = {}) {
  const account = publicKey(input);
  const get = (path, cursor, paginated = false) => {
    const url = new URL(path, PACIFICA);
    url.searchParams.set('account', account);
    if (paginated) url.searchParams.set('limit', '200');
    if (cursor) url.searchParams.set('cursor', cursor);
    return request(fetcher, url);
  };
  const [before, types] = await Promise.all([
    get('positions').then(positions),
    request(fetcher, new URL('info', PACIFICA)).then(pacificaInstrumentTypes),
  ]);
  const isPerpetual = (row) => {
    const symbol = instrument(row);
    const type = types.get(symbol);
    if (type === 'spot') return false;
    if (type !== 'perpetual') fail(symbol + ' の市場種別を確認できません。');
    return true;
  };
  const [fills, funding] = await Promise.all([
    collectPages((cursor) => get('trades/history', cursor, true), pacificaPage, isPerpetual),
    collectPages((cursor) => get('funding/history', cursor, true), pacificaPage),
  ]);
  const after = positions(await get('positions'));
  for (const symbol of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(symbol),
      b = after.get(symbol);
    if (!a || !b || a[0] !== b[0] || a[1] !== b[1])
      fail('取得中に建玉が更新されました。再取得してください。');
  }
  return normalizePacifica(account, fills, funding, after);
}

function bulkTime(value) {
  // Published closed-position openTime/closeTime are epoch nanoseconds.
  return timestamp(Number(bigint(value, '建玉の日時') / 1_000_000n));
}

export async function loadBulkPositions(input, { fetcher = globalThis.fetch } = {}) {
  const account = publicKey(input);
  let coverage, interval;
  const rows = await collectPages(
    (cursor) =>
      request(fetcher, BULK, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'positions', user: account, limit: 200, ...(cursor && { cursor }) }),
      }),
    (body) => {
      // Older BULK API returns a bounded list, without a continuation token.
      if (Array.isArray(body)) {
        if (interval) fail('BULKの履歴形式が取得中に変化しました。');
        coverage = 'unknown';
        return { data: body.map((item) => item.positions), next: null };
      }
      const p = body?.page;
      if (!['complete', 'partial', 'unknown'].includes(p?.coverage)) fail('BULKの履歴範囲を読み取れません。');
      const start = bigint(p.startSlot, '開始スロット'),
        end = bigint(p.endSlot, '終了スロット'),
        asOf = bigint(p.asOfSlot, '基準スロット');
      const min = p.minAvailableSlot == null ? null : bigint(p.minAvailableSlot, '最古のスロット');
      if (start > end || end > asOf || (p.coverage === 'complete' && min !== null && min > start))
        fail('BULKの履歴期間が一致しません。');
      const range = [start, end, asOf].join('/');
      if (interval != null && (interval !== range || coverage !== p.coverage))
        fail('BULKの履歴範囲が取得中に変化しました。');
      coverage = p.coverage;
      interval = range;
      return { data: body.data, next: nextCursor(p.hasMore, p.nextCursor) };
    }
  );
  const seen = new Set();
  const positions = rows
    .map((row) => {
      if (row?.owner !== account) fail('BULKから異なる口座の履歴が返されました。');
      const symbol = instrument(row);
      const openedAt = bulkTime(row.openTime),
        closedAt = bulkTime(row.closeTime);
      if (closedAt < openedAt) fail('決済日時が開始日時より前です。');
      if (interval) {
        const slot = bigint(row.closeSlot, '決済スロット'),
          seq = bigint(row.sequence, '決済の順序');
        const [start, end] = interval.split('/').map(BigInt);
        if (slot < start || slot > end) fail('BULKの取得期間外の明細です。');
        const identity = [row.isoPubkey ?? account, symbol, slot, seq].join('/');
        if (seen.has(identity)) fail('BULKの決済履歴が重複しています。');
        seen.add(identity);
      }
      return {
        symbol,
        openedAt,
        closedAt,
        reason: typeof row.closeReason === 'string' ? row.closeReason : '不明',
        realized: decimal(row.realizedPnl, '確定損益'),
        fees: decimal(row.fees, '手数料'),
        funding: decimal(row.funding, '資金調達'),
        entry: decimal(row.avgOpenPrice, '平均建値', true),
        exit: decimal(row.avgClosePrice, '平均決済値', true),
      };
    })
    .sort((a, b) => b.closedAt - a.closedAt);
  return { coverage, interval, positions };
}

const el = (tag, text) => {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  return node;
};

function rowsByHundred(container, rows, draw) {
  if (!rows.length) return;
  const list = el('div'),
    more = el('button', '次の100件');
  more.type = 'button';
  let offset = 0;
  function appendPage() {
    const chunk = rows.slice(offset, offset + 100);
    for (const row of chunk) list.append(draw(row));
    offset += chunk.length;
    more.hidden = offset >= rows.length;
  }
  more.addEventListener('click', appendPage);
  container.append(list, more);
  appendPage();
}

function showBulk(container, result) {
  const coverageText = {
    complete: 'API指定期間の全ページを取得',
    partial: '一部期間の記録が欠損',
    unknown: '取得可能な範囲のみ・全期間の網羅性は不明',
  };
  container.replaceChildren(
    el('p', 'BULK決済済み建玉 ' + result.positions.length + '件 ｜ ' + coverageText[result.coverage])
  );
  if (result.interval) {
    const [from, to] = result.interval.split('/');
    container.append(el('small', '対象スロット ' + from + ' 〜 ' + to));
  }
  if (!result.positions.length) return;
  container.append(el('p', '確定損益・手数料・資金調達は取引所が返した各項目です（USD）。'));
  rowsByHundred(container, result.positions, (p) => {
    const details = el('details');
    details.append(
      el(
        'summary',
        p.symbol +
          ' ｜ ' +
          new Date(p.closedAt).toISOString().slice(0, 16).replace('T', ' ') +
          ' UTC ｜ 確定損益 $' +
          p.realized
      )
    );
    details.append(
      el('p', '開始 ' + new Date(p.openedAt).toISOString() + '　決済 ' + new Date(p.closedAt).toISOString()),
      el(
        'p',
        '平均建値 $' +
          p.entry +
          '　平均決済値 $' +
          p.exit +
          '　手数料 $' +
          p.fees +
          '　資金調達 $' +
          p.funding +
          '　決済理由 ' +
          p.reason
      )
    );
    return details;
  });
}

export function renderAccount(container, { venue, onHistory }) {
  const name = { pacifica: 'Pacifica', bulk: 'BULK', jupiter: 'Jupiter Perps', phoenix: 'Phoenix Perp' }[
    venue
  ];
  if (!name) return;
  const details = el('details');
  details.append(el('summary', name + ' 公開アドレスで履歴を読む'));
  const form = el('form'),
    label = el('label', 'Solana公開アドレス ');
  const input = el('input'),
    button = el('button', '履歴を取得');
  const output = el('div'),
    status = el('p');
  input.type = 'text';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.required = true;
  input.maxLength = 44;
  button.type = 'submit';
  status.setAttribute('role', 'status');
  label.append(input);
  form.append(label);
  const index = el('input');
  if (venue === 'phoenix') {
    const indexLabel = el('label', 'Trader PDA index ');
    index.type = 'number';
    index.min = '0';
    index.max = '255';
    index.value = '0';
    index.required = true;
    indexLabel.append(index);
    form.append(indexLabel);
  }
  form.append(button);
  details.append(
    el(
      'p',
      '入力した公開アドレスを' +
        name +
        'の公開APIに送ります。' +
        (venue === 'pacifica'
          ? '数量を照合できた約定と資金調達履歴は、この端末に取り込みます。'
          : '取引所の履歴をこの画面に表示します。')
    ),
    form,
    status,
    output
  );
  container.replaceChildren(details);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    input.disabled = true;
    output.replaceChildren();
    status.textContent = '履歴を照会中…';
    try {
      if (venue === 'bulk') {
        const data = await loadBulkPositions(input.value);
        showBulk(output, data);
        status.textContent = '取得しました。';
      } else if (venue === 'jupiter') {
        const rows = await loadJupiterTrades(input.value);
        const fills = rows.filter((r) => r.kind === 'fill').length;
        const collateralMoves = rows.filter((r) => r.kind === 'collateral').length;
        const other = rows.length - fills - collateralMoves;
        const otherCount = other ? `・変動額未確認 ${other}件` : '';
        output.append(el('p', `Jupiter 約定 ${fills}件・担保移動 ${collateralMoves}件${otherCount}（全${rows.length}件をAPIと照合済み）`));
        rowsByHundred(output, rows, (row) => nativeDetails(row.title, row.lines));
        status.textContent = '取得しました。';
      } else if (venue === 'phoenix') {
        const account = publicKey(input.value),
          pdaIndex = Number(index.value);
        const rows = await loadPhoenixPositions(account, pdaIndex);
        output.append(el('p', 'Phoenix 決済済み建玉 ' + rows.length + '件 ｜ Trader PDA index ' + pdaIndex));
        rowsByHundred(output, rows, (row) => showPhoenixPosition(account, pdaIndex, row));
        status.textContent = '取得しました。';
      } else {
        const history = await loadPacificaHistory(input.value);
        if (!container.isConnected) return;
        if (history.events.length) {
          await onHistory(history);
          status.textContent = history.events.length + '件の履歴を取り込みました。';
        } else status.textContent = '取引所から取得できた履歴は0件です。';
      }
    } catch (error) {
      status.textContent = error.message;
    } finally {
      button.disabled = false;
      input.disabled = false;
    }
  });
}

function nativeDetails(title, lines) {
  const details = el('details');
  details.append(el('summary', title));
  for (const line of lines) details.append(el('p', line));
  return details;
}

const MINTS = {
  So11111111111111111111111111111111111111112: 'SOL',
  '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh': 'BTC',
  '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs': 'ETH',
};

const iso = (time) => new Date(time).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';

// jup-ag/cli d8d7386, PerpsClient.getTrades and PerpsCommand.history.
// size and price are both in USD. The per-fill ledger preserves reported PnL
// and costs, since base exposure and annualized borrow cannot be inferred from size alone.
export async function loadJupiterTrades(input, { fetcher = globalThis.fetch, now = Date.now() } = {}) {
  const account = publicKey(input);
  const rows = [],
    ids = new Set();
  const until = String(Math.floor(now / 1000));
  let total;
  do {
    const url = new URL('https://perps-api.jup.ag/v2/trades');
    url.search = new URLSearchParams({
      walletAddress: account,
      start: String(rows.length),
      end: String(rows.length + 100),
      createdAtBefore: until,
    });
    const body = await request(fetcher, url);
    if (
      !Array.isArray(body?.dataList) ||
      !Number.isSafeInteger(body.count) ||
      body.count < 0 ||
      body.count > MAX_ROWS ||
      (total != null && total !== body.count) ||
      rows.length + body.dataList.length > body.count
    )
      fail('Jupiterの取引件数が一致しません。');
    total = body.count;
    if (!body.dataList.length && rows.length < total) fail('Jupiterの履歴に欠損があります。');
    for (const t of body.dataList) {
      if (
        t?.owner !== account ||
        !['long', 'short'].includes(t.side) ||
        !['Increase', 'Decrease'].includes(t.action) ||
        typeof t.txHash !== 'string' ||
        !t.txHash ||
        typeof t.positionPubkey !== 'string' ||
        !t.positionPubkey ||
        typeof t.mint !== 'string' ||
        !t.mint
      )
        fail('Jupiterの口座・約定を確認できません。');
      const key = JSON.stringify([t.txHash, t.positionPubkey, t.action, t.size, t.price, t.collateralUsdDelta]);
      if (ids.has(key)) fail('Jupiterの約定記録が重複しています。');
      ids.add(key);
      const time = timestamp(t.createdTime * 1000);
      const size = decimal(t.size, '取引サイズ');
      let kind = 'fill';
      let action = t.action === 'Increase' ? '増加' : '減少';
      let detail;
      if (units(size) === 0n) {
        const delta = t.collateralUsdDelta == null ? null : decimal(t.collateralUsdDelta, '担保変動額');
        if (delta != null && units(delta) !== 0n) {
          kind = 'collateral';
          action = delta.startsWith('-') ? '担保追加' : '担保引出';
          detail = action + ' $' + delta.replace(/^-/, '');
        } else {
          kind = 'unclassified';
          action = 'サイズ変動なし';
          detail = '担保の変動額を確認できません。';
        }
      } else {
        const pnl = t.pnl == null ? '未計上' : '$' + decimal(t.pnl, '取引損益');
        detail = `サイズ $${size}　約定価格 $${decimal(t.price, '価格', true)}　取引所計上の損益 ${pnl}`;
      }
      rows.push({
        kind,
        time,
        title:
          (MINTS[t.mint] ?? t.mint) +
          ' ' +
          (t.side === 'long' ? 'ロング' : 'ショート') +
          action +
          ' ｜ ' +
          iso(time),
        lines: [
          detail,
          '手数料 $' +
            decimal(t.fee, '手数料') +
            '　借入料 $' +
            decimal(t.borrowFee, '借入料') +
            '（各API項目）',
          'トランザクション ' + t.txHash,
        ],
      });
    }
  } while (rows.length < total);
  return rows.sort((a, b) => b.time - a.time);
}

function dateValue(str) {
  if (typeof str !== 'string' || !/(?:Z|[+-]\d\d:\d\d)$/i.test(str))
    fail('日時のタイムゾーンを確認できません。');
  return timestamp(Date.parse(str));
}

// @ellipsis-labs/rise 0.14.1 src/api/positions/client.ts and types.ts.
async function phoenixPages(input, index, suffix, params, fetcher) {
  const account = publicKey(input);
  if (!Number.isInteger(index) || index < 0 || index > 255) fail('Trader PDA index は0〜255の整数です。');
  return collectPages(
    (cursor) => {
      const url = new URL('https://perp-api.phoenix.trade/v1/users/' + account + '/positions' + suffix);
      url.search = new URLSearchParams({
        ...params,
        traderPdaIndex: String(index),
        limit: '100',
        ...(cursor && { cursor }),
      });
      return request(fetcher, url);
    },
    (body) => ({ data: body?.data, next: nextCursor(body?.hasMore, body?.nextCursor) })
  );
}

export async function loadPhoenixPositions(input, index = 0, { fetcher = globalThis.fetch } = {}) {
  const account = publicKey(input),
    ids = new Set();
  const rows = await phoenixPages(account, index, '', { status: 'closed' }, fetcher);
  return rows
    .map((p) => {
      if (
        p?.userPubkey !== account ||
        p.traderPdaIndex !== index ||
        !Number.isSafeInteger(p.subaccountIndex) ||
        p.subaccountIndex < 0 ||
        p.status !== 'closed' ||
        !['long', 'short'].includes(p.side) ||
        typeof p.marketSymbol !== 'string' ||
        !p.marketSymbol ||
        typeof p.positionId !== 'string' ||
        !p.positionId ||
        ids.has(p.positionId) ||
        typeof p.complete !== 'boolean'
      )
        fail('Phoenixの口座・決済記録を照合できません。');
      ids.add(p.positionId);
      const closed = dateValue(p.closedAt),
        opened = dateValue(p.openedAt);
      if (opened > closed) fail('開閉時刻の順序が不正です。');
      const completeness = p.complete ? '純損益' : '一部履歴の純損益';
      return {
        id: p.positionId,
        closed,
        title:
          p.marketSymbol +
          ' ' +
          (p.side === 'long' ? 'ロング' : 'ショート') +
          ' ｜ ' +
          iso(closed) +
          ' ｜ ' +
          completeness +
          ' $' +
          decimal(p.netPnl, '純損益'),
        lines: [
          '開始 ' + iso(opened) + '　サブ口座 ' + p.subaccountIndex,
          '平均建値 $' +
            decimal(p.avgEntryPrice, '平均建値', true) +
            '　平均決済値 $' +
            decimal(p.avgExitPrice, '平均決済値', true),
          '価格損益 $' +
            decimal(p.realizedPnl, '価格損益') +
            '　資金調達の受払 $' +
            decimal(p.fundingPayment, '資金調達') +
            '　手数料 $' +
            decimal(p.fees, '手数料'),
          p.complete
            ? '取引所が建玉の記録を完全と判定'
            : '取引所の記録に欠損があります。金額は取得できた部分の合計です。',
        ],
      };
    })
    .sort((a, b) => b.closed - a.closed);
}

async function phoenixTrades(account, index, id) {
  const records = await phoenixPages(
    account,
    index,
    '/' + encodeURIComponent(id) + '/trades',
    {},
    globalThis.fetch
  );
  const seen = new Set();
  return records.map((t) => {
    const key = [t.slot, t.slotIndex, t.eventIndex].map((n) => bigint(n, '約定の識別子')).join('/');
    if (seen.has(key)) fail('Phoenixの約定履歴が重複しています。');
    seen.add(key);
    const action =
      { open: '新規', increase: '増玉', reduce: '部分決済', close: '決済' }[t.action] ?? '区分不明';
    return {
      title:
        iso(dateValue(t.timestamp)) +
        '　' +
        action +
        '　' +
        decimal(t.size, '約定数量', true) +
        ' 枚 × $' +
        decimal(t.price, '約定価格', true),
      lines: [
        '約定後の建玉 ' +
          decimal(t.sizeAfter, '約定後数量') +
          '　手数料 $' +
          decimal(t.fees, '手数料') +
          '　次の約定までの資金調達 $' +
          decimal(t.funding, '資金調達'),
      ],
    };
  });
}

function showPhoenixPosition(account, index, row) {
  const details = nativeDetails(row.title, row.lines);
  const button = el('button', 'この建玉の約定を取得');
  const output = el('div');
  button.type = 'button';
  output.setAttribute('role', 'status');
  button.addEventListener('click', async () => {
    button.disabled = true;
    output.textContent = '約定を取得中…';
    try {
      const trades = await phoenixTrades(account, index, row.id);
      output.replaceChildren(el('p', trades.length + '件の約定'));
      rowsByHundred(output, trades, (t) => nativeDetails(t.title, t.lines));
      button.remove();
    } catch (error) {
      output.textContent = error.message;
      button.disabled = false;
    }
  });
  details.append(button, output);
  return details;
}
