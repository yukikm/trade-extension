// Only read the clicked table and its local column headers. Never read account
// state, form inputs or hidden data attributes, or change a venue control.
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
      .replace(/\((?:usd|usdc|usd\/[a-z0-9]+|[a-z0-9]{1,16}|roi%|roe%|%)\)$/i, '');
    for (const [key, regex] of columns) if (regex.test(label)) return key;
    return null;
  }
  const columns = [
    ['symbol', /^(?:symbol|market|asset|pair|contract|coin|token|instrument|position|銘柄|通貨ペア|シンボル|市場|ポジション|建玉)$/],
    ['positionAddress', /^(?:position(?:address|pda)|建玉アドレス|建玉pda)$/],
    ['side', /^(?:(?:position|trade|order)?side|direction|(?:建玉)?方向|売買(?:方向)?|ロング\/ショート|売買区分)$/],
    ['action', /^(?:action|操作|取引区分)$/],
    ['size', /^(?:(?:position|trade|order)?size|qty|quantity|amount|(?:取引|建玉|保有|注文)?数量|サイズ|ポジションサイズ)$/],
    ['filled', /^(?:filled(?:size|qty|amount|quantity)?|executed(?:size|qty|amount|quantity)|約定数量|約定済み数量)$/],
    ['notional', /^(?:notional(?:value)?|(?:position|trade|order)value|想定元本|建玉金額|取引金額|約定代金)$/],
    ['entryMark', /^(?:entry\/markprice|建値\/マーク価格)$/],
    ['entryBreak', /^entry\/breakevenprice$/],
    ['entry', /^(?:(?:avg|average)?(?:entry|open)(?:price)?|(?:平均)?(?:建値|建玉価格|エントリー価格|新規価格))$/],
    ['mark', /^(?:mark(?:price)?|マーク価格|マークプライス)$/],
    ['exit', /^(?:(?:avg|average)?(?:exit|close)(?:price)?|(?:平均)?(?:決済価格|決済値|出口価格))$/],
    ['liquidation', /^(?:(?:est)?liq(?:uidation)?(?:price)?|(?:推定|強制)?清算価格|ロスカット価格)$/],
    ['price', /^(?:(?:avg|average)?(?:fill(?:ed)?|trade|execution|executed|order)?price|価格|(?:平均)?約定価格|注文価格)$/],
    ['realized', /^(?:rpnl|realizedp(?:n|&)l|closedp(?:n|&)l|(?:確定|実現|決済)損益)$/],
    ['unrealized', /^(?:upnl|unrealizedp(?:n|&)l|含み損益|未実現損益|評価損益)$/],
    ['pnl', /^(?:p(?:n|&)l|netp(?:n|&)l|純損益|損益)$/],
    ['fee', /^(?:(?:trading|trade|execution)?fees?|(?:取引|約定)?手数料)$/],
    ['id', /^(?:(?:order|trade|fill|execution|transaction)id|txhash|(?:取引|注文|約定)id)$/],
    ['status', /^(?:status|orderstatus|状態|ステータス|注文状況)$/],
    ['time', /^(?:(?:order|trade|fill|execution|close|closed)?time|datetime|date\/time|timestamp|date|時間|日付|(?:取引|注文|約定|決済)?(?:日時|時刻))$/],
  ];

  function semantic(row, table) {
    const cells = children(row);
    if (cells.some(c => !c.matches('td,[role=cell],[role=gridcell],[role=rowheader]'))) return null;
    const first = table.rows?.[0];
    const heads = table.tHead ? children(table.tHead) : first?.querySelector(':scope > th') ? [first] :
      Array.from(table.querySelectorAll('[role=columnheader]')).map(h => h.closest('[role=row]'));
    const unique = [...new Set(heads.filter(h => visible(h) && h.closest(tables) === table))];
    if (unique.length !== 1 || unique[0] === row) return null;
    return { root: table, cells, headers: children(unique[0]) };
  }

  // Div grids can split their headers and virtualized body into separate
  // wrappers. Only consider a preceding, locally aligned row of column names.
  function grid(target) {
    for (let row = target, n = 0; row && n < 5; n++, row = row.parentElement) {
      if (!row.matches('div,[role=row]') || row.childElementCount < 3 || row.childElementCount > 32) continue;
      const cells = children(row);
      if (cells.some(c => c.matches('[role=columnheader]'))) return null;
      let node = row;
      for (let i = 0; i < 4 && node?.parentElement; i++, node = node.parentElement) {
        const root = node.parentElement;
        if (root.matches('main,body,html,form')) break;
        let header = root.firstElementChild;
        if (!header || header === node) continue;
        for (let depth = 0; depth < 3 && header.childElementCount === 1; depth++) header = header.firstElementChild;
        if (!visible(header) || header.childElementCount !== row.childElementCount) continue;
        const headers = children(header);
        const keys = headers.map(h => column(text(h))).filter(Boolean);
        if (keys.length >= 3 && keys.includes('symbol') && headers.length === cells.length)
          return { root, cells, headers };
      }
    }
    return null;
  }

  function context(root) {
    for (let el = root, i = 0; el && i < 5 && !el.matches('body,html,main'); el = el.parentElement, i++) {
      const label = el.getAttribute('aria-labelledby');
      const heading = el.previousElementSibling;
      const names = [el.getAttribute('aria-label'), text(el.caption),
        label && text(document.getElementById(label)),
        heading?.matches('h1,h2,h3,h4,h5,h6,[role=heading]') && visible(heading) ? text(heading) : ''];
      const results = new Set();
      for (const name of names.filter(Boolean)) {
        if (/\bspot\b|現物/i.test(name) ||
            /^(?:open orders|order book|funding history|account history|recent trades|market trades|未約定注文|注文板|市場取引)$/i.test(tabName(name))) return 'ignore';
        const type = kind(name) || (/^(?:history|履歴)$/i.test(tabName(name)) && el.matches('[role=tabpanel]') ? 'history' : null);
        if (type) results.add(type);
      }
      if (results.size) return results.size === 1 ? [...results][0] : 'ignore';
    }
    return null;
  }

  function direction(value) {
    const long = /\blong\b|ロング|買建/i.test(value);
    const short = /\bshort\b|ショート|売建/i.test(value);
    return long === short ? null : long ? 'long' : 'short';
  }

  function symbolOf(value) {
    const symbol = clean(value.replace(/\b(?:long|short|cross|isolated|\d+(?:\.\d+)?x)\b|ロング|ショート|[↑↓]/gi, ''))
      .replace(/\s*\[(?:USDC|USD)-(?:USDC|USD)\]$/i, '').replace(/\s*[-/]\s*/g, '-');
    const match = /^([A-Za-z0-9]{1,16})(?:[- ](?:USD|USDC))?(?:[- ]PERP)?$/i.exec(symbol);
    if (!match || !/[a-z]/i.test(match[1]) || /^(?:usd|usdc|usdt|long|short|buy|sell|market|limit|none|nan)$/i.test(match[1])) return null;
    return match[1].toUpperCase();
  }

  // Require the entire value to parse, including any denominating unit.
  // Compact K/M amounts, percentages alone and multi-price cells stay unknown.
  function amount(value, heading) {
    const raw = clean(value).replace(/−/g, '-').replace(/\s*\([+-]?[\d.,]+\s*%\)$/, '');
    const match = /^([+-]?)\s*(\$?)\s*([+-]?)((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*([A-Za-z0-9]{1,16})?$/.exec(raw);
    if (!match || (match[1] && match[3])) return null;
    const headerUnit = /[（(]\s*([A-Z0-9]{1,16})\s*[)）]$/.exec(heading)?.[1];
    const unit = match[5]?.toUpperCase() || headerUnit || (match[2] ? 'USD' : null);
    if ((headerUnit && unit !== headerUnit) || (match[2] && !['USD', 'USDC'].includes(unit))) return null;
    const number = Number((match[1] || match[3]) + match[4].replaceAll(',', ''));
    return Number.isFinite(number) ? { number, unit, exact: (match[1] || match[3]) + match[4].replaceAll(',', '') } : null;
  }

  function timestamp(cell, heading) {
    const dates = cell.querySelectorAll('time[datetime]');
    if (dates.length > 1) return null;
    const raw = dates[0]?.dateTime || text(cell);
    if (/^\d{13}$/.test(raw)) return Number(raw);
    const zoned = /(?:\(UTC\)|（UTC）|\sUTC)$/i.test(heading) && !/Z$| UTC$|[+-]\d\d:\d\d$/i.test(raw) ? raw + 'Z' : raw;
    const iso = zoned.replace(/ UTC$/i, 'Z').replace(' ', 'T').replaceAll('/', '-');
    if (!/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/i.test(iso)) return null;
    const day = iso.slice(0, 10), millis = Date.parse(iso);
    return Number.isFinite(millis) && new Date(day).toISOString().startsWith(day) ? millis : null;
  }

  function parse({ root, cells, headers }, venue) {
    if (cells.length !== headers.length || cells.length < 3 || cells.length > 32) return null;
    const fields = new Map();
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i], header = headers[i];
      if ([cell, header].some(el => el.colSpan > 1 || el.rowSpan > 1 || el.hasAttribute('aria-colspan') ||
          el.hasAttribute('aria-rowspan')) || cell.getAttribute('aria-colindex') !== header.getAttribute('aria-colindex')) return null;
      const heading = text(header);
      const key = column(heading);
      if (!key || (key === 'id' && /transaction|tx\s*hash/i.test(heading) && !['jupiter', 'gmtrade'].includes(venue))) continue;
      if (fields.has(key)) return null;
      fields.set(key, { cell, heading });
    }
    const get = key => text(fields.get(key)?.cell);
    const has = key => fields.has(key);
    const hint = context(root);
    if (hint === 'ignore') return null;
    const open = (has('entry') || has('entryMark') || has('entryBreak')) &&
      (has('mark') || has('entryMark') || has('liquidation') || has('unrealized'));
    const history = has('time') && (has('id') || has('realized') || has('side') && (has('fee') || has('price') && has('pnl'))) ||
      has('action') && has('realized') && has('fee') || has('entry') && has('exit') && has('realized');
    if ((open && history) || (hint === 'position' && history) || (hint === 'history' && open)) return null;
    const type = hint || (open ? 'position' : history ? 'history' : null);
    if (!type || !has('symbol') || fields.size < 3) return null;
    const market = get('symbol');
    // Pacifica also lists spot fills, identified by their USDC quote.
    if (venue === 'pacifica' && /[-/\s]USDC\b/i.test(market)) return null;
    const symbol = symbolOf(market);
    if (!symbol) return null;
    const sides = new Set([market, get('side'), get('action')].map(direction).filter(Boolean));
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
    const row = {
      kind: type, symbol, side: [...sides][0] ?? null,
      quantity: size?.unit === symbol && size.number !== 0 ? Math.abs(size.number) : null,
      notional: dollars(read('notional')) ?? dollars(size),
      entry: price(read('entry')) ?? parts[0] ?? null, exit: price(read('exit')),
      mark: price(read('mark')) ?? (has('entryMark') ? parts[1] ?? null : null),
      liquidation: price(read('liquidation')), price: price(read('price')),
      pnl, pnlKind: pnl != null && pnlKey !== 'pnl' ? pnlKey : 'unknown', fee: dollars(read('fee')),
      time: has('time') ? timestamp(fields.get('time').cell, fields.get('time').heading) : null,
      id,
      ...(get('id') && { idKind: /order|注文/i.test(fields.get('id').heading) ? 'order' : 'fill' }),
      ...(unfilled && { unfilled: true }),
    };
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
    const structure = table ? semantic(row, table) : grid(target);
    return structure ? parse(structure, venue) : null;
  }
  globalThis.PerpAtlasRows = Object.freeze({ read });
})();
