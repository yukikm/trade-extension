// GMTrade Store IDL and SDK revision 15bedeb8be949184e248bd502a2d46b154176e0b.
// See docs/gmtrade-history.md for the wire format and conversion sources.
const PROGRAM = 'Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo';
const AUTHORITY = '8a4wJ2bMiH6XWDZ7biTnejkss8VG7GMwd9Mg6F5fDfHF';
const TRADE_TAG = [228, 69, 165, 46, 81, 203, 154, 29, 189, 219, 127, 211, 78, 230, 97, 238];
const RPC = 'https://api.mainnet-beta.solana.com';
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const PAGE = 8;
const DISPLAY_PAGE = 100;

function base58Bytes(value, limit) {
  if (typeof value !== 'string' || !value.length || value.length > limit)
    throw new Error('Base58データの長さが不正です。');
  let number = 0n;
  for (const char of value) {
    const digit = ALPHABET.indexOf(char);
    if (digit < 0) throw new Error('Base58以外の文字が含まれています。');
    number = number * 58n + BigInt(digit);
  }
  const bytes = [];
  while (number) {
    bytes.push(Number(number % 256n));
    number /= 256n;
  }
  for (let i = 0; value[i] === '1'; i++) bytes.push(0);
  return Uint8Array.from(bytes.reverse());
}

function base58(bytes) {
  let result = '',
    n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  while (n) {
    result = ALPHABET[Number(n % 58n)] + result;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    result = '1' + result;
  }
  return result;
}

function validKey(value) {
  return (
    typeof value === 'string' &&
    /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value) &&
    base58Bytes(value, 44).length === 32
  );
}

function fixedUsd(raw) {
  const unsigned = raw < 0n ? -raw : raw;
  const digits = unsigned.toString().padStart(21, '0');
  const fraction = digits.slice(-20).replace(/0+$/, '');
  return (raw < 0n ? '-' : '') + digits.slice(0, -20) + (fraction ? '.' + fraction : '');
}

