// Content-script capture for the opt-in browser pause. Every click rechecks the
// native account and order. Page changes, incomplete evidence and expired
// observations let the venue handle the operation normally.
(() => {
  const tr = globalThis.PerpAtlasI18n?.tr ?? ((ja) => ja);
  const { validPublicKey } = globalThis.PerpAtlasOrderDecision;
  const panelSelector = '[role="tabpanel"][id$="-content-orderEntry"]';
  const visible = (el) => el?.isConnected && !el.closest('[inert],[hidden],[aria-hidden="true"]') &&
    el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && el.getClientRects().length > 0;
  const unique = (nodes) => nodes.length === 1 ? nodes[0] : null;
  const normal = (s) => s?.trim().replace(/\s+/g, ' ') || '';

  function ticket(venue, input) {
    if (!(input instanceof HTMLInputElement) || !visible(input) || input.closest('dialog,[role="dialog"]')) return null;
    if (venue === 'pacifica') return input.closest('#placeorder-section');
    if (venue === 'phoenix') return input.closest(panelSelector);
    if (venue === 'gmtrade') return input.closest('.tradeBox-exchangeForm');
    if (venue === 'bulk') return globalThis.PerpAtlasBulkGuard?.ticket(input) ?? null;
    if (venue === 'jupiter') {
      let node = input.parentElement;
      for (let depth = 0; node && depth < 6; depth++, node = node.parentElement)
        if (node.querySelector('[role="radiogroup"][aria-label="Trade side"]')) return node;
    }
    return null;
  }

  function pacificaAccount() {
    // ConnectedWalletMenu's title identifies the selected trading account,
    // including a subaccount. Ambiguous or truncated labels cannot identify it.
    const buttons = [...document.querySelectorAll(
      'button[aria-label="Switch account"][aria-haspopup="menu"][aria-expanded="false"][title]'
    )].filter((button) => visible(button) && button.parentElement?.classList.contains('desktop:shrink-0') &&
      !button.closest('dialog,[role="dialog"],[role="menu"],[role="listbox"]'));
    const key = unique(buttons)?.title;
    return validPublicKey(key) ? key : null;
  }

  function accountMatches(config, venue, evidence, data, preview) {
    if (venue === 'bulk') {
      if (!/^[a-f0-9-]{36}$/.test(evidence?.identityChannel)) return false;
      const detail = JSON.stringify({ quantity:data.rawValue, side:data.side, preview });
      const channel = 'perp-atlas-bulk-wallet-' + evidence.identityChannel;
      const observe = event => {
        if (['market','limit'].includes(event.detail)) data.orderType = event.detail;
      };
      if (!preview) window.addEventListener(channel + '-type', observe, { once: true });
      try { return !window.dispatchEvent(new CustomEvent(channel, { cancelable:true, detail })); }
      finally { if (!preview) window.removeEventListener(channel + '-type', observe); }
    }
    if (venue === 'jupiter') {
      if (!/^[a-f0-9-]{36}$/.test(evidence?.identityChannel)) return false;
      return !window.dispatchEvent(new Event('perp-atlas-jupiter-wallet-' + evidence.identityChannel, { cancelable:true }));
    }
    if (venue === 'phoenix' || venue === 'gmtrade') {
      if (config.pdaIndex !== 0 || config.subaccount !== 0 || evidence.pdaIndex !== 0 ||
          evidence.subaccount !== 0 || !/^[a-f0-9-]{36}$/.test(evidence.identityChannel) ||
          data?.status !== 'bound' || data.unit !== (evidence.symbol ?? 'SOL') ||
          !(globalThis.PerpAtlasOrderDecision.decimal(data.rawValue) > 0n)) return false;
      const order = venue === 'phoenix' ? globalThis.PerpAtlasDirection?.phoenixOrder(data.input)
        : globalThis.PerpAtlasGMTrade?.order(data.input);
      if (order?.status !== 'bound' || order.side !== data.side) return false;
      const detail = JSON.stringify({ side:order.side, mode:order.mode });
      return !window.dispatchEvent(new CustomEvent('perp-atlas-' + venue + '-wallet-' + evidence.identityChannel,
        { cancelable:true, detail }));
    }
    return false;
  }

  const dialogSelector = 'dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"]';
  function modalOpen() {
    return [...document.querySelectorAll(':modal,[aria-modal="true"]')].some(visible);
  }

  function dialogAction(button) {
    if (!button) return false;
    if (button.closest(dialogSelector) || button.hasAttribute('popovertarget') ||
        button.getAttribute('command') === 'show-modal' || button.getAttribute('aria-haspopup') === 'dialog') return true;
    return ['aria-controls', 'aria-owns', 'commandfor'].some(attribute =>
      (button.getAttribute(attribute) || '').split(/\s+/).some(id =>
        id && button.getRootNode().getElementById(id)?.matches(dialogSelector)));
  }

  // Read the form synchronously at activation, but allow the native handler to
  // open its own confirmation before persisting that snapshot. A macrotask
  // observes both native default actions and synchronous framework renders.
  function completedActivation(button) {
    // Existing help can remain open while trading. Venues can mount a new
    // confirmation anywhere in the document, including a portal outside the
    // original ticket, so compare the visible dialogs before and after.
    const openDialogs = new Set([...document.querySelectorAll(dialogSelector)].filter(visible));
    return new Promise(resolve => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        channel.port1.close();
        channel.port2.close();
        const opened = [...document.querySelectorAll(dialogSelector)].some(dialog => !openDialogs.has(dialog) && visible(dialog));
        resolve(!opened && !modalOpen() && !dialogAction(button));
      };
      channel.port2.postMessage(null);
    });
  }

  function entryRoute(venue, data, button, scope, adviceOnly) {
    if (!(button instanceof HTMLButtonElement) || !scope.contains(button) || !visible(button) ||
        button.disabled || dialogAction(button) || button.closest('[aria-disabled="true"]') ||
        modalOpen()) return false;
    if (venue === 'bulk') return data.rawValue &&
      globalThis.PerpAtlasBulkGuard?.isEntryAction(data.input, button) === true;
    if (venue === 'jupiter') return globalThis.PerpAtlasJupiter?.isEntryAction(data.input, button) === true;
    if (venue === 'gmtrade') return globalThis.PerpAtlasGMTrade?.denomination(data.input) === data.unit &&
      globalThis.PerpAtlasGMTrade.isEntryAction(data.input, button);
    if (venue === 'phoenix') {
      const ticket = globalThis.PerpAtlasDirection?.phoenixOrder?.(data.input);
      if (ticket?.status !== 'bound' || ticket.side !== data.side || !['Market','Limit'].includes(ticket.mode)) return false;
      data.orderType = ticket.mode.toLowerCase();
      const buttons = [...scope.querySelectorAll('button')].filter(el => visible(el) && !el.closest('dialog,[role="dialog"]'));
      const margin = unique(buttons.filter(el => /^(Cross|Isolated)(?:\s|$)/.test(normal(el.innerText))));
      return normal(margin?.innerText) === 'Cross' && !margin.matches('[aria-expanded="true"]') &&
        unique(buttons.filter(el => normal(el.innerText) === 'Place Order')) === button;
    }
    // Its labeled ticket identifies an intended direction, but can open a
    // confirmation. Use it only for opt-in observation, never finality or stops.
    if (venue === 'pacifica' && adviceOnly && data.rawValue) {
      const order = globalThis.PerpAtlasDirection?.pacificaOrder?.(data.input);
      return order?.status === 'bound' && order.side === data.side && pacificaButton(scope) === button &&
        normal(button.innerText) === (data.side === 'long' ? 'Long / Buy' : 'Short / Sell');
    }
    return false;
  }

  function pacificaButton(scope) {
    const ctas = [...scope.querySelectorAll('div.flex > button.flex-1')].filter((el) =>
      visible(el) && !el.closest('dialog,[role="dialog"],[role="group"],[role="tablist"]') &&
      !el.matches('[role],[aria-pressed],[aria-haspopup]') &&
      ['Long / Buy','Short / Sell'].includes(normal(el.innerText))
    );
    return unique(ctas);
  }

  // A matching ticket can still open a preview or be rejected. Do not infer
  // submission, account ownership or execution from this predicate.
  function matchesEntry(venue, data, button) {
    const scope = ticket(venue, data?.input);
    return Boolean(scope && data.status === 'bound' &&
      entryRoute(venue, {...data}, button, scope, true));
  }

  // Reuse click-time checks for the status display. BULK offers two
  // independent directions, only one of which may be eligible for a pause.
  function ticketButtons(venue, scope, adviceOnly = false) {
    if (!scope) return [];
    if (venue === 'bulk') return globalThis.PerpAtlasBulkGuard.actions(scope);
    if (venue === 'pacifica') return adviceOnly ? [pacificaButton(scope)] : [];
    if (venue === 'jupiter') {
      const summary = unique([...scope.querySelectorAll('button > [aria-live="polite"][aria-atomic="true"]')].filter(visible));
      return [summary?.parentElement];
    }
    const phoenix = venue === 'phoenix';
    const selector = phoenix ? 'button' : 'button[data-qa="confirm-trade-button"]';
    return [unique([...scope.querySelectorAll(selector)].filter(button => visible(button) &&
      !button.closest('dialog,[role="dialog"]') && (!phoenix || normal(button.innerText) === 'Place Order')))];
  }

  function isCancellation(button) {
    if (!(button instanceof HTMLButtonElement) || !visible(button) || button.disabled ||
        button.closest('[aria-disabled="true"],[role="tablist"],[role="switch"]') || button.matches('[aria-haspopup],[aria-pressed]')) return false;
    return /^(?:cancel (?:all(?: orders)?|(?:this )?order)|注文をキャンセル|すべての注文をキャンセル)$/i
      .test(normal(button.getAttribute('aria-label') || button.innerText));
  }

  function mayChangeAccount(venue, config, data, button) {
    const scope = ticket(venue, data?.input);
    // An unverified action always passes, but it can still change the account
    // we are in the middle of reading. Discard that scope's evidence even
    // before the first response provides its short-lived wallet channel.
    // A cancellation in the venue's open-order list can be outside its entry
    // ticket. It only expires a read. The native button always receives the click.
    if (isCancellation(button)) return true;
    if (!scope) return false;
    if (venue === 'pacifica') {
      const selected = pacificaAccount();
      return (selected === null || selected === config.account) && pacificaButton(scope) === button;
    }
    if (venue === 'bulk') return globalThis.PerpAtlasBulkGuard?.isEntryAction(data.input, button) === true;
    if (venue === 'phoenix') return scope.contains(button) && normal(button.innerText) === 'Place Order';
    if (venue === 'gmtrade') return scope.contains(button) && button.matches('[data-qa="confirm-trade-button"]');
    return venue === 'jupiter' && globalThis.PerpAtlasJupiter?.isTicketAction(data.input, button) === true;
  }

  function decision(venue, config, evidence, data, button, now, preview, adviceOnly = false) {
    const until = adviceOnly ? globalThis.PerpAtlasPauseAdvice?.observationDeadline(evidence) : evidence?.validUntil;
    if (navigator.onLine === false || !config || !evidence?.ok || evidence.account !== config.account || evidence.ruleRevision !== config.ruleRevision ||
        data?.status !== 'bound' || data.unit !== (evidence.symbol ?? 'SOL') ||
        !Number.isFinite(data.value) || data.value <= 0 ||
        !Number.isSafeInteger(evidence.observedAt) || evidence.observedAt > now ||
        !Number.isSafeInteger(until) || until <= now ||
        !Array.isArray(evidence.rules)) return null;
    // BULK has two simultaneously visible buttons. The clicked CTA chooses
    // the trading side independently of the preview dropdown.
    if (venue === 'bulk') data = { ...data, side:globalThis.PerpAtlasBulkGuard?.side(data.input, button) };
    if (!['long','short'].includes(data.side)) return null;
    const scope = ticket(venue, data.input);
    if (!scope || !entryRoute(venue, data, button, scope, adviceOnly)) return null;
    if (adviceOnly && venue === 'pacifica' ? pacificaAccount() !== config.account : !accountMatches(config, venue, evidence, data, preview)) return null;
    let quantity = data.rawValue;
    if (venue === 'bulk' || venue === 'phoenix') {
      const net = globalThis.PerpAtlasOrderDecision.decimal(evidence.position);
      if (net === null) return null;
      if (net !== 0n && (net > 0n) !== (data.side === 'long')) {
        quantity = globalThis.PerpAtlasOrderDecision.acceptedLotQuantity(quantity, evidence.orderLot, data.unit, now);
        if (quantity == null) return null;
      }
    }
    const hedge = venue === 'jupiter' || venue === 'gmtrade';
    if (evidence.mode !== (hedge ? 'hedge' : 'net')) return null;
    if (hedge) {
      // The certified CTA opens or adds to a hedge leg even when the adapter
      // does not know whether the starting size is zero.
      const activeRules = evidence.rules.filter((rule) => rule?.status === 'active' &&
        Number.isSafeInteger(rule.until) && rule.until > now);
      const uncertain = evidence.rules.some((rule) => rule?.status !== 'inactive');
      const binding = venue === 'gmtrade' ? globalThis.PerpAtlasGMTrade : globalThis.PerpAtlasJupiter;
      return { decision:activeRules.length ? 'pause' : uncertain ? 'unknown' : 'pass',
        purpose:'open-or-increase', activeRules, side:data.side,
        orderType:binding?.order?.(data.input)?.mode?.toLowerCase() };
    }
    return { ...globalThis.PerpAtlasOrderDecision.evaluateOrder({
      routeVerified: true, positionFresh: true, operation: 'order', mode: 'net',
      quantity, position: evidence.position, side: data.side === 'long' ? 'buy' : 'sell',
      now, rules: evidence.rules,
    }), ...(adviceOnly && venue === 'pacifica' && {observationOnly:true}), side:data.side, orderType: data.orderType, receiptChannel: venue === 'bulk' ? evidence.identityChannel : null };
  }

  // This opt-in lives only in the active tab. Changing accounts, disabling
  // safeguards or switching to tracking must never carry consent forward.
  function pauseJournal({ venue, symbol, make, details, active, signal }) {
    if (!['bulk', 'pacifica', 'jupiter', 'phoenix', 'gmtrade'].includes(venue)) return;
    const wrap = make('div'), toggle = make('button'), message = make('p'), outcomes = make('div');
    const help = make('p', tr(
      '任意の行動記録です。休止した注文クリックの口座・時刻・方向・銘柄・数量・発動条件と回答を、この端末に口座ごとに最新100件保存します。取引レビューで確認・削除できます。',
      'Optional pause journal. This device keeps the last 100 paused clicks per account, including address, time, side, market, size, triggered safeguards and your answer. Review or delete them in Trade review.'
    ));
    toggle.type = 'button';
    toggle.id = 'journal-toggle';
    message.className = help.className = 'note';
    message.setAttribute('role', 'status');
    wrap.className = 'fields';
    wrap.hidden = true;
    wrap.append(help, toggle, message, outcomes);
    details.append(wrap);
    let account, token, accountGeneration, revision = 0;
    function reset(selected) {
      revision++;
      token = null;
      account = selected;
      wrap.hidden = !account;
      toggle.disabled = false;
      toggle.textContent = tr('このタブで休止を記録する', 'Record pauses in this tab');
      message.textContent = '';
      outcomes.replaceChildren();
    }
    async function send(operation, values = {}) {
      const reply = await chrome.runtime.sendMessage({
        type:'live-intervention', path:location.pathname, operation, account, accountGeneration, ...values,
      });
      if (!reply?.ok) throw Error(reply?.error);
      return reply;
    }
    const failed = tr('行動記録を保存できません。休止判定に影響はありません。',
      'Could not save the journal entry. Safeguards are unchanged.');
    toggle.addEventListener('click', async event => {
      if (!event.isTrusted || !active() || !account || toggle.disabled) return;
      if (token) {
        reset(account);
        message.textContent = tr('行動記録を停止しました。', 'Recording stopped.');
        return;
      }
      const seq = ++revision;
      toggle.disabled = true;
      try {
        const reply = await send('start');
        if (seq !== revision || !active() || signal.aborted) return;
        if (!reply.token) throw Error();
        token = reply.token;
        toggle.textContent = tr('休止の記録を停止', 'Stop recording pauses');
        message.textContent = tr('このタブで休止を記録中です。', 'Recording pauses in this tab.');
      } catch {
        if (seq === revision) message.textContent = failed;
      } finally {
        if (seq === revision) toggle.disabled = false;
      }
    }, { signal });
    const changed = (changes, area) => {
      if (area !== 'local' || !account) return;
      const change = changes['perp-atlas/interventions/' + venue + '/' + account];
      if (!change || change.newValue || (!token && !toggle.disabled)) return;
      reset(account);
      message.textContent = tr('履歴が削除されたため、記録を停止しました。', 'Journal deleted. Recording stopped.');
    };
    globalThis.chrome?.storage?.onChanged?.addListener(changed);
    signal.addEventListener('abort', () => globalThis.chrome?.storage?.onChanged?.removeListener(changed), { once:true });

    async function pause(config, data, result, evidence, at) {
      if (!token || account !== config.account || config.dailyOnly) return;
      const seq = ++revision;
      const current = () => seq === revision && !signal.aborted && active();
      outcomes.replaceChildren();
      message.textContent = tr('休止を記録中…', 'Saving this pause…');
      try {
        // evaluateRules returns enabled rules in daily, cooldown order. Use
        // the original rule identities instead of comparing translated labels.
        const until = rule => result.activeRules.includes(rule) ? rule.until : null;
        const quantity = data.rawValue ?? data.displayedSize ??
          data.value.toLocaleString('en-US', { useGrouping:false, maximumFractionDigits:18 });
        const saved = await send('pause', {
          token, at, side:result.side, symbol, quantity, ruleVersion:config.ruleVersion ?? null,
          dailyUntil:config.dailyLimit ? until(evidence.rules[0]) : null,
          ...(config.dailyBasis && { dailyBasis:config.dailyBasis }),
          cooldownUntil:config.lossThreshold ? until(evidence.rules.at(-1)) : null,
        });
        if (!current()) return;
        const side = result.side === 'long' ? tr('ロング', 'Long') : tr('ショート', 'Short');
        const origin = account.slice(0, 5) + '…' + account.slice(-5) + ' · ';
        message.textContent = origin + tr(
          side + ' ' + quantity + ' ' + symbol + ' の休止を記録しました。その後の判断は？ 回答しても注文の送信や休止の解除は行いません。',
          'Recorded the pause for ' + side + ' ' + quantity + ' ' + symbol + '. What did you decide? Answering cannot send an order or end the pause.'
        );
        for (const [outcome, label] of [['skipped', tr('見送った', 'Skipped')], ['reduced', tr('数量を減らした', 'Reduced size')],
          ['continued', tr('続行した', 'Continued')]]) {
          const button = make('button', label);
          button.type = 'button';
          button.addEventListener('click', async event => {
            if (!event.isTrusted || !current() || button.disabled) return;
            for (const choice of outcomes.children) choice.disabled = true;
            try {
              await send('answer', { id:saved.id, outcome, expectedRevision:saved.revision });
              if (!current()) return;
              message.textContent = tr('回答を保存しました（' + label + '）。取引レビューから修正できます。',
                'Saved your answer (' + label + '). Edit it in Trade review.');
            } catch {
              if (current()) message.textContent = tr('回答を保存できません。取引レビューで確認してください。',
                'Could not save your answer. Check Trade review.');
            }
            if (current()) outcomes.replaceChildren();
          });
          outcomes.append(button);
        }
        outcomes.scrollIntoView({ block:'nearest' });
      } catch {
        if (current()) message.textContent = failed;
      }
    }
    function setScope(config) {
      accountGeneration = config?.accountGeneration;
      // Saving a rule also refreshes other tabs. Retain each tab's choice
      // while safeguards stay enabled on the same account.
      const selected = config && !config.dailyOnly && !config.pdaIndex && !config.subaccount && (config.dailyLimit || config.lossThreshold)
        ? config.account : undefined;
      if (selected !== account) reset(selected);
    }
    return { setScope, pause };
  }

  function mount({ container, venue, symbol = 'SOL', active, getOrder, getEstimateSide, onEntry, onPause, onDaily, onNotice, nativeActionsObserved = false }) {
    if (!globalThis.PerpAtlasHistoryMarket.isMarketSymbol(symbol)) return;
    const make = (tag, text) => {
      const el = document.createElement(tag);
      if (text) el.textContent = text;
      return el;
    };
    const details = make('details'), header = make('summary',tr('休止ルール', 'Order safeguards')), fields = make('div');
    fields.className = 'fields';
    function field(label, type, initial) {
      const wrapper = make('label', label), input = make('input');
      input.type = type;
      input.value = initial;
      input.autocomplete = 'off';
      if (type === 'number') { input.min = '0'; input.step = 'any'; }
      wrapper.append(input);
      fields.append(wrapper);
      return input;
    }
    const account = field(tr('取引口座の公開アドレス', 'Public trading account address'),'text','');
    account.maxLength = 44;
    const closedDaily = venue === 'phoenix' || venue === 'gmtrade';
    const basisLabel = make('label', tr('日次上限の集計方法', 'Daily limit calculation'));
    const basisSelect = make('select');
    const priorBasis = closedDaily ? 'closed-positions' : '';
    basisSelect.add(new Option(closedDaily ? tr('建玉の最終決済日', 'Position closing day') :
      tr('従来の取引所別集計', 'Exchange-specific calculation'), priorBasis));
    basisSelect.add(new Option(tr('受払の計上日', 'Cashflow posting day'), 'posted-cashflows'));
    basisLabel.append(basisSelect);
    fields.append(basisLabel);
    const daily = field(' ', 'number','');
    const loss = field(tr('待機を始める決済損失（USD）', 'Loss on close that triggers a pause (USD)'),'number','');
    const minutes = field(tr('待機時間（分）', 'Pause duration (min)'),'number','30');
    const zone = field(tr('日付を区切るタイムゾーン', 'Time zone for daily limits'),'text',Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
    const pda = venue === 'phoenix' ? field('Trader PDA index','number','0') : null;
    const sub = venue === 'phoenix' ? field('Subaccount index','number','0') : null;
    const scenery = field(tr('休止中に風景を表示', 'Show a landscape during a pause'),'checkbox','');
    const apply = make('button',tr('このタブで有効にする', 'Enable in this tab')), disable = make('button',tr('解除', 'Disable'));
    apply.type = disable.type = 'button';
    disable.hidden = true;
    const track = make('button', tr('当日損益だけを自動取得', 'Track daily P&L only'));
    track.id = venue + '-daily-only';
    track.type = 'button';
    const help = make('p', tr(
      '指定した公開口座の全市場の受払を取引所に照会し、このタブの当日損益に反映します。自動取得だけで注文を休止することはありません。',
      'Reads this public account’s receipts across markets from the exchange. Tracking alone updates this tab’s daily estimates and leaves order safeguards off.'
    ));
    if (venue === 'bulk') help.append(tr(
      'BULKには公開アドレスを送信します。当日分を照合するため、前日以前の約定・決済・資金調達履歴も取得する場合があります。',
      ' We send your public address to BULK and may also retrieve earlier fills, settlements and funding history to verify today’s total.'
    ));
    help.className = 'note';
    const availability = make('p', tr(
      'この版は5社とも口座情報の鮮度期限が未設定です。有効にしても観察のみで、注文は止まりません。計画は自動保存されないため、「計画を保存」を使ってください。',
      'This version has no measured freshness limit for account data at any of the five venues. Enabling rules is for observation only. Orders go through and plans are not saved automatically. Use Save plan to keep an estimate.'
    ));
    availability.className = 'note';
    details.append(header, availability, fields, help, track);
    const basisNote = make('p');
    basisNote.className = 'note';
    daily.parentElement.after(basisNote);
    function showBasis() {
      const posted = basisSelect.value === 'posted-cashflows';
      daily.parentElement.firstChild.nodeValue = posted ? tr('計上日基準の損失上限（USD）', 'Posting-day loss limit (USD)') :
        closedDaily ? tr('当日決済分の損失上限（USD）', 'Daily closed-position loss limit (USD)') :
        tr('日次損失上限（USD）', 'Daily loss limit (USD)');
      basisNote.hidden = !posted && !closedDaily;
      basisNote.textContent = posted ? tr(
        '指定したタイムゾーンの0時から、部分決済や手数料・資金調達を実際の計上時刻で集計します。確認できた累計損失が上限に達すると、その後に回復しても翌日0時まで上限到達と判定します。履歴不足の理由は判定欄に表示します。',
        'Partial closes, fees and funding count at posting time from midnight in the selected time zone. Once verified losses reach the limit, the rule stays active until the next midnight even after recovery. The status shows any gaps in the evidence.'
      ) : tr(
        '建玉全体の損益を最終決済日に合算します。保有中の建玉やその部分決済は対象外です。一度でも上限に達すると翌日0時まで上限到達と判定します。',
        'Each position’s full result counts on its final closing day. Open positions and their partial closes are excluded. The rule stays active from the first time losses reach the limit until the next local midnight.'
      );
    }
    basisSelect.addEventListener('change', showBasis);
    showBasis();
    if (closedDaily) {
      const help = make('p', venue === 'phoenix' ? tr(
        '英語画面のCross（PDA 0・サブ口座0）で' + symbol + '数量の新規・同方向の増玉が対象です。ほかの口座は履歴の確認のみです。',
        'The rule covers new or same-side ' + symbol + ' orders on the English Cross form for PDA 0, subaccount 0. Other scopes show history only.'
      ) : tr(
        '有効にすると公開アドレスをGMTradeインデクサーに送り、照合済みプールの取引履歴を照会します。Solana RPCを許可済みの場合、注文アドレスで資金調達の受払も照合します。ビルダー料・スワップ・ネットワーク費用は対象外です。英語の' + symbol + '/USD［USDC-USDC］でSizeを' + symbol + 'にしてください。',
        'Enabling sends your public address to the GMTrade indexer and reads trading history for verified pools. If Solana RPC access is granted, order addresses are also used to check funding payments and receipts. Excludes builder, swap and network fees. On the English ' + symbol + '/USD [USDC-USDC] form, set Size to ' + symbol + '.'
      ));
      help.className = 'note';
      details.append(help);
    }
    const consent = make('p', tr(
      '「このタブで有効にする」を押すと取引所の公開APIにアドレスを送信します。この版では5社とも注文操作を自動記録しません。',
      'Enabling safeguards sends your address to the exchange’s public API. This version does not automatically record order clicks at any of the five venues.'
    ));
    consent.append(tr(
      '鮮度期限を実測・設定した経路で対象の確定操作を識別できた場合に限り、口座・操作時刻・数量と照合できた試算をこの端末に保存します。',
      ' Only on a route with a measured and configured freshness limit can a verified order confirmation save the account, time, size and any matching estimate on this device.'
    ));
    if (venue === 'bulk') consent.append(tr(
      'BULKではその際に注文種別と連携した指値も保存します。送信結果を特定できた場合は注文IDと成立状況も保存し、履歴の取込時に照合します。',
      ' In that case BULK records also include the order type and any linked limit price. When the response can be identified, we also save the order ID and execution details for matching on import.'
    ));
    if (venue === 'phoenix') consent.append(tr(
      ' ブラウザを閉じるまで、この口座・PDAの最新スロットと状態照合用のハッシュを端末で共有し、古い建玉での誤判定を防ぎます。',
      ' Until the browser closes, enabled tabs on this device share the latest slot and state fingerprints for this account and PDA to reject stale positions.'
    ));
    // The live status repaints every second, independently of form feedback.
    const status = make('p'), formError = make('p');
    const freshnessDetails = make('p'), freshnessText = make('span');
    freshnessDetails.className = 'note';
    freshnessDetails.append(freshnessText);
    freshnessDetails.hidden = true;
    const freshnessReasons = {
      unmeasured_policy: tr('この経路で使える鮮度期限は未設定です。', 'This route has no measured freshness limit.'),
      missing_source_clock: tr('取引所の元状態の時刻を確認できません。', 'The exchange state has no verified timestamp.'),
      clock_changed: tr('取得中に時計の整合性を確認できなくなりました。', 'The clock changed during retrieval.'),
      future_source: tr('取引所の時刻が取得時刻より先です。', 'The source timestamp is ahead of retrieval.'),
      awaiting_new_source: tr('更新後の状態を待っています。', 'Waiting for a newer exchange state.'),
      source_regressed: tr('取引所が前回より古い状態を返しました。', 'The exchange returned an older state.'),
      expired: tr('取引所の根拠は期限切れです。', 'Exchange evidence has expired.'),
      invalidated: tr('口座状態が変わったため再確認が必要です。', 'Account state changed and must be checked again.'),
    };
    const utcTime = t => Number.isSafeInteger(t) && t > 0 && t <= 8.64e15 ? new Date(t).toISOString() : '—';
    function showFreshness(f) {
      freshnessDetails.hidden = !f;
      if (!f) { freshnessText.textContent = ''; return; }
      const point = (label, obs) => label + ' ' + utcTime(obs?.sourceAt) + ' · ' +
        (obs?.sequence == null ? tr('更新順不明','sequence unavailable') : tr('更新順あり','sequence available'));
      freshnessText.textContent = [
        f.route, tr('鮮度設定 ', 'Freshness policy ') + (f.policyVersion ?? '—'),
        tr('休止設定 ', 'Safeguard rule ') + (f.ruleVersion ?? tr('タブ限定', 'this tab')),
        point(tr('履歴', 'History'), f.history), point(tr('口座', 'Account'), f.state),
        tr('取得 ', 'Received ') + utcTime(f.receivedAt), tr('取得遅延 ', 'Request latency ') + (f.latencyMs ?? '—') + ' ms',
        tr('鮮度期限 ', 'Freshness limit ') + (f.ttlMs ?? '—') + ' ms', tr('有効期限 ', 'Valid until ') + utcTime(f.validUntil)
      ].filter(Boolean).join(' ｜ ');
    }
    consent.className = status.className = formError.className = 'note';
    formError.setAttribute('role', 'alert');
    const planStatus = make('p');
    planStatus.className = 'note';
    planStatus.setAttribute('role','status');
    const scene = make('canvas');
    scene.width = 270;
    scene.height = 64;
    const landscape = scene.getContext('2d');
    const sky = landscape.createLinearGradient(0, 0, 0, 64);
    sky.addColorStop(0, '#8faeb5'); sky.addColorStop(1, '#f0dbb5');
    landscape.fillStyle = sky; landscape.fillRect(0, 0, 270, 64);
    landscape.fillStyle = '#efe2b8'; landscape.beginPath();
    landscape.arc(210, 15, 8, 0, 2 * Math.PI); landscape.fill();
    for (const [base, shade, amplitude, phase] of [[33,'#8ca4a1',7,0],[43,'#5e8381',8,1],[55,'#3e6561',6,2]]) {
      landscape.beginPath(); landscape.moveTo(0, 64);
      for (let x = 0; x <= 270; x++) landscape.lineTo(x, base + amplitude * Math.sin(x / 28 + phase) + 2 * Math.cos(x / 9));
      landscape.lineTo(270,64); landscape.closePath(); landscape.fillStyle = shade; landscape.fill();
    }
    scene.setAttribute('aria-label',tr('夕陽と山並みの風景', 'Sunset over mountains'));
    scene.hidden = true;
    const pacificaRoute = tr('Pacificaの通常注文ボタンは、確認画面を開く操作と最終送信を識別できません。操作は通過し、自動計画は保存しません。',
      'The Pacifica order button can open confirmation or submit. It can proceed without an automatic plan until the final route is verified.');
    const routes = make('p', venue === 'pacifica' ? pacificaRoute : tr(
      '対象は通常注文ボタンの操作です。Enterが同じボタンを作動させた場合も1回です。単独のsubmit、確認ダイアログ、取消・再発注の経路は未確認のため通過します。',
      'Standard order button activations are evaluated once, including Enter on the same button. Standalone submits, confirmation dialogs, cancellations and replacements can proceed because their final routes are unverified.'
    ));
    routes.className = 'note';
    details.append(consent,apply,disable,formError,status,freshnessDetails,routes,scene,planStatus);
    container.append(details);
    let workerPort;
    let config = null, evidence = null, timer, busy = false, version = 0, lastReason = '', nextRead = 0;
    let editingRules = false, editVersion = 0, previousPosition, previousPda, pendingWitness;
    const {validCoordinate,chainOrder} = globalThis.PerpAtlasOrderDecision;
    const signal = new AbortController();
    const timing = globalThis.PerpAtlasGuardObservation?.mount({make,details,venue,active,signal:signal.signal,
      getOwner:() => config?.account});
    if (venue === 'gmtrade') {
      const grant = make('button', tr('GMTradeの履歴照会を許可', 'Allow access to GMTrade history'));
      grant.type = 'button';
      consent.before(grant);
      grant.addEventListener('click', async event => {
        if (!event.isTrusted || !active()) return;
        let granted;
        try {
          const reply = await chrome.runtime.sendMessage({
            type:'live-guard-settings', path:location.pathname, operation:'grant-indexer',
          });
          granted = reply?.ok;
        } catch { /* No access means no evidence. */ }
        if (signal.signal.aborted || !active()) return;
        formError.textContent = granted ? tr('履歴の照会を許可しました。', 'History access allowed.') :
          tr('照会できません。ダッシュボードのGMTrade口座履歴からインデクサーの利用を許可してください。',
            'Cannot access history. Allow the indexer in GMTrade account history on the dashboard.');
        if (granted && config) { nextRead = 0; void refresh(); }
      }, {signal:signal.signal});
    }
    // BULK's size field belongs to both buttons. The estimate selects which
    // side to observe, while decision() always verifies the actual button.
    function adviceOrder(data) {
      if (venue !== 'bulk') return data;
      const side = getEstimateSide?.();
      if (!data || !['long', 'short'].includes(side) || (data.side && data.side !== side)) return null;
      return { ...data, side };
    }
    const journal = pauseJournal({ venue, symbol, make, details, active, signal:signal.signal });
    const advice = globalThis.PerpAtlasPauseAdvice?.mount({make,details,venue,signal:signal.signal,
      selectedAccount:venue==='pacifica' ? pacificaAccount : undefined,
      onObserve() {
        if (venue !== 'pacifica' && evidence?.validUntil === 0 && !evidence.identityChannel) {
          nextRead = 0;
          void refresh();
        }
      }, read() {
      if (!active() || editingRules || !config || location.pathname !== configPath) return null;
      const data=adviceOrder(getOrder());
      if (!data) return null;
      const scope=data.input && ticket(venue,data.input);
      const results=ticketButtons(venue,scope,true).map(button=>decision(venue,config,evidence,data,button,Date.now(),true,true))
        .filter(result=>result && result.side===data.side);
      return {venue,symbol,config,evidence,data,result:unique(results)};
    }});
    if (advice && venue==='pacifica') {
      // The native account picker can change independently of our saved rules.
      const picker=new MutationObserver(changes=>{
        if (config && active() && changes.some(c=>c.target.matches('button[aria-label="Switch account"]')))
          advice.update();
      });
      picker.observe(document.documentElement,{subtree:true,attributes:true,attributeFilter:['title','aria-expanded','aria-label']});
      signal.signal.addEventListener('abort',()=>picker.disconnect(),{once:true});
    }
    function clear(next,reason = 'disabled') {
      if (next && config) reason = ['account','pdaIndex','subaccount'].some(k => next[k] !== config[k])
        ? 'scope_changed' : 'rules_changed';
      timing?.configure(false,reason);
      const lastPort = workerPort;
      workerPort = null;
      lastPort?.disconnect();
      advice?.setScope(next);
      journal?.setScope(next);
      if (!next || !config || next.account !== config.account || next.pdaIndex !== config.pdaIndex) previousPda = null;
      if (!previousPda || next?.subaccount !== config?.subaccount) previousPosition = pendingWitness = null;
      version++;
      editVersion++;
      config = evidence = null;
      editingRules = false;
      track.hidden = false;
      onDaily?.(null);
      onNotice?.('');
      planStatus.textContent = '';
      busy = false;
      clearInterval(timer);
      disable.hidden = true;
      consent.hidden = apply.hidden = false;
      scene.hidden = true;
      header.textContent = tr('休止ルール', 'Order safeguards');
      status.textContent = formError.textContent = '';
      showFreshness(null);
      lastReason = '';
    }
    function paint() {
      if (!config || !active()) return;
      timing?.tick();
      showFreshness(evidence?.freshness);
      advice?.update();
      const now = Date.now();
      if (!config.dailyOnly && !config.dailyLimit && !config.lossThreshold) {
        onNotice?.('');
        scene.hidden = true;
        header.textContent = tr('休止ルール · 条件なし', 'Order safeguards · No rules');
        status.textContent = tr('保存した条件は両方とも無効です。注文操作は通過します。', 'Both saved rules are off. Orders can proceed.');
        return;
      }
      const daily = evidence?.daily;
      const validUntil = Math.min(daily?.validUntil ?? evidence?.validUntil, daily?.end);
      const scoped = daily && (venue === 'bulk' || daily.basis === 'posted-cashflows') &&
        (daily.venue == null ? venue === 'bulk' : daily.venue === venue && daily.account === config.account &&
          daily.pdaIndex === config.pdaIndex && daily.subaccount === config.subaccount);
      const current = scoped && daily.timeZone === config.timeZone && Number.isSafeInteger(validUntil) &&
        Number.isSafeInteger(daily.start) && Number.isSafeInteger(daily.end) && Number.isSafeInteger(daily.asOf) &&
        daily.start <= daily.asOf && daily.asOf <= now && now < validUntil;
      const verified = !editingRules && current && daily.status === 'verified' &&
        typeof daily.net === 'string' && globalThis.PerpAtlasOrderDecision.decimal(daily.net) != null;
      const reason = editingRules
        ? tr('変更を反映するまで、休止判定は変更前の条件を使い、自動試算を保留します。',
          'Until you apply the changes, safeguards use the previous settings and automatic estimates are on hold.')
        : (daily?.status === 'unknown' && daily.reason) || lastReason || tr('当日損益を確認中です。', 'Checking today’s P&L.');
      onDaily?.(verified ? { ...daily, validUntil, account:config.account, accountGeneration:config.accountGeneration }
        : { status:'unknown', account:config.account, pdaIndex:config.pdaIndex, subaccount:config.subaccount, timeZone:config.timeZone, reason });
      if (config.dailyOnly) {
        onNotice?.('');
        scene.hidden = true;
        header.textContent = tr('当日損益 · 自動取得のみ', 'Daily P&L · Tracking only');
        status.textContent = tr('休止ルールは無効です。注文操作は通過します。', 'Safeguards are off. Orders can proceed.');
        return;
      }
      // A recent observation can warrant a reminder on the simulator even
      // when the route is observation-only. Never use it to stop an order.
      const reached = evidence?.rules.some(rule => rule.status === 'active' && rule.until > now);
      const reminder = tr('休止条件に達しました。注文は自動で止まりません。',
        'A pause threshold was reached. Orders are not blocked automatically.');
      if (!evidence || now >= evidence.validUntil) {
        const observed = evidence?.freshness?.reason === 'unmeasured_policy' && now < evidence.observationValidUntil;
        onNotice?.(observed && reached ? reminder : '');
        scene.hidden = true;
        header.textContent = tr('休止ルール · 根拠を確認中', 'Order safeguards · Checking data');
        const reason = evidence?.freshness?.reason || (evidence?.freshness ? 'expired' : null);
        status.textContent = lastReason || (freshnessReasons[reason] && freshnessReasons[reason] + tr(' 注文は通過します。', ' Orders can proceed.')) ||
          tr('取引所の最新状態を確認中です。注文操作は通過します。', 'Checking the latest exchange data. Orders can proceed.');
        return;
      }
      const data = getOrder(), scope = data?.input && ticket(venue, data.input);
      const checks = ticketButtons(venue, scope)
        .map(button => decision(venue, config, evidence, data, button, now, true)).filter(Boolean);
      const rules = evidence.rules.map((rule) => {
        if (rule.status === 'active' && rule.until > now) {
          const until = new Intl.DateTimeFormat(tr('ja-JP', 'en-US'), {timeZone:config.timeZone, month:'numeric',
            day:'numeric', hour:'2-digit', minute:'2-digit', second:'2-digit'}).format(rule.until);
          const remaining = Math.ceil((rule.until - now) / 60000);
          return rule.label + tr('：' + until + ' ' + config.timeZone + ' まで（残り' + remaining + '分）',
            ' · Until ' + until + ' ' + config.timeZone + ' (' + remaining + ' min left)');
        }
        return rule.label + (rule.status === 'unknown' ? tr('：判定保留', ' · Unverified') : tr('：待機なし', ' · No pause'));
      });
      const paused = checks.filter(result => result.decision === 'pause');
      const passing = !checks.some(result => result.decision !== 'unknown' && !['close','reduce'].includes(result.purpose));
      const oneSide = venue === 'bulk' && paused.length === 1;
      const label = passing ? tr('注文は通過', 'Orders can proceed')
        : oneSide ? (paused[0].side === 'long' ? tr('買いのみ休止', 'Buy paused only') : tr('売りのみ休止', 'Sell paused only'))
        : paused.length ? tr('待機条件に到達', 'Pause triggered') : tr('有効', 'Enabled');
      scene.hidden = !scenery.checked || !paused.length;
      header.textContent = tr('休止ルール', 'Order safeguards') + ' · ' + label + (config.ruleVersion ? ' · v' + config.ruleVersion : '');
      onNotice?.(paused.length ? header.textContent : reached && passing ? reminder : '');
      let scopeNote = '';
      if (passing) scopeNote = venue === 'pacifica' ? pacificaRoute : checks[0]?.reason || tr('対象口座での' + symbol + 'の新規・増玉を確認できません。この注文操作は通過します。',
        'Could not verify an eligible ' + symbol + ' entry or increase for this account. This order can proceed.');
      const selected = config.account.slice(0, 5) + '…' + config.account.slice(-5) +
        (venue === 'phoenix' ? ' / PDA ' + config.pdaIndex + ' / sub ' + config.subaccount : '');
      status.textContent = [lastReason, selected, ...rules, evidence.coverage, scopeNote].filter(Boolean).join(tr(' ｜ ', ' | '));
    }
    function workerDisconnected(port) {
      if (port !== workerPort) return;
      workerPort = null;
      discardObservation('disconnected');
      lastReason = tr('拡張の接続が切れました。再確認まで注文は通過します。',
        'The extension disconnected. Orders can proceed until the next check.');
      paint();
    }
    function observeWorker() {
      if (workerPort) return;
      const port = chrome.runtime.connect({name:'perp-atlas-guard'});
      workerPort = port;
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        workerDisconnected(port);
      });
      port.onMessage.addListener(message => {
        if (port === workerPort && message?.type === 'guard-peer-action') {
          discardObservation('peer_change');
          paint();
        }
      });
    }
    async function refresh() {
      if (navigator.onLine === false || !config || !(config.dailyOnly || config.dailyLimit || config.lossThreshold) || busy || !active() || Date.now() < nextRead) return;
      const seq = version;
      busy = true;
      nextRead = Date.now() + 4000;
      const measure = timing?.begin();
      try {
        observeWorker();
        const result = await chrome.runtime.sendMessage({ type:'live-guard', path:location.pathname, ...config, symbol,
          ...(advice?.observing() && {observeAdvice:true}), ...(previousPda && {previousPda}), ...(previousPosition && {previousPosition}) });
        if (seq !== version) return;
        if (settings && !config.dailyOnly && result?.settingsChanged) { settings.follow(result.record); return; }
        if (!result?.ok || result.account !== config.account || (result.symbol ?? 'SOL') !== symbol || !Array.isArray(result.rules) ||
            (settings && !config.dailyOnly && result.ruleRevision !== config.ruleRevision))
          throw Error(result?.error || tr('休止ルールの根拠を取得できません。', 'Could not load data for the safeguards.'));
        if (['pdaIndex','subaccount'].some(key =>
          (result.freshness || key in result || config[key]) && result[key] !== config[key])) {
          measure?.(null,'scope_mismatch');
          advice?.revoke();
          evidence = null;
          lastReason = tr('口座の範囲が異なるため注文操作は通過します。','The account scope changed. Orders can proceed.');
          return;
        }
        if (venue === 'phoenix' && !config.dailyOnly) {
          const point = result.pdaCoordinate;
          if (previousPda && (!validCoordinate(point) || chainOrder(point,previousPda) < 0 ||
              (previousPda.conflicted && !chainOrder(point,previousPda) && !point.conflicted))) {
            measure?.(null,'source_regressed');
            evidence = null;
            return;
          }
          if (validCoordinate(point)) previousPda = point;
          if (result.positionVersion) {
            // The venue-wide notice only carries an opaque receipt. A new
            // worker cannot substitute a different balance at the same slot.
            if (pendingWitness && !chainOrder(result.positionVersion,pendingWitness) &&
                result.positionVersion.witness !== pendingWitness.witness) {
              measure?.(null,'state_changed');
              evidence = null;
              return;
            }
            pendingWitness = null;
            if (previousPosition?.conflicted && !chainOrder(result.positionVersion,previousPosition)) {
              measure?.(null,'state_changed');
              evidence = null;
              return;
            }
            previousPosition = result.positionVersion;
          }
        }
        measure?.(result);
        evidence = result;
        // The history cutoff can precede the next position poll on any venue.
        // Only shorten the interval for a still-valid response. Failed or
        // already expired reads retain their normal retry delay.
        const until = config.dailyOnly ? result.daily?.validUntil : result.validUntil;
        if (Number.isSafeInteger(until) && until > Date.now())
          nextRead = config.dailyOnly ? until : Math.min(nextRead, until);
        lastReason = '';
      } catch (error) {
        if (seq !== version) return;
        measure?.(null);
        evidence = null;
        lastReason = error.message + tr(' 注文操作は通過します。', ' Orders can proceed.');
        nextRead = Date.now() + 30000;
      } finally {
        if (seq === version) { busy = false; paint(); }
      }
    }
    function getScope() {
      if (!validPublicKey(account.value.trim()) ||
          [pda,sub].some(input => input && (!Number.isInteger(input.valueAsNumber) || input.valueAsNumber < 0 || input.valueAsNumber > 255)))
        throw Error(tr('公開アドレスと0〜255のサブ口座番号を確認してください。', 'Check the public address and any account indices (0–255).'));
      return {account:account.value.trim(), pdaIndex:pda?.valueAsNumber ?? 0, subaccount:sub?.valueAsNumber ?? 0};
    }
    function timeZone() {
      const name = zone.value.trim();
      try { new Intl.DateTimeFormat('ja-JP', {timeZone:name}); }
      catch { throw Error(tr('日付を区切るタイムゾーンを確認してください。', 'Check the time zone for daily limits.')); }
      return name;
    }
    function readForm(allowDisabled) {
      const selected = getScope();
      if (!allowDisabled && !(daily.value || loss.value)) throw Error(tr('使用する損失条件を入力してください。', 'Enter at least one loss threshold.'));
      if ([daily, loss].some(input => input.validity.badInput || (input.value && (!/^\d{1,32}(?:\.\d{1,18})?$/.test(input.value) || Number(input.value) <= 0))) ||
          (loss.value && (!Number.isInteger(minutes.valueAsNumber) || minutes.valueAsNumber < 1 || minutes.valueAsNumber > 1440)))
        throw Error(tr('正の損失額と1〜1440分の待機時間を指定してください。', 'Enter a positive loss amount and a pause of 1–1,440 minutes.'));
      return {...selected, dailyLimit:daily.value, lossThreshold:loss.value,
        ...(basisSelect.value && daily.value && {dailyBasis:basisSelect.value}),
        cooldownMs:loss.value ? Number(minutes.value) * 60000 : 0, timeZone:timeZone()};
    }
    function setForm(c) {
      editVersion++;
      formError.textContent = '';
      if (config?.dailyOnly) clear();
      account.value = c.account;
      if (pda) pda.value = c.pdaIndex;
      if (sub) sub.value = c.subaccount;
      basisSelect.value = c.dailyBasis ?? priorBasis;
      showBasis();
      daily.value = c.dailyLimit;
      loss.value = c.lossThreshold;
      minutes.value = c.cooldownMs ? c.cooldownMs / 60000 : 30;
      zone.value = c.timeZone;
    }
    function activate(c) {
      clear(c);
      config = c;
      timing?.configure(!c.dailyOnly && Boolean(c.dailyLimit || c.lossThreshold));
      nextRead = 0;
      consent.hidden = apply.hidden = !c.dailyOnly;
      track.hidden = Boolean(c.dailyOnly || c.dailyLimit || c.lossThreshold);
      disable.hidden = false;
      timer = setInterval(() => { paint(); void refresh(); }, 1000);
      paint();
      void refresh();
    }
    const settings = globalThis.PerpAtlasGuardSettings?.mount({venue, fields, active, signal:signal.signal,
      getScope, readForm, setForm, getActive:() => config, sync:activate, clear});
    track.addEventListener('click', async event => {
      if (!event.isTrusted || !active() || track.hidden) return;
      const seq = ++editVersion;
      try {
        const next = {...getScope(), timeZone:timeZone(), dailyOnly:true, dailyLimit:'', lossThreshold:'', cooldownMs:0};
        if (settings) {
          const reply = await chrome.runtime.sendMessage({type:'live-guard-settings', path:location.pathname, operation:'read', ...next});
          if (!reply?.ok) throw Error(reply?.error);
          next.accountGeneration = reply.accountGeneration;
        }
        if (seq === editVersion && !signal.signal.aborted && active()) activate(next);
      } catch (error) { formError.textContent = error.message; }
    }, {signal:signal.signal});
    apply.addEventListener('click', async event => {
      if (!event.isTrusted || !active()) return;
      const seq = ++editVersion;
      formError.textContent = '';
      try {
        const draft = readForm(false);
        const ready = settings ? await settings.prepare(draft) : draft;
        if (seq === editVersion && !signal.signal.aborted && active()) activate(ready);
      } catch (error) { if (seq === editVersion) formError.textContent = error.message; }
    }, {signal:signal.signal});
    disable.addEventListener('click', event => {
      if (!event.isTrusted) return;
      clear();
      status.textContent = tr('このタブの自動取得と休止ルールを解除しました。', 'Tracking and safeguards disabled in this tab.');
    }, {signal:signal.signal});
    fields.addEventListener('input',event => {
      if (event.target === scenery) return paint();
      editVersion++;
      formError.textContent = '';
      if (!config) return;
      if ([account,pda,sub].includes(event.target) || (config.dailyOnly && event.target === zone)) {
        clear(null,'scope_changed');
        status.textContent = tr('入力した条件で自動取得または休止ルールを有効にしてください。', 'Start tracking or enable safeguards with these settings.');
      } else {
        if (!config.dailyOnly) { editingRules = true; paint(); }
        consent.hidden = apply.hidden = false;
        status.textContent = tr('現在の条件で照会中です。変更するには保存または有効化してください。', 'Checks are using the current rules. Save or enable your changes to apply them.');
      }
    }, {signal:signal.signal});
    function discardObservation(reason = 'invalidated') {
      onNotice?.('');
      timing?.mark(reason);
      advice?.revoke();
      version++;
      evidence = null;
      busy = false;
      nextRead = Date.now() + 4000;
      lastReason = tr('注文操作後の口座状態を再確認しています。注文操作は通過します。', 'Rechecking the account after an order action. Orders can proceed.');
    }
    function eraseAccount(erased) {
      settings?.eraseAccount?.(erased);
      timing?.eraseAccount(erased);
      if (config?.account !== erased && account.value.trim() !== erased) return;
      clear();
      account.value = '';
    }
    function notice(message, sender, respond) {
      if (message?.type === 'guard-journal-invalidated' && message.venue === venue) {
        if (config && message.accounts?.includes(config.account)) {
          discardObservation('history_changed');
          lastReason = tr('履歴の更新後に口座状態を再確認します。注文操作は通過します。',
            'Rechecking the account after a history update. Orders can proceed.');
          paint();
        }
        respond?.({ invalidated: true });
        return;
      }
      if (venue === 'phoenix' && message?.venue === venue && validCoordinate(message.pdaCoordinate)) {
        if (!config || message.account !== config.account || message.pdaIndex !== config.pdaIndex) return;
        const point = message.pdaCoordinate;
        if (previousPda && (chainOrder(point,previousPda) < 0 ||
            (previousPda.conflicted && !chainOrder(point,previousPda) && !point.conflicted))) return;
        previousPda = point;
        const sameMarket = message.symbol === symbol && message.subaccount === config.subaccount;
        if (sameMarket && message.witness && (!pendingWitness || chainOrder(point,pendingWitness) > 0))
          pendingWitness = {...point,witness:message.witness};
        if (sameMarket && message.conflicted) previousPosition = {...point,position:null,step:null,conflicted:true};
        // Retire the older balance at once. Keep the current request alive so
        // its scoped response can carry the exact balance through a worker restart.
        if (message.pdaConflicted || !evidence?.positionVersion || chainOrder(evidence.positionVersion,point) < 0 ||
            (sameMarket && message.positionsChanged)) {
          timing?.mark('state_changed');
          evidence = null;
          paint();
        }
        return;
      }
      if (message?.venue === venue && config && message.type === 'guard-invalidated' &&
          ['account','pdaIndex','subaccount'].every(k => config[k] === message[k])) {
        discardObservation(message.positionsChanged ? 'state_changed' : 'peer_change');
        if (message.positionsChanged)
          lastReason = tr('口座の変化を検知したため再確認しています。注文操作は通過します。',
            'Rechecking after an account change. Orders can proceed.');
        paint();
      }
    }
    const messages = chrome.runtime.onMessage;
    messages?.addListener(notice);
    signal.signal.addEventListener('abort', () => messages?.removeListener?.(notice), {once:true});
    window.addEventListener('offline', () => {
      if (!config) return;
      discardObservation('offline');
      lastReason = tr('切断中です。再接続後に口座状態を確認します。', 'Offline. Account state will be checked after reconnection.');
      nextRead = Infinity;
      paint();
    }, {signal:signal.signal});
    window.addEventListener('online', () => {
      if (!config) return;
      // Expire the shared account history as well as the tab's observation.
      invalidateAfterAction('online');
    }, {signal:signal.signal});
    document.addEventListener('visibilitychange', () => {
      // Background tabs can suspend timers across midnight.
      if (!document.hidden) { paint(); void refresh(); }
    }, {signal:signal.signal});
    // A frozen document can miss worker notices, including a different tab's
    // cancellation. A response issued before suspension must never revive it.
    document.addEventListener('freeze', event => {
      if (!event.isTrusted || !config) return;
      discardObservation('suspended');
      nextRead = Infinity;
    }, {signal:signal.signal});
    document.addEventListener('resume', event => {
      if (!event.isTrusted || !config) return;
      invalidateAfterAction('resumed');
      lastReason = tr('タブの再開後に口座状態を再確認します。注文操作は通過します。',
        'Rechecking the account after resuming the tab. Orders can proceed.');
    }, {signal:signal.signal});
    window.addEventListener('pagehide', event => {
      if (event.isTrusted && config) clear();
    }, {signal:signal.signal});
    function invalidateAfterAction(reason) {
      discardObservation(reason);
      const seq = version;
      nextRead = Infinity;
      // A pending observation from before this action must never become usable
      // again. Refresh after the worker drops the account's shared history.
      void chrome.runtime.sendMessage({type:'live-guard-invalidate', path:location.pathname,
        account:config.account, pdaIndex:config.pdaIndex, subaccount:config.subaccount})
        .then(reply => { if (seq === version) nextRead = Date.now() + (reply?.ok ? 4000 : 30000); })
        .catch(() => { if (seq === version) nextRead = Date.now() + 30000; });
      // Let onEntry take the pre-click estimate before clearing its automatic
      // daily amount. The actual guard evidence has already been invalidated.
      queueMicrotask(paint);
    }
    let pendingActivation, enterTarget, lastSave = 0;
    const trackedEvents = {capture:true, signal:signal.signal};
    window.addEventListener('keydown', event => {
      enterTarget = null;
      if (!config || config.dailyOnly || !active() || location.pathname !== configPath ||
          !event.isTrusted || event.key !== 'Enter' || event.isComposing) return;
      const target = event.composedPath()[0], scope = ticket(venue, getOrder()?.input);
      if (!scope?.contains(target) && !target?.closest?.(dialogSelector) &&
          !globalThis.PerpAtlasAccountSnapshot?.nativeAction?.(venue,event)) return;
      const key = enterTarget = {target};
      setTimeout(() => { if (enterTarget === key) enterTarget = null; }, 0);
    }, trackedEvents);

    // An edit followed by an undo must not resurrect an old suggestion.
    for (const type of ['input','change']) window.addEventListener(type,()=>{
      advice?.revoke();
    },{capture:true,signal:signal.signal});
    function capture(event) {
      if (!active() || location.pathname !== configPath) return;
      if (!(config?.dailyOnly || config?.dailyLimit || config?.lossThreshold)) {
        const button = event.composedPath()[0]?.closest?.('button');
        if (!nativeActionsObserved && event.cancelable && event.type === 'click' && event.isTrusted && isCancellation(button))
          void chrome.runtime.sendMessage({type:'live-guard-invalidate', path:location.pathname}).catch(() => {});
        return;
      }
      const data = getOrder(), scope = ticket(venue, data?.input);
      const target = event.composedPath()[0];
      const native = globalThis.PerpAtlasAccountSnapshot?.nativeAction?.(venue,event);
      if (event.type === 'submit') {
        // All five supported routes dispatch their button handler on click.
        // A following native submit is the same activation. A standalone
        // submit has no established final handler or account mapping.
        const linked = scope && target instanceof HTMLFormElement && (target === data.input.form || scope.contains(target));
        if (event.isTrusted && (native || linked)) {
          const follow = pendingActivation?.form === target && pendingActivation.button === event.submitter;
          timing?.action(native ?? 'ticket',follow ? 'submit-after-click' : 'submit');
          const invalidated = follow && pendingActivation.invalidated;
          if (follow) pendingActivation = null;
          if (!invalidated) {
            if (!config.dailyOnly)
              planStatus.textContent = tr('確定経路を確認できないためフォーム送信を通過させました。', 'Allowed a form submission with an unverified confirmation route.');
            invalidateAfterAction();
          }
        }
        return;
      }
      const button = target?.closest?.('button') ?? target?.closest?.('[role="button"],input[type="submit"]');
      if (!button) return;
      const keyboard = event.isTrusted && event.detail === 0 &&
        (enterTarget?.target === button || (enterTarget?.target === data?.input && button.form && data?.input && button.form === data.input.form));
      enterTarget = null;
      const activation = event.isTrusted && button.form && (native || scope?.contains(button)) ?
        {button, form:button.form, invalidated:false} : null;
      if (activation) {
        pendingActivation = activation;
        setTimeout(() => { if (pendingActivation === activation) pendingActivation = null; }, 0);
      }
      function invalidateClick() {
        invalidateAfterAction();
        // Only deduplicate the submit if this click actually expired the
        // observation. An unknown submitter may be ignored until submit.
        if (activation) activation.invalidated = true;
      }
      const markedOpener = scope?.contains(button) && !button.closest(dialogSelector) && dialogAction(button);
      if (event.isTrusted && (native || markedOpener))
        timing?.action(markedOpener ? 'dialog_opener' : native,keyboard ? 'enter-click' : 'click');
      // Invalidate locally before a portal or replacement handler runs. The
      // document listener also notifies other tabs, but its reply can arrive
      // after a second activation in this tab.
      if (native && native !== 'ticket') {
        if (!config.dailyOnly)
          planStatus.textContent = tr('決済・取消・変更・確認の操作は通過しました。口座状態を再確認します。',
            'Allowed a close, cancel, change or confirmation. Rechecking the account.');
        invalidateClick();
        return;
      }
      if (dialogAction(button) || (scope?.contains(button) && modalOpen())) {
        if (!config.dailyOnly && (scope?.contains(button) || button.closest(dialogSelector)))
          planStatus.textContent = tr('確認画面の経路は未確認のため通過しました。', 'Allowed an unverified confirmation dialog action.');
        return;
      }
      if (!event.cancelable || event.defaultPrevented) {
        if (!config.dailyOnly && scope?.contains(button) && mayChangeAccount(venue, config, data, button))
          planStatus.textContent = tr('このボタンの確定操作を判定できないため通過しました。', 'Allowed an order button action that could not be evaluated.');
        return;
      }
      if (config.dailyOnly) {
        if (event.isTrusted && mayChangeAccount(venue, config, data, button)) invalidateClick();
        return;
      }
      const clickedAt = Date.now();
      const result = decision(venue, config, evidence, data, button, clickedAt);
      const observed = result && evidence;
      let extraPause=false;
      if (advice?.hasReview() && event.isTrusted && !event.defaultPrevented && !editingRules) {
        try {
          const observed = adviceOrder(data);
          const candidate = result ?? (observed && decision(venue,config,evidence,observed,button,clickedAt,true,true));
          if (candidate && observed?.side === candidate.side) {
            const stop = advice.evaluate({venue,symbol,config,evidence,data:observed,result:candidate},clickedAt);
            extraPause = !!result && stop === true;
          }
          else advice?.revoke();
        }
        catch { /* An unavailable suggestion cannot override an existing rule. */ }
      }
      if (result?.decision !== 'pause' && !extraPause) {
        const changes = event.isTrusted && (result || mayChangeAccount(venue, config, data, button));
        // A native button activation can still be cancelled by the venue or
        // wallet. Preserve the action separately from its optional estimate.
        if (result && onEntry && event.isTrusted) {
          // A BULK receipt can corroborate an exposure-increasing click later.
          const observeReceipt = venue === 'bulk' && result.receiptChannel &&
            ['open','increase','reverse'].includes(result.purpose);
          const seq = ++lastSave, owner = config;
          const current = () => seq === lastSave && config === owner && !signal.signal.aborted;
          let pending;
          try {
            pending = onEntry({...config, symbol, eventId:crypto.randomUUID(), clickedAt, side:result.side, unit:data.unit,
              value:data.value, rawQuantity:data.rawValue, displayedQuantity:data.displayedSize, purpose:result.purpose, orderType:result.orderType,
              clickLedger:observeReceipt ? observed.guardLedger : null,
              confirmation:{route:venue + '.order-button.v1', activation:keyboard ? 'enter-click' : 'click',
                decision:result.decision, observedAt:observed?.observedAt ?? null}}, result.receiptChannel, completedActivation(button));
          } catch {
            invalidateClick();
            planStatus.textContent = tr('注文ボタン操作を保存できませんでした。', 'Could not save the order click.');
            return;
          }
          invalidateClick();
          void Promise.resolve(pending).then((saved) => {
            if (current() && saved?.openedConfirmation) {
              planStatus.textContent = tr('確認画面を開きました。最終確定は未確認です。', 'Opened a confirmation dialog. Its final submission route is unverified.');
              return;
            }
            if (current()) planStatus.textContent = saved
              ? (saved.estimated === false ? tr('注文ボタン操作を試算なしで保存しました。実約定は未照合です。', 'Saved the order click without an estimate. Fills have not been verified.')
                : tr('注文ボタン操作時の試算を保存しました。実約定は未照合です。', 'Saved the estimate at the time of the order click. Fills have not been verified.'))
              : tr('注文ボタン操作を保存できませんでした。', 'Could not save the order click.');
          }).catch(() => { if (current()) planStatus.textContent = tr('注文ボタン操作を保存できませんでした。', 'Could not save the order click.'); });
        } else if (changes) invalidateClick();
        if (!result && changes)
          planStatus.textContent = venue === 'pacifica' ? pacificaRoute : tr('口座・注文・経路を照合できないため通過しました。', 'Allowed an order with an unverified account, ticket or route.');
        return;
      }
      // Chrome can mark the port disconnected before its onDisconnect task
      // runs in this document. Check the same port synchronously at capture.
      try { workerPort.postMessage({type:'guard-observation'}); }
      catch {
        workerDisconnected(workerPort);
        return;
      }
      const recordPause = event.isTrusted && event.type === 'click' && !event.defaultPrevented;
      event.preventDefault();
      event.stopImmediatePropagation();
      lastReason = extraPause && result.decision !== 'pause'
        ? tr('AIが休止ルールの確認を提案したため、本人が許可した追加休止を適用しました。',
          'The AI suggested reviewing your rules. Your optional extra pause applied.')
        : tr('この注文には新規建玉が含まれるため、このタブで確定を一時停止しました。', 'Confirmation paused in this tab because this order adds exposure.');
      details.open = true;
      paint();
      onPause?.(details);
      if (recordPause && event.defaultPrevented && result.decision === 'pause') void journal?.pause(config, data, result, evidence, clickedAt);
    }
    const configPath = location.pathname;
    for (const type of ['click','submit']) window.addEventListener(type,capture,trackedEvents);
    return {
      eraseAccount,
      show() {
        details.open = true;
        details.scrollIntoView({ block:'nearest' });
        account.focus({ preventScroll:true });
      },
      destroy() { clear(); signal.abort(); details.remove(); }
    };
  }
  globalThis.PerpAtlasGuard = Object.freeze({ mount, pacificaAccount, matchesEntry });
})();
