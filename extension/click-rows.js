// Read displayed position and history rows using their local headers.
// Never inspect hidden account state, read inputs or change a venue control.
(() => {
  const venues = new Set(['bulk', 'pacifica', 'phoenix', 'jupiter', 'gmtrade']);
  const tables = 'table,[role=table],[role=grid],[role=treegrid]';
  const controls = 'a,button,input,select,textarea,label,summary,[role=button],[role=link],[role=switch],[role=checkbox],[role=menuitem],[role=combobox],[contenteditable],[data-action],[onclick]';
  const visible = el => el?.isConnected && !el.closest('[hidden],[inert],[aria-hidden=true]') &&
    el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && el.getClientRects().length > 0;
  const clean = text => (text || '').replace(/\s+/g, ' ').trim();
  const text = el => clean(el?.innerText);
  const children = el => Array.from(el.children).filter(visible);
  const tabName = value => clean(value).replace(/\s*(?:[(（]\s*[\d,]+\s*[)）]|[\d,]+)$/, '').trim();
  function kind(value) {
    const name = tabName(value);
    if (/^(?:(?:open |active |current )?positions|建玉|保有中の建玉|保有建玉|(?:保有中の?|保有)?ポジション)$/i.test(name)) return 'position';
    if (/^(?:(?:trade|order|position|fill|execution) history|closed positions|past orders|約定履歴|取引履歴|注文履歴|決済履歴|建玉履歴|ポジション履歴|決済済み建玉)$/i.test(name))
      return 'history';
    return null;
  }

  function tab(target, venue) {
    const item = target.closest('[role=tab],button,.Exchange-list-tabs > div');
    if (!item || !visible(item) || item.matches(':disabled,[aria-disabled=true]') || item.closest('tr,[role=row],form')) return null;
    const label = text(item) || item.getAttribute('aria-label');
    const type = kind(label);
    const generic = /^(?:History|履歴|Trades|約定|Fills)$/i.test(tabName(label));
    if (!type && !generic) return null;
    const tabs = item.closest('[role=tablist],.Exchange-list-tabs');
    // BULK uses plain buttons with nested divs. Jupiter also has an unrelated
    // Positions navigation link. A generic History tab needs trading siblings.
    if (item.matches('[role=tab]') && type) return type;
    if (!tabs && venue !== 'bulk') return null;
    const parent = item.parentElement;
    const bar = tabs || (parent?.querySelectorAll(':scope > button').length > 1 ? parent : parent?.parentElement);
    if (!bar || bar.matches('main,body,html')) return null;
    const siblings = bar.querySelectorAll('[role=tab],button,.Exchange-list-tabs > div');
    if (siblings.length > 24 || !Array.from(siblings).some(other =>
      other !== item && visible(other) && (kind(text(other)) || /^(?:Open Orders|未約定注文|Orders|注文)$/i.test(tabName(text(other)))))) return null;
    return type || 'history';
  }

  function column(value) {
    const label = clean(value).replace(/[↑↓▲▼]/g, '').trim().replace(/[\s.]/g, '').toLowerCase()
      .replace(/[（]/g, '(').replace(/[）]/g, ')').replace(/[-_]/g, '')
      .replace(/\((?:usd\/[a-z0-9]+|[a-z0-9]{1,32}|roi%|roe%|%)\)$/i, '');
    for (const [key, regex] of columns) if (regex.test(label)) return key;
    return null;
  }
  const columns = [
    ['symbol', /^(?:symbol|market|asset|pair|contract|coin|token|instrument|position|銘柄|通貨ペア|シンボル|市場|マーケット|ポジション|建玉)$/],
    ['positionAddress', /^(?:position(?:address|pda)|建玉アドレス|建玉pda)$/],
    ['side', /^(?:(?:position|trade|order)?side|direction|(?:建玉)?方向|売買(?:方向)?|ロング\/ショート|売買区分)$/],
    ['action', /^(?:action|操作|取引区分)$/],
    ['size', /^(?:(?:position|trade|order)?size|qty|quantity|amount|(?:取引|建玉|保有|注文)?数量|サイズ|ポジションサイズ)$/],
    ['filled', /^(?:filled(?:size|qty|amount|quantity)?|executed(?:size|qty|amount|quantity)|約定数量|約定済み数量)$/],
    ['notional', /^(?:notional(?:value)?|(?:position|trade|order)?value|価値|想定元本|建玉金額|取引金額|約定代金)$/],
    ['entryMark', /^(?:entry\/markprice|建値\/マーク価格)$/],
    ['entryBreak', /^entry\/breakevenprice$/],
    ['entry', /^(?:(?:avg|average)?(?:entry|open)(?:price)?|(?:平均)?(?:建値|建玉価格|エントリー価格|新規価格))$/],
    ['mark', /^(?:mark(?:price)?|マーク価格|マークプライス)$/],
    ['exit', /^(?:(?:avg|average)?(?:exit|close)(?:price)?|(?:平均)?(?:決済価格|決済値|出口価格))$/],
    ['liquidation', /^(?:(?:est)?liq(?:uidation)?(?:price)?|(?:推定|強制)?清算価格|ロスカット価格)$/],
    ['price', /^(?:(?:avg|average)?(?:fill(?:ed)?|trade|execution|executed|order)?price|価格|(?:平均)?約定価格|注文価格)$/],
    ['realized', /^(?:rpnl|reali[sz]ed(?:p(?:n|&)l|profit)|closedp(?:n|&)l|(?:確定|実現|決済)損益|実現利益)$/],
    ['unrealized', /^(?:upnl|unrealizedp(?:n|&)l|含み損益|未実現損益|評価損益)$/],
    ['pnl', /^(?:p(?:n|&)l|netp(?:n|&)l|純損益|損益)$/],
    ['fee', /^(?:(?:trading|trade|execution)?fees?|(?:取引|約定)?手数料)$/],
    ['id', /^(?:(?:order|trade|fill|execution|transaction)id|txhash|(?:取引|注文|約定)id)$/],
    ['status', /^(?:status|orderstatus|状態|ステータス|注文状況)$/],
    ['time', /^(?:(?:order|trade|fill|execution|close|closed)?time|datetime|date\/time|timestamp|date|時間|日付|(?:取引|注文|約定|決済)?(?:日時|時刻))$/],
  ];

  function semanticHeaders(table) {
    const first = table.rows?.[0];
    const heads = table.tHead ? children(table.tHead) : first?.querySelector(':scope > th') ? [first] :
      Array.from(table.querySelectorAll('[role=columnheader]')).map(h => h.closest('[role=row]'));
    const unique = [...new Set(heads.filter(h => visible(h) && h.closest(tables) === table))];
    return unique.length === 1 ? children(unique[0]) : null;
  }

  function semantic(row, table, headers = semanticHeaders(table)) {
    if (!headers?.length || headers[0].parentElement === row) return null;
    const cells = children(row);
    if (cells.some(c => !c.matches('td,[role=cell],[role=gridcell],[role=rowheader]'))) return null;
    return { root: table, cells, headers };
  }

  // Div grids can split their headers and virtualized body into separate
  // wrappers. Only consider a preceding, locally aligned row of column names.
  const bulkColumns = 'time,symbol,side,price,size,notional,fee,status,realized';
  function grid(target, venue, position = false) {
    for (let row = target, n = 0; row && n < (position ? 1 : 5); n++, row = row.parentElement) {
      if (!row.matches('div,[role=row]') || row.childElementCount < 3 || row.childElementCount > 32) continue;
      const cells = children(row);
      if (cells.some(c => c.matches('[role=columnheader]'))) return null;
      let node = row;
      for (let i = 0; i < (venue === 'bulk' ? 5 : 4) && node?.parentElement; i++, node = node.parentElement) {
        const root = node.parentElement;
        if (root.matches('main,body,html,form')) break;
        let header = root.firstElementChild;
        if (!header || header === node) continue;
        for (let depth = 0; depth < 3 && header.childElementCount === 1; depth++) header = header.firstElementChild;
        if (!visible(header) || header.childElementCount !== row.childElementCount) continue;
        const headers = children(header);
        const keys = headers.map(h => column(text(h))).filter(Boolean);
        if (i === 4 && !position && (headers.length !== 9 || keys.join() !== bulkColumns)) continue;
        if (keys.length >= 3 && keys.includes('symbol') && headers.length === cells.length)
          return { root, cells, headers };
      }
    }
    return null;
  }

  // Some venues label the selected tab but leave its neighbouring grid
  // unlabelled. A generic "Trades" tab must belong to the trading controls.
  function activeTab(bar, panel, venue) {
    if (!bar || !visible(bar)) return null;
    // BULK also uses a local strip of plain buttons in individual wrappers.
    const controls = venue === 'bulk' && !bar.matches('[role=tablist]') ?
      ':scope > button,:scope > div > button' : '[role=tab],button,.Exchange-list-tabs > div';
    const tabs = Array.from(bar.querySelectorAll(controls)).filter(visible);
    if (tabs.length > 24 || !tabs.some(t => kind(text(t)) === 'position' ||
        /^(?:open orders|未約定注文)$/i.test(tabName(text(t))))) return null;
    const selected = tabs.filter(t => !t.matches('[aria-selected=false],[aria-pressed=false]') &&
      (t.matches('[aria-selected=true],[aria-pressed=true],[data-state=active],.active,.selected') ||
        (venue === 'gmtrade' && t.matches('.Exchange-list-tabs > .Exchange-list-tab-selected'))));
    if (selected.length !== 1) return null;
    const target = selected[0].getAttribute('aria-controls');
    return !target || target === panel.id ? tabName(text(selected[0])) : null;
  }

  function context(root, venue, positions = false) {
    const automatic = !!venue;
    let history = false, fills = false, position = false;
    for (let el = root, i = 0; el && i < 5 && !el.matches('body,html,main'); el = el.parentElement, i++) {
      const id = el.getAttribute('aria-labelledby');
      const label = id ? document.getElementById(id) : null;
      if (automatic && label && label.matches('[role=tab][aria-selected=false]')) return 'ignore';
      const heading = el.previousElementSibling;
      const names = [el.getAttribute('aria-label'), (!automatic || visible(el.caption)) && text(el.caption),
        (!automatic || visible(label)) && text(label),
        heading?.matches('h1,h2,h3,h4,h5,h6,[role=heading]') && visible(heading) ? text(heading) : ''];
      if (automatic) {
        const bars = '[role=tablist],.Exchange-list-tabs';
        const sibling = heading?.matches(bars) || (venue === 'bulk' && heading?.matches('div,nav') && heading.childElementCount <= 24);
        const active = activeTab(label?.closest(bars) || (sibling && heading), el, venue);
        if (active) {
          names.push(active);
          if (/^(?:history|履歴|trades|約定)$/i.test(active)) history = true;
        }
      }
      const results = new Set();
      for (const name of names.filter(Boolean)) {
        if (/\bspot\b|現物/i.test(name) ||
            /^(?:open orders|order book|funding history|account history|recent trades|market trades|未約定注文|注文板|市場取引)$/i.test(tabName(name))) return 'ignore';
        if (positions) {
          if (kind(name) === 'history' || /\b(?:history|orders?|fills?|trades?|executions?|closed)\b|履歴|注文|約定|決済済/i.test(name)) return 'ignore';
          position ||= kind(name) === 'position';
          continue;
        }
        if (automatic) {
          if (/^(?:order history|past orders|orders|all trades|public trades|market history|注文履歴|注文|全取引|市場の約定)$/i.test(tabName(name)) ||
              kind(name) === 'position') return 'ignore';
          if (/^(?:my trades|my fills|fills|executions|(?:fill|execution) history|自分の取引|自分の約定|約定履歴)$/i.test(tabName(name))) fills = true;
        }
        const type = kind(name) || (!automatic && /^(?:history|履歴)$/i.test(tabName(name)) && el.matches('[role=tabpanel]') ? 'history' : null);
        if (type) results.add(type);
      }
      if (automatic) history ||= results.has('history');
      else if (results.size) return results.size === 1 ? [...results][0] : 'ignore';
    }
    return position ? 'position' : fills ? 'fills' : history ? 'history' : null;
  }

  function direction(value) {
    const long = /\blong\b|ロング|買建/i.test(value);
    const short = /\bshort\b|ショート|売建/i.test(value);
    return long === short ? null : long ? 'long' : 'short';
  }

  function ticker(value) {
    if (globalThis.PerpAtlasHistoryMarket) return globalThis.PerpAtlasHistoryMarket.normalize(value);
    // The standalone click reader can run without the history panel.
    return typeof value === 'string' && value.length <= 32 && /[a-z]/i.test(value) &&
      /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/i.test(value) ? value.toUpperCase() : null;
  }

  function marketOf(value, venue) {
    // Only standalone annotations describe the position. LONG.X and
    // SHORT-COIN are tickers, and a buy or sell alone gives no position side.
    const pair = venue === 'gmtrade'
      ? value.replace(/\[\s*[a-z0-9._]+\s*-\s*[a-z0-9._]+\s*\]/gi, '')
      : value.replace(/\[(?:USDC|USD)-(?:USDC|USD)\]/gi, '');
    const parts = clean(pair.replace(/[↑↓]/g, '').replace(/ロング|ショート/g, ' $& ')).split(' ');
    const label = part => /^(?:long|short|ロング|ショート|cross|isolated)$/i.test(part) ||
      (parts.length > 1 && /^\d+(?:\.\d+)?x$/i.test(part));
    const sides = parts.filter(label).map(direction).filter(Boolean);
    const market = parts.filter(part => !label(part)).join(' ').replace(/\s*([/_-])\s*/g, '$1');
    // Pacifica also lists USDC spot pairs alongside its perp fills.
    if (venue === 'pacifica' && /[-/_. ]USDC(?:$|[-/_. ])/i.test(market)) return null;
    const base = market.replace(/[-/_. ]PERPS?$/i, '').replace(/[-/_. ](?:USD|USDC)$/i, '');
    if (/(?:^|[-/_. ])(?:spot|usdt|usdc|usd)(?:$|[-/_. ])/i.test(base) ||
        /^(?:buy|sell|market|limit|none|nan)$/i.test(base)) return null;
    const symbol = ticker(base);
    return symbol ? { symbol, sides } : null;
  }

  // Require the entire value to parse, including any denominating unit.
  // Compact K/M amounts, percentages alone and multi-price cells stay unknown.
  function amount(value, heading) {
    const raw = clean(value).replace(/−/g, '-').replace(/\s*\([+-]?[\d.,]+\s*%\)$/, '');
    const match = /^([+-]?)\s*(\$?)\s*([+-]?)((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*([A-Za-z0-9._-]{1,32})?$/.exec(raw);
    if (!match || (match[1] && match[3])) return null;
    const headerUnit = /[（(]\s*([A-Za-z0-9._-]{1,32})\s*[)）]$/.exec(heading)?.[1].toUpperCase();
    const unit = match[5]?.toUpperCase() || headerUnit || (match[2] ? 'USD' : null);
    if ((headerUnit && unit !== headerUnit) || (match[2] && !['USD', 'USDC'].includes(unit))) return null;
    const number = Number((match[1] || match[3]) + match[4].replaceAll(',', ''));
    return Number.isFinite(number) ? { number, unit, exact: (match[1] || match[3]) + match[4].replaceAll(',', '') } : null;
  }

  function timestamp(cell, heading) {
    const dates = cell.querySelectorAll('time[datetime]');
    if (dates.length > 1 || (dates.length && !visible(dates[0]))) return null;
    const raw = dates[0]?.dateTime || text(cell);
    if (/^\d{13}$/.test(raw)) return Number(raw);
    const zoned = /(?:\(UTC\)|（UTC）|\sUTC)$/i.test(heading) && !/Z$| UTC$|[+-]\d\d:\d\d$/i.test(raw) ? raw + 'Z' : raw;
    const iso = zoned.replace(/ UTC$/i, 'Z').replace(' ', 'T').replaceAll('/', '-');
    if (!/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/i.test(iso)) return null;
    const day = iso.slice(0, 10), millis = Date.parse(iso);
    return Number.isFinite(millis) && new Date(day).toISOString().startsWith(day) ? millis : null;
  }

  // BULK displays two spans without a zone. A wall time may occur twice on
  // a DST transition. Keep every valid local interpretation alongside UTC.
  function bulkTimes(cell) {
    if (cell.querySelector('time[datetime]')) return [];
    const parts = children(cell);
    const wall = (parts.length === 2 ? parts.map(text).join(' ') : text(cell)).replace(' ', 'T');
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(wall)) return [];
    const utc = Date.parse(wall + 'Z');
    if (!Number.isFinite(utc) || !new Date(utc).toISOString().startsWith(wall)) return [];
    const times = new Set([utc]);
    for (const delta of [-86400000, 86400000]) {
      const offset = new Date(utc + delta).getTimezoneOffset();
      const time = utc + offset * 60000;
      if (new Date(time).getTimezoneOffset() === offset) times.add(time);
    }
    return [...times];
  }

  function parse({ root, cells, headers }, venue, previewColumns, fills = false) {
    if (cells.length !== headers.length || cells.length < 3 || cells.length > 32) return null;
    const fields = new Map();
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i], header = headers[i];
      if ([cell, header].some(el => el.colSpan > 1 || el.rowSpan > 1 || el.hasAttribute('aria-colspan') ||
          el.hasAttribute('aria-rowspan')) || cell.getAttribute('aria-colindex') !== header.getAttribute('aria-colindex')) return null;
      const heading = previewColumns ? previewColumns[i].heading : text(header);
      const key = previewColumns ? previewColumns[i].key : column(heading);
      if (!key || (key === 'id' && /transaction|tx\s*hash/i.test(heading) && !['jupiter', 'gmtrade'].includes(venue))) continue;
      if (fields.has(key)) return null;
      fields.set(key, { cell, heading });
    }
    const get = key => text(fields.get(key)?.cell);
    const has = key => fields.has(key);
    const hint = previewColumns ? 'history' : context(root);
    if (hint === 'ignore') return null;
    const open = (has('entry') || has('entryMark') || has('entryBreak')) &&
      (has('mark') || has('entryMark') || has('liquidation') || has('unrealized'));
    const history = has('time') && (has('id') || has('realized') || has('side') && (has('fee') || has('price') && has('pnl'))) ||
      has('action') && has('realized') && has('fee') || has('entry') && has('exit') && has('realized');
    if ((open && history) || (hint === 'position' && history) || (hint === 'history' && open)) return null;
    const bulkFill = venue === 'bulk' && headers.length === 9 && [...fields.keys()].join() === bulkColumns;
    if (previewColumns && has('status') && !(bulkFill && get('status') === '—') &&
        !/^(?:filled|executed|closed|completed|success(?:ful)?|liquidated|約定済み?|成立|決済済み?|完了|清算済み?)$/i.test(get('status'))) return null;
    const type = hint || (open ? 'position' : history ? 'history' : null);
    if (!type || !has('symbol') || fields.size < 3) return null;
    const market = marketOf(get('symbol'), venue);
    if (!market) return null;
    const { symbol } = market;
    const sides = new Set([...market.sides, direction(get('side')), direction(get('action'))].filter(Boolean));
    if (sides.size > 1) return null;
    const read = key => fields.has(key) ? amount(get(key), fields.get(key).heading) : null;
    const dollars = value => value && (value.unit === 'USD' || value.unit === 'USDC') ? value.number : null;
    const price = value => value && (!value.unit || dollars(value) != null) && value.number > 0 ? value.number : null;
    const size = read(has('filled') ? 'filled' : 'size');
    const combined = fields.get('entryMark') || fields.get('entryBreak');
    const pair = combined?.cell.innerText.trim().split(/\s*\/\s*|\n+/);
    const parts = pair?.length === 2 ? pair.map(s => price(amount(s, ''))) : [];
    const pnlKey = type === 'position' ? (has('unrealized') ? 'unrealized' : 'pnl') :
      (has('realized') ? 'realized' : 'pnl');
    const pnl = dollars(read(pnlKey));
    const id = /^(?:[a-z0-9_-]{1,96}|\d{1,36}:\d{1,36}|\d{1,20}\/\d{1,10}\/\d{1,10}|[1-9A-HJ-NP-Za-km-z]{64,90}\/\d{1,10}\.\d{1,10})$/i.test(get('id')) ? get('id') : null;
    const unfilled = has('filled') && size?.number === 0 ||
      /cancel|expired|rejected|failed|unfilled|pending|取消|キャンセル|拒否|失効|未約定/i.test(get('status'));
    if (previewColumns && unfilled) return null;
    const row = {
      kind: type, symbol, side: [...sides][0] ?? null,
      quantity: size?.unit === symbol && size.number !== 0 ? Math.abs(size.number) : null,
      notional: dollars(read('notional')) ?? dollars(size),
      entry: price(read('entry')) ?? parts[0] ?? null, exit: price(read('exit')),
      ...(!previewColumns && { mark: price(read('mark')) ?? (has('entryMark') ? parts[1] ?? null : null),
        liquidation: price(read('liquidation')), id }),
      price: price(read('price')),
      pnl, pnlKind: pnl != null && pnlKey !== 'pnl' ? pnlKey : 'unknown', fee: dollars(read('fee')),
      time: has('time') ? timestamp(fields.get('time').cell, fields.get('time').heading) : null,
      ...(get('id') && { idKind: /order|注文/i.test(fields.get('id').heading) ? 'order' : 'fill' }),
      ...(unfilled && { unfilled: true }),
    };
    if (type === 'history') {
      const action = get('action') || get('side');
      if (/\b(?:reduce|decrease)\b|部分決済|縮小/i.test(action)) row.action = 'reduce';
      else if (/\b(?:open|opened)\b|新規|オープン/i.test(action)) row.action = 'open';
      else if (/\b(?:increase|add)\b|増玉/i.test(action)) row.action = 'add';
      else if (/\b(?:close|closed)\b|決済|クローズ/i.test(action)) row.action = 'close';
      if (bulkFill && !unfilled && !row.time && row.price && row.quantity && row.side && row.action) {
        const times = bulkTimes(fields.get('time').cell);
        const digits = value => value.exact.split('.')[1]?.length || 0;
        if (times.length > 1)
          row.bulkClock = { times, priceDigits:digits(read('price')), quantityDigits:digits(size) };
        else if (times.length && new Date(times[0]).getTimezoneOffset() === 0) row.time = times[0];
      }
    }
    if (previewColumns) {
      const closed = row.entry != null && row.exit != null;
      // A buy can close a short or open a long. Only show the execution
      // when there is fill evidence, without inventing a position side.
      const execution = (row.quantity > 0 || row.notional > 0) &&
        (fills || has('filled') || (has('realized') && has('fee')) || /fill|execution|executed|約定/i.test(fields.get('price')?.heading) ||
          /^(?:filled|executed|約定済み?)$/i.test(get('status')));
      const fill = row.price != null && (row.side || row.pnl != null || row.fee != null || execution);
      return closed || fill ? row : null;
    }
    if (type === 'history' && ['gmtrade', 'jupiter'].includes(venue)) {
      const amounts = {};
      for (const field of [has('filled') ? 'filled' : 'size', 'notional', 'price', 'fee', pnlKey]) {
        if (!has(field) || !get(field)) continue;
        const value = read(field);
        amounts[field] = value ? [value.exact, value.unit] : null;
      }
      row.nativeAmounts = amounts;
      if (venue === 'gmtrade' && has('positionAddress')) row.positionAddress = get('positionAddress');
      if ((has('time') && get('time') && row.time == null) || row.unfilled) row.nativeAmounts = null;
    }
    return [row.entry, row.exit, row.mark, row.price, row.liquidation, row.pnl, row.quantity, row.notional].some(Number.isFinite) ? row : null;
  }

  function read(target, venue) {
    if (!venues.has(venue) || !(target instanceof Element) || !visible(target) ||
        target.closest('aside[aria-label="Perp Atlas"],[contenteditable=true],dialog,form')) return null;
    const clicked = tab(target, venue);
    if (clicked) return { kind: clicked, tab: true };
    if (target.closest(controls + ',[role=tab],[role=tablist],thead,tfoot')) return null;
    const row = target.closest('tr,[role=row]');
    const table = row?.closest(tables);
    const structure = table ? semantic(row, table) : grid(target, venue);
    return structure ? parse(structure, venue) : null;
  }

  // The close calculator needs exact decimals. The click reader deliberately
  // tolerates incomplete rows and rounds to JS numbers, so do not reuse its
  // estimate or inspect any account, order ID or P&L cells here.
  function positionColumns(root, headers, venue) {
    if (!headers || headers.length < 3 || headers.length > 32) return null;
    const labels = headers.map(el => text(el).replace(/[↑↓▲▼]/g,'').trim());
    const keys = labels.map(label => {
      if (/^(?:保有|ポジション)方向$/.test(label)) return 'side';
      if (/^ポジション数量$/.test(label)) return 'size';
      if (/^ポジション価値$/.test(label)) return 'notional';
      return column(label.replace(/[（(]\s*USDC?\s*\/\s*[A-Z0-9._-]+\s*[)）]$/i, ''));
    });
    if (!keys.includes('symbol') || keys.some(key => ['exit','filled','time','id'].includes(key)) ||
        labels.some(label => /^(?:(?:order|trade)\s*(?:side|size|price)|注文|取引数量|約定|決済日時)/i.test(label))) return null;
    const entry = keys.filter(key => ['entry','entryMark','entryBreak'].includes(key));
    if (entry.length !== 1 || ['symbol','side','size','mark','status'].some(key => keys.indexOf(key) !== keys.lastIndexOf(key))) return null;
    const scope = context(root, venue, true);
    if (scope === 'ignore' || (scope !== 'position' &&
        !keys.some(key => ['mark','entryMark','liquidation','unrealized'].includes(key)))) return null;
    return { labels, keys, entry:entry[0] };
  }

  // Keep all displayed digits, but reject values outside the close calculator's
  // range. A dollar sign alone is also used for USDC quotes on these venues.
  const positionDecimal = v => /^(?:\d{1,9}(?:\.\d{1,18})?|1000000000(?:\.0{1,18})?)$/.test(v);
  function positionPrice(raw, heading, venue, symbol) {
    const price = amount(raw, heading);
    if (!(price?.number > 0) || /%/.test(raw) || (price.unit && !['USD','USDC'].includes(price.unit))) return null;
    const exact = price.exact.replace(/^\+/, '');
    if (!positionDecimal(exact)) return null;
    const units = /[（(](USD|USDC)(?:\/([A-Z0-9._-]+))?[)）]$/.exec(heading.toUpperCase().replace(/\s/g, ''));
    const suffix = /(USD|USDC)$/.exec(raw.toUpperCase())?.[1];
    if ((units?.[2] && units[2] !== symbol) || (units && suffix && units[1] !== suffix)) return null;
    const quote = suffix || units?.[1] || (['pacifica','phoenix'].includes(venue) ? 'USDC' : 'USD');
    return { exact, quote };
  }

  function displayedPositionCell(cell) {
    if (!cell) return '';
    // innerText can still include opacity-zero and aria-hidden variants.
    // Do not concatenate a hidden value with the displayed one.
    if (cell.childElementCount) {
      const nodes = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      while (nodes.nextNode()) {
        const parent = nodes.currentNode.parentElement;
        if (parent instanceof HTMLElement && !visible(parent) && nodes.currentNode.data.trim()) return '';
      }
    }
    return cell.innerText.trim();
  }

  function positionValues(cells, { keys, labels, entry }, market, venue) {
    const value = key => displayedPositionCell(cells[keys.indexOf(key)]);
    if (keys.includes('status') && !/^(?:open|active|保有中|オープン)$/i.test(value('status'))) return null;
    const sizeText = value('size'), size = amount(sizeText, labels[keys.indexOf('size')]);
    if (!size || size.unit !== market.symbol || !size.number || /%/.test(sizeText)) return null;
    const quantity = size.exact.replace(/^[+-]/, '');
    if (!positionDecimal(quantity)) return null;
    const sides = new Set(market.sides);
    // Some direction badges use a labelled icon instead of text.
    for (const key of ['symbol', 'side', 'size']) {
      const cell = cells[keys.indexOf(key)];
      if (!cell) continue;
      for (const badge of [cell, ...cell.querySelectorAll('img[alt],[aria-label]')]) {
        if (!visible(badge) || badge.closest(controls)) continue;
        const label = clean(badge.getAttribute('aria-label') || badge.getAttribute('alt'));
        if (/^(?:long|short|ロング|ショート)$/i.test(label)) sides.add(direction(label));
      }
    }
    const side = value('side');
    if (side) {
      if (!/^(?:long|short|ロング|ショート|買建|売建)$/i.test(side)) return null;
      sides.add(direction(side));
    }
    // A signed base quantity in BULK's position grid is directional.
    // Never infer a side from an unsigned size, a colour or a Buy/Sell.
    const signed = size.exact[0] === '-' ? 'short' : size.exact[0] === '+' ? 'long' : null;
    if (signed && venue === 'bulk' && labels.some(label => /^(?:position\s*value|ポジション価値)$/i.test(label))) sides.add(signed);
    if (sides.size !== 1 || (signed && !sides.has(signed))) return null;
    let raw = value(entry), quotedMark = value('mark');
    if (entry !== 'entry') {
      const parts = raw.split(/\s*\/\s*|\n+/);
      if (parts.length !== 2) return null;
      raw = parts[0];
      if (entry === 'entryMark') quotedMark = parts[1];
    }
    const price = positionPrice(raw, labels[keys.indexOf(entry)], venue, market.symbol);
    if (!price) return null;
    const markKey = entry === 'entryMark' ? entry : 'mark';
    const mark = positionPrice(quotedMark, labels[keys.indexOf(markKey)], venue, market.symbol);
    return { side:[...sides][0], quantity, basis:price.exact, basisQuote:price.quote,
      ...(mark?.quote === price.quote && { mark:mark.exact }) };
  }

  function visiblePosition(venue, symbol) {
    const selected = ticker(symbol);
    if (!venues.has(venue) || !selected || ['USD','USDC'].includes(selected)) return null;
    const editing = 'form,input,select,textarea,[contenteditable],[role=textbox]';
    const excluded = editing + ',dialog,[role=dialog],aside[aria-label="Perp Atlas"],thead,tfoot';
    let found = null, scanned = 0;
    function inspect(row, headers, columns) {
      if (!visible(row) || row.closest(excluded)) return true;
      if (++scanned > 200) return false;
      const cells = children(row);
      const symbolText = displayedPositionCell(cells[columns.keys.indexOf('symbol')]);
      const market = marketOf(symbolText.replace(/クロス|分離(?:マージン)?/g, ' ').replace(/(\d)×/g, '$1x'), venue);
      if (market?.symbol !== selected) return true;
      // A second matching row, even an incomplete one, could be a different
      // hedge leg or account. Do not guess which position the user means.
      if (found || cells.length !== headers.length || row.querySelector(editing + ',' + tables) ||
          cells.some((cell, i) => [cell, headers[i]].some(el => el.colSpan > 1 || el.rowSpan > 1 ||
            el.hasAttribute('aria-colspan') || el.hasAttribute('aria-rowspan')) ||
            cell.getAttribute('aria-colindex') !== headers[i].getAttribute('aria-colindex'))) return false;
      found = positionValues(cells, columns, market, venue);
      return !!found;
    }
    for (const table of document.querySelectorAll(tables)) {
      if (table.closest(excluded) || !visible(table)) continue;
      const headers = semanticHeaders(table), columns = positionColumns(table, headers, venue);
      if (!columns) continue;
      for (const row of table.querySelectorAll('tr,[role=row]')) {
        if (row.closest(tables) !== table || row === headers[0].parentElement) continue;
        if (!inspect(row, headers, columns)) return null;
      }
    }
    const rows = 'div.grid,[role=row]' + (venue === 'bulk' ? ',div.group.flex' : '');
    for (const row of document.querySelectorAll(rows)) {
      if (row.closest(excluded + ',' + tables) || !visible(row)) continue;
      const layout = grid(row, venue, true);
      if (!layout || layout.cells[0]?.parentElement !== row) continue;
      const columns = positionColumns(layout.root, layout.headers, venue);
      if (columns && !inspect(row, layout.headers, columns)) return null;
    }
    return found;
  }

  // Hide identifiers from the parser before it reads any record values.
  function previewColumns(headers) {
    if (headers.length > 32) return null;
    const columns = headers.map(header => {
      const heading = text(header), key = column(heading);
      return { heading, key: key === 'id' || key === 'positionAddress' ? null : key };
    });
    if (!columns.some(c => c.key === 'symbol') || columns.some(({ heading, key }) =>
      /order price|注文価格/i.test(heading) || ['mark', 'entryMark', 'liquidation', 'unrealized'].includes(key))) return null;
    return columns;
  }

  // An explicitly labelled history plus trade evidence is required here.
  // Generic price/size rows can be public prints. Keep only one table so
  // responsive duplicates and unrelated account views cannot be pooled.
  function readHistoryTable(venue, symbol) {
    const selected = symbol === null ? null : ticker(symbol);
    if (!venues.has(venue) || (symbol !== null && !selected)) return [];
    const rows = [];
    const editing = 'form,input,select,textarea,[contenteditable],[role=textbox]';
    const excluded = editing + ',dialog,[role=dialog],aside[aria-label="Perp Atlas"]';
    const panels = '[role=tabpanel],section[aria-label],[role=tablist] + *,.Exchange-list-tabs + *';
    for (const table of document.querySelectorAll(tables + ',' + panels)) {
      if (!visible(table) || table.closest(excluded)) continue;
      const scope = context(table, venue);
      if (scope !== 'history' && scope !== 'fills') continue;
      // Some venues render a labelled panel with separate div grids for
      // the headings and each virtual row. Require the same local header.
      const loose = !table.matches(tables);
      if (loose && (table.closest(tables) || table.querySelector(tables))) continue;
      let headers = loose ? null : semanticHeaders(table);
      let columns = headers && previewColumns(headers);
      if (!loose && !columns) continue;
      let scanned = 0;
      for (const row of table.querySelectorAll(loose ? 'div.grid,[role=row]' : 'tr,[role=row]')) {
        if (++scanned > 200) break;
        if ((!loose && row.closest(tables) !== table) || row.closest('thead,tfoot,' + excluded) ||
            !visible(row) || row.querySelector(editing + ',' + tables)) continue;
        const structure = loose ? grid(row, venue) : semantic(row, table, headers);
        if (!structure) continue;
        if (loose) {
          if (!table.contains(structure.root) || structure.cells[0]?.parentElement !== row ||
              context(structure.root, venue) !== scope) continue;
          if (!headers) {
            headers = structure.headers;
            columns = previewColumns(headers);
            if (!columns) break;
          } else if (headers[0] !== structure.headers[0]) continue;
        }
        const trade = parse(structure, venue, columns, scope === 'fills');
        if (trade && (!selected || trade.symbol === selected)) rows.push(trade);
      }
      if (rows.length) break;
    }
    // BULK's unlabelled, virtualized list has neither table nor tab roles.
    // Require its complete fill header before inspecting the adjacent body.
    if (!rows.length && venue === 'bulk') {
      for (const h of document.querySelectorAll('div > div > h3')) {
        if (column(text(h)) !== 'time' || !visible(h) || h.closest(excluded + ',' + tables)) continue;
        const header = h.parentElement.parentElement.parentElement;
        const root = header?.parentElement?.parentElement?.parentElement;
        if (!root || header.childElementCount !== 9 || context(root, venue) === 'ignore') continue;
        const headers = children(header), columns = previewColumns(headers);
        if (columns?.map(c => c.key).join() !== bulkColumns) continue;
        const body = root.children[1]?.querySelector(':scope > div > div > div');
        if (!body || !visible(body) || body.closest(excluded)) continue;
        for (const row of Array.from(body.children).slice(0, 200)) {
          if (!visible(row) || row.matches(excluded) || row.querySelector(editing + ',' + tables)) continue;
          const structure = grid(row, venue);
          if (structure?.headers[0] !== headers[0] || structure.cells[0]?.parentElement !== row) continue;
          const trade = parse(structure, venue, columns, true);
          if (trade && (!selected || trade.symbol === selected)) rows.push(trade);
        }
        if (rows.length) break;
      }
    }
    // Unzoned BULK rows can be ordered by their displayed wall clock
    // relative to one another, but not against a verified UTC timestamp.
    return rows.sort((a, b) => (b.time ?? 0) - (a.time ?? 0) ||
      (b.bulkClock?.times[0] ?? 0) - (a.bulkClock?.times[0] ?? 0));
  }
  function visibleHistory(venue, symbol) {
    return readHistoryTable(venue, symbol).slice(0, globalThis.PerpAtlasTradeTrends.limit);
  }
  function historyPreview(venue, reminderSymbol) {
    const {limit} = globalThis.PerpAtlasTradeTrends;
    const all = readHistoryTable(venue, null);
    return {rows:all.slice(0, limit), reminderRows:all.filter(row => row.symbol === reminderSymbol).slice(0, limit)};
  }
  globalThis.PerpAtlasRows = Object.freeze({ read, visibleHistory, historyPreview, visiblePosition });
})();