function decodeTrade(bytes, signature, slot) {
  if (!TRADE_TAG.every((byte, i) => bytes[i] === byte)) return null;
  if (bytes.length !== 1248) throw new Error('TradeEventのサイズが対応版と異なります。');
  let offset = 16;
  const skip = (count) => {
    offset += count;
  };
  const key = () => {
    const value = base58(bytes.subarray(offset, offset + 32));
    offset += 32;
    return value;
  };
  function integer(size, signed = false) {
    let n = 0n;
    for (let i = offset + size - 1; i >= offset; i--) n = n * 256n + BigInt(bytes[i]);
    offset += size;
    return signed ? BigInt.asIntN(size * 8, n) : n;
  }
  function state() {
    const id = integer(8);
    skip(24);
    const tokens = integer(16),
      collateral = integer(16),
      usd = integer(16);
    skip(4 * 16 + 128);
    return { id, tokens, collateral, usd };
  }
  const flags = Number(integer(1));
  skip(7);
  const trade = integer(8);
  skip(32); // keeper authority
  const store = key(),
    market = key(),
    user = key(),
    position = key(),
    order = key();
  skip(32);
  const ts = integer(8, true),
    tradeSlot = integer(8);
  const before = state(),
    after = state();
  if (
    flags > 7 ||
    trade !== after.id ||
    trade <= before.id ||
    tradeSlot !== BigInt(slot) ||
    ts < 0n ||
    ts > 8640000000000n
  )
    throw new Error('イベントの時刻・スロット・建玉の版が不整合です。');
  const increase = (flags & 4) !== 0;
  if (
    increase
      ? after.tokens < before.tokens || after.usd < before.usd
      : after.tokens > before.tokens || after.usd > before.usd
  ) {
    throw new Error('イベントの方向と数量の増減が一致しません。');
  }
  skip(80); // EventTransferOut and trailing padding
  const prices = {};
  for (const token of ['index', 'long', 'short']) prices[token] = { min: integer(16), max: integer(16) };
  const execution = integer(16),
    impact = integer(16, true),
    impactDiff = integer(16);
  const pnl = integer(16, true),
    uncappedPnl = integer(16, true);
  const receiver = integer(16),
    pool = integer(16),
    liquidation = integer(16),
    liquidationReceiver = integer(16);
  const borrow = integer(16),
    borrowReceiver = integer(16),
    funding = integer(16),
    claimLong = integer(16),
    claimShort = integer(16);
  if (liquidationReceiver > liquidation || borrowReceiver > borrow)
    throw new Error('費用の小計が総額を超えています。');
  const collateral = (flags & 2) !== 0 ? 'long' : 'short';
  const cost = (amount, token = collateral) => ({
    atoms: String(amount),
    token,
    valueUsd: prices[token].min > 0n ? fixedUsd(amount * prices[token].min) : null,
  });
  const action =
    after.tokens === before.tokens
      ? '担保等の変更'
      : increase
        ? before.tokens === 0n
          ? '新規'
          : '増玉'
        : after.tokens === 0n
          ? '最終決済'
          : '部分決済';
  return {
    signature,
    slot,
    time: Number(ts) * 1000,
    store,
    market,
    user,
    position,
    order,
    tradeId: String(trade),
    previousId: String(before.id),
    side: flags & 1 ? 'long' : 'short',
    action,
    beforeAtoms: String(before.tokens),
    afterAtoms: String(after.tokens),
    deltaAtoms: String(increase ? after.tokens - before.tokens : before.tokens - after.tokens),
    beforeUsd: fixedUsd(before.usd),
    afterUsd: fixedUsd(after.usd),
    executionPerAtom: fixedUsd(execution),
    impact: fixedUsd(impact),
    impactDiff: fixedUsd(impactDiff),
    pnl: fixedUsd(pnl),
    uncappedPnl: fixedUsd(uncappedPnl),
    fees: {
      order: cost(receiver + pool),
      liquidation: cost(liquidation),
      borrowing: cost(borrow),
      funding: cost(funding),
      claimLong: cost(claimLong, 'long'),
      claimShort: cost(claimShort, 'short'),
    },
  };
}

/** Extract actual Store CPI events from Solana getTransaction (encoding=json). */
export function decodeGmtradeTransaction(input) {
  const tx = input?.jsonrpc === '2.0' ? input.result : input;
  if (!tx?.meta || !Object.hasOwn(tx.meta, 'err'))
    throw new Error('トランザクションの成否を確認できません。');
  if (tx.meta.err !== null) return { failed: true, events: [] };
  if (tx.version !== undefined && tx.version !== 'legacy' && tx.version !== 0)
    throw new Error('対応するトランザクション版はlegacyとv0です。');
  const message = tx.transaction?.message;
  const sig = tx.transaction?.signatures?.[0];
  if (base58Bytes(sig, 88).length !== 64 || !Number.isSafeInteger(tx.slot) || tx.slot < 0)
    throw new Error('署名またはスロットが不正です。');
  if (!Array.isArray(message?.accountKeys) || !Array.isArray(tx.meta.innerInstructions))
    throw new Error('encoding=jsonのアカウント・内部命令が必要です。');
  const loaded = tx.meta.loadedAddresses;
  if (
    message.addressTableLookups?.length &&
    (!Array.isArray(loaded?.writable) || !Array.isArray(loaded?.readonly))
  ) {
    throw new Error('v0の参照先アドレスが不足しています。');
  }
  const keys = [...message.accountKeys, ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])];
  if (keys.some((k) => typeof k !== 'string'))
    throw new Error('getTransactionのencoding=jsonを使用してください。');
  const events = [];
  for (const group of tx.meta.innerInstructions) {
    for (const ix of group.instructions) {
      if (
        keys[ix.programIdIndex] !== PROGRAM ||
        ix.accounts?.length !== 1 ||
        keys[ix.accounts[0]] !== AUTHORITY
      )
        continue;
      const event = decodeTrade(base58Bytes(ix.data, 32000), sig, tx.slot);
      if (event) events.push(event);
    }
  }
  return { failed: false, events };
}

function orderAndCheck(events) {
  const identity = new Set(),
    last = new Map();
  const sorted = [...events].sort(
    (a, b) =>
      a.slot - b.slot ||
      (BigInt(a.tradeId) < BigInt(b.tradeId) ? -1 : BigInt(a.tradeId) > BigInt(b.tradeId) ? 1 : 0)
  );
  return sorted
    .filter((e) => {
      const key = [e.store, e.position, e.tradeId, e.signature].join('.');
      if (identity.has(key)) return false;
      identity.add(key);
      return true;
    })
    .map((e) => {
      const prior = last.get(e.position);
      const continuous = prior
        ? prior.store === e.store &&
          prior.market === e.market &&
          prior.user === e.user &&
          prior.side === e.side &&
          prior.afterAtoms === e.beforeAtoms &&
          prior.afterUsd === e.beforeUsd &&
          (prior.tradeId === e.previousId || (prior.afterAtoms === '0' && e.previousId === '0'))
        : e.beforeAtoms === '0' && e.beforeUsd === '0';
      last.set(e.position, e);
      return { ...e, continuous };
    });
}

export function importGmtrade(input) {
  const rows = Array.isArray(input) ? input : [input];
  if (!rows.length || rows.length > 2000)
    throw new Error('一度に1〜2,000件のトランザクションを読み込めます。');
  let failed = 0;
  const events = [];
  rows.forEach((r, i) => {
    try {
      const decoded = decodeGmtradeTransaction(r);
      if (decoded.failed) failed++;
      else events.push(...decoded.events);
    } catch (e) {
      throw new Error('取引 ' + (i + 1) + '　' + e.message);
    }
  });
  return { events: orderAndCheck(events), failed, examined: rows.length };
}

export async function gmtradePage(position, { before, fetcher = fetch, signal } = {}) {
  if (!validKey(position)) throw new Error('32バイトの建玉アドレスを入力してください。');
  async function rpc(method, params) {
    const response = await fetcher(RPC, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
    });
    if (!response.ok)
      throw new Error('Solana RPC HTTP ' + response.status + '。時間を空けて再試行してください。');
    const data = await response.json();
    if (data?.error || !Object.hasOwn(data ?? {}, 'result'))
      throw new Error('Solana RPC で履歴を取得できません。');
    return data.result;
  }
  const list = await rpc('getSignaturesForAddress', [
    position,
    { limit: PAGE, commitment: 'finalized', ...(before ? { before } : {}) },
  ]);
  if (!Array.isArray(list) || list.length > PAGE) throw new Error('署名一覧の形式が不正です。');
  const events = [];
  let examined = 0,
    failed = 0,
    unavailable = 0,
    stopReason = null,
    cursor = before;
  for (const entry of list) {
    if (
      !entry ||
      !Object.hasOwn(entry, 'err') ||
      base58Bytes(entry.signature, 88).length !== 64 ||
      entry.signature === cursor
    )
      throw new Error('署名の形式またはページ送りが不正です。');
    if (entry.err !== null) failed++;
    else {
      let tx;
      try {
        tx = await rpc('getTransaction', [
          entry.signature,
          { encoding: 'json', commitment: 'finalized', maxSupportedTransactionVersion: 0 },
        ]);
      } catch (e) {
        if (!examined) throw e;
        stopReason = e.message;
        break;
      }
      if (!tx) unavailable++;
      else {
        if (tx.transaction?.signatures?.[0] !== entry.signature)
          throw new Error('照会した署名と応答が一致しません。');
        const decoded = decodeGmtradeTransaction(tx);
        if (decoded.failed) failed++;
        else events.push(...decoded.events.filter((e) => e.position === position));
      }
    }
    cursor = entry.signature;
    examined++;
  }
  return {
    events: orderAndCheck(events),
    examined,
    failed,
    unavailable,
    stopReason,
    next: stopReason || list.length === PAGE ? cursor : null,
  };
}

function element(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

function eventDetails(e) {
  const details = element('details'),
    time = new Date(e.time).toISOString().slice(0, 19).replace('T', ' ');
  details.append(
    element(
      'summary',
      time +
        ' UTC · ' +
        (e.side === 'long' ? 'ロング' : 'ショート') +
        ' ' +
        e.action +
        ' · 約定PnL ' +
        e.pnl +
        ' USD'
    )
  );
  const fields = [
    [
      '履歴の接続',
      e.continuous ? '読込範囲内で開始または前回の残高と一致' : '開始前の状態または中間イベントが未確認',
    ],
    ['建玉 / 口座', e.position + ' / ' + e.user],
    ['市場トークン / 注文', e.market + ' / ' + e.order],
    ['取引ID / スロット', e.tradeId + ' / ' + e.slot],
    [
      '建玉（指数トークン最小単位）',
      e.beforeAtoms + ' → ' + e.afterAtoms + '（約定数量 ' + e.deltaAtoms + '）',
    ],
    ['建玉（USD）', e.beforeUsd + ' → ' + e.afterUsd],
    ['約定価格（USD / 指数トークン最小単位）', e.executionPerAtom],
    ['約定PnL / 上限適用前（USD）', e.pnl + ' / ' + e.uncappedPnl],
    ['価格影響 / 差額（USD）', e.impact + ' / ' + e.impactDiff],
  ];
  for (const [key, label] of Object.entries({
    order: '注文手数料',
    liquidation: '清算手数料',
    borrowing: '借入料',
    funding: '支払資金調達料',
    claimLong: '請求可能額（long token）',
    claimShort: '請求可能額（short token）',
  })) {
    const fee = e.fees[key];
    fields.push([
      label,
      fee.atoms + ' ' + fee.token + ' token 最小単位（参考換算 ' + (fee.valueUsd ?? '—') + ' USD）',
    ]);
  }
  const list = element('dl');
  for (const [label, value] of fields) {
    const item = element('dd', value);
    item.style.overflowWrap = 'anywhere';
    list.append(element('dt', label), item);
  }
  details.append(list);
  const link = element('a', 'Solana Explorerで照合');
  link.href = 'https://explorer.solana.com/tx/' + e.signature;
  link.target = '_blank';
  link.rel = 'noreferrer';
  details.append(link);
  return details;
}

export function renderGmtrade(container) {
  const headline = element('h3', 'GMTrade 約定イベント');
  const help = element(
    'p',
    '建玉アドレスに関連する確定取引を8件ずつSolana RPCに照会します。RPCのJSONファイルも読み込めます。'
  );
  const controls = element('div', undefined, 'review-tools');
  const field = element('label', '建玉アドレス');
  const address = element('input');
  address.type = 'text';
  address.autocomplete = 'off';
  address.spellcheck = false;
  field.append(address);
  const load = element('button', '履歴を照会'),
    more = element('button', 'さらに古い履歴を取得');
  load.type = more.type = 'button';
  more.hidden = true;
  const fileLabel = element('label', '取引JSONを読み込む');
  const file = element('input');
  file.type = 'file';
  file.accept = '.json,application/json';
  fileLabel.append(file);
  controls.append(field, load, more, fileLabel);
  const status = element('p');
  status.setAttribute('role', 'status');
  const pager = element('div', undefined, 'review-tools');
  const newer = element('button', '新しい100件'), older = element('button', '古い100件');
  const range = element('span');
  newer.type = older.type = 'button';
  pager.append(newer, range, older);
  pager.hidden = true;
  const rows = element('div'),
    note = element(
      'p',
      'PnLは取引所イベントの記録値です。費用のUSD換算にはイベント時点の各トークンの最低オラクル価格を使います。別イベントのビルダー料、請求可能額の実受領、ネットワーク手数料を含む確定純損益は未照合です。'
    );
  container.replaceChildren(headline, help, controls, status, pager, rows, note);
  let events = [],
    next = null,
    offset = 0,
    run,
    examined = 0,
    failed = 0,
    unavailable = 0;
  function reset() {
    run?.abort();
    next = null;
    offset = 0;
    events = [];
    examined = failed = unavailable = 0;
    rows.replaceChildren();
    pager.hidden = true;
    more.hidden = true;
    load.disabled = false;
    status.textContent = '';
  }
  function drawPage() {
    const end = events.length - offset;
    const page = events.slice(Math.max(0, end - DISPLAY_PAGE), end).reverse();
    rows.replaceChildren(...page.map(eventDetails));
    range.textContent = (offset + 1) + '〜' + (offset + page.length) + '件目';
    newer.disabled = offset === 0;
    older.disabled = end <= DISPLAY_PAGE;
    pager.hidden = events.length <= DISPLAY_PAGE;
    more.hidden = !next || !older.disabled;
  }
  newer.onclick = () => {
    offset -= DISPLAY_PAGE;
    drawPage();
  };
  older.onclick = () => {
    offset += DISPLAY_PAGE;
    drawPage();
  };
  function show(extra) {
    drawPage();
    status.textContent =
      '照会 ' +
      examined +
      '取引 · 約定 ' +
      events.length +
      '件 · 失敗除外 ' +
      failed +
      ' · 取得不能 ' +
      unavailable +
      (extra ? ' · ' + extra : '');
  }
  async function fetchPage(append) {
    if (!append) reset();
    const controller = new AbortController();
    run = controller;
    const current = () => container.isConnected && run === controller && !controller.signal.aborted;
    try {
      const position = address.value.trim();
      if (!validKey(position)) throw new Error('32バイトの建玉アドレスを入力してください。');
      load.disabled = more.disabled = true;
      status.textContent = 'Solana RPCを照会しています。';
      if (globalThis.chrome?.permissions && !(await chrome.permissions.request({ origins: [RPC + '/*'] }))) {
        throw new Error('Solana RPCの読み取り権限が必要です。');
      }
      if (!current()) return;
      const page = await gmtradePage(position, {
        before: append ? next : null,
        signal: controller.signal,
        fetcher: (url, opts) => {
          if (!current()) throw new Error('画面が変わりました。');
          return fetch(url, opts);
        },
      });
      if (!current()) return;
      next = page.next;
      const previousCount = events.length;
      events = orderAndCheck([...events, ...page.events]);
      if (append && events.length > previousCount) offset = Math.floor(previousCount / DISPLAY_PAGE) * DISPLAY_PAGE;
      examined += page.examined;
      failed += page.failed;
      unavailable += page.unavailable;
      show(page.stopReason ?? (next ? '続きあり' : 'RPCが返した範囲の末尾'));
    } catch (e) {
      if (current()) status.textContent = e.message;
    } finally {
      if (current()) load.disabled = more.disabled = false;
    }
  }
  load.onclick = () => fetchPage(false);
  more.onclick = () => fetchPage(true);
  address.oninput = reset;
  file.onchange = async () => {
    const choice = file.files[0];
    if (!choice) return;
    reset();
    const controller = new AbortController();
    run = controller;
    try {
      if (choice.size > 16 * 1024 * 1024) throw new Error('ファイルの上限は16 MiBです。');
      const text = await choice.text();
      if (run !== controller || controller.signal.aborted || !container.isConnected) return;
      const result = importGmtrade(JSON.parse(text));
      events = result.events;
      examined = result.examined;
      failed = result.failed;
      show('ローカルファイル');
    } catch (e) {
      if (!controller.signal.aborted) status.textContent = e.message;
    } finally {
      file.value = '';
    }
  };
}
