// One manual review per selection. The panel and the journal use the same
// controls, but each instance belongs to exactly one history source.
(() => {
  const { tr } = globalThis.PerpAtlasI18n;
  const { summarize, limit } = globalThis.PerpAtlasTradeTrends;
  const element = (tag, text = '', className = '') => Object.assign(document.createElement(tag), {textContent:text, className});
  const note = text => element('p', text, 'note');
  const date = time => new Date(time).toISOString().slice(0, 16).replace('T', ' ');
  function button(text, css, click) {
    const node = element('button', text, css);
    node.type = 'button';
    node.onclick = event => { if (event.isTrusted && node.isConnected && !node.disabled) click(); };
    return node;
  }

  function realizedSummary(stats) {
    const {wins, losses, flat} = stats.total;
    const known = wins + losses + flat;
    const exits = stats.close.count + stats.reduce.count;
    const scope = stats.reduce.count ? tr('決済・縮小', 'Closes and reductions') : tr('決済', 'Closes');
    return tr(
      scope + exits + '件中' + known + '件で実現損益を確認。利益' + wins + '件・損失' + losses + '件・損益ゼロ' + flat + '件。',
      scope + ' with displayed realized P&L · ' + known + '/' + exits + ' · ' + wins + ' positive, ' +
        losses + ' negative, ' + flat + ' flat.');
  }

  function breakdown({stats, points}, context, wallOffset) {
    const details = element('details');
    const {wins, losses, flat} = stats.total;
    const known = wins + losses + flat;
    const stamp = point => date(point.time + (wallOffset ?? 0));
    details.append(element('summary', tr('集計の内訳と対象期間', 'Counts and date range')),
      note(stamp(points.at(-1)) + ' – ' + stamp(points[0]) + (wallOffset == null ? ' UTC' : ' BULK')));
    const rows = [
      ['long', 'ロング', 'Long'], ['short', 'ショート', 'Short'],
      ['open', '新規', 'Open'], ['add', '増玉', 'Add'], ['reduce', '縮小', 'Reduce'], ['close', '決済', 'Close'],
      ['older', '前半', 'First half'], ['newer', '後半', 'Second half'],
      ['under15m', '保有15分未満', 'Held under 15 min'], ['from15mTo1h', '15分〜1時間未満', '15 min to under 1 hr'],
      ['atLeast1h', '保有1時間以上', 'Held 1 hr or longer'],
      ['within5m', '同一銘柄で5分以内に続いた取引', 'Same market within 5 min'],
      ['sameSide', '同一銘柄で同じ方向が続いた取引', 'Same market and side as previous'],
    ];
    if (stats.basis === 'realized') {
      details.append(note(tr('画面に表示された実現損益を約定ごとに集計。新規・増玉は勝敗に含めません。',
        'Counts use displayed realized P&L per fill. Opens and additions are excluded from outcomes.')));
    } else if (known) {
      const basis = stats.basis === 'gross' ? tr('費用前損益', 'Gross P&L') :
        stats.basis === 'net' ? tr('純損益', 'Net P&L') : tr('取引純損益', 'Trade net P&L');
      details.append(note(tr(basis + 'を確認できた' + known + '件で勝敗を集計。', 'Outcomes use ' + basis + ' for ' + known + ' records.')));
    } else details.append(note(tr('勝敗は集計に含めていません。', 'No outcomes were included.')));
    for (const [key, ja, en] of rows) {
      const {count, wins, losses, flat} = stats[key];
      if (!count) continue;
      const line = element('div', tr(ja, en), 'trend-pair');
      const result = wins + losses + flat ? tr(' · ' + wins + '勝 ' + losses + '敗 ' + flat + '分',
        ' · ' + wins + 'W ' + losses + 'L ' + flat + ' even') : '';
      line.append(element('b', tr(count + '件', String(count)) + result));
      details.append(line);
    }
    if (context) {
      details.append(note(tr(
        'CoinGeckoの値動きは約定中の5分間を除き、前後それぞれ約1時間で比較。前24時間に関連記事があった取引は' +
          context.priorNews + '件、後24時間は' + context.laterNews + '件です。',
        'CoinGecko compares roughly one hour on each side, excluding the fill’s five-minute bar. Related news was found for ' +
          context.priorNews + ' trades in the prior 24 hours and ' + context.laterNews + ' in the next 24 hours.')));
      for (const [moves, label] of [[context.entries, tr('新規・増玉', 'Open or add')], [context.exits, tr('縮小・決済', 'Reduce or close')]]) {
        for (const [before, continued, reversed] of [
          [tr('直前は順行', 'with the move'), moves.alignedLaterFavorable, moves.alignedLaterAdverse],
          [tr('直前は逆行', 'against the move'), moves.opposedLaterAdverse, moves.opposedLaterFavorable],
        ]) {
          if (!continued && !reversed) continue;
          const line = element('div', label + ' · ' + before, 'trend-pair');
          line.append(element('b', tr('継続 ' + continued + '件 · 反転 ' + reversed + '件',
            continued + ' continued · ' + reversed + ' reversed')));
          details.append(line);
        }
      }
    }
    return details;
  }

  function create({valid, settings} = {}) {
    const node = element('section', '', 'trade-trends');
    node.setAttribute('aria-label', tr('取引の傾向分析', 'Trade trends'));
    let key, port, timer;
    function stop() {
      clearTimeout(timer);
      node.removeAttribute('aria-busy');
      const previous = port;
      port = null;
      previous?.disconnect();
    }
    function dispose() {
      stop();
      key = null;
      node.replaceChildren();
      node.hidden = true;
    }
    function update({rows, source, scope, venue, sample}) {
      // The account scope and sample can change without a navigation.
      // Rechecking identical rows must keep the prose, disclosure and focus.
      const clocks = source === 'screen' && venue === 'bulk'
        ? rows.filter(row => row.time == null && row.bulkClock?.times?.length > 1) : [];
      const candidates = [];
      let wall;
      if (clocks.length) {
        // A constant UTC/local offset preserves order, spacing and all
        // outcome counts. Use the displayed clock alone, never a guessed
        // instant for news or prices. Mixed clocks and DST folds need a choice.
        const [utc, local] = clocks[0].bulkClock.times;
        const uniform = !rows.some(row => row.time != null) && clocks.every(({bulkClock:{times}}) =>
          times.length === 2 && times[0] - times[1] === utc - local);
        for (const [index, zone] of ['UTC', Intl.DateTimeFormat().resolvedOptions().timeZone].entries()) {
          // A repeated local hour has two interpretations. Do not guess.
          const resolved = rows.map(row => {
            const times = row.bulkClock?.times;
            return row.time != null || !times || (index && times.length !== 2) ? row : {...row, time:times[index]};
          });
          const choice = summarize(resolved, {source});
          if (choice?.points.length >= 2) {
            candidates.push({zone, choice});
            if (uniform && choice.points.length === clocks.length)
              wall = { choice, offset:index ? utc - local : 0 };
          }
        }
      }
      const current = sample ?? (rows && summarize(rows, {source}));
      const next = JSON.stringify([scope, current, candidates, wall?.offset]);
      if (next === key) {
        node.hidden = !node.childElementCount;
        return;
      }
      dispose();
      key = next;
      node.hidden = !current && !candidates.length;
      if (node.hidden) return;
      let historyView;
      if (wall) render(wall.choice, null, wall.offset);
      else if (candidates.length) chooseZone();
      else if (current.points.length < 2) {
        node.append(note(tr('日時のある取引が2件以上で傾向を分析できます。', 'Trend analysis needs at least two dated trades.')));
      } else render(current);

      function chooseZone() {
        node.replaceChildren();
        node.append(note(tr('BULKの表示時刻に合うタイムゾーンを選んでください。', 'Choose the time zone shown on BULK.')));
        for (const {zone, choice} of candidates) node.append(button(tr(zone + ' · ' + choice.points.length + '件をAIで分析',
          'Analyze ' + choice.points.length + ' trades · ' + zone), 'trend-run', () => {
          const start = render(choice, zone);
          node.querySelector('.trend-run').focus();
          start();
        }));
        if (historyView) node.append(button(tr('履歴のみの分析に戻る', 'Back to history only'), 'trend-zone', () => {
          node.replaceChildren(...historyView);
          node.querySelector('.trend-zone').focus();
        }));
        node.append(note(tr('AIには方向・勝敗・市況などの集計のみを送信します。', 'AI receives aggregate counts of sides, outcomes and market context only.')));
      }

      function render(selected, zone, wallOffset) {
        const {stats, points} = selected;
        const historyOnly = wallOffset != null;
        const n = points.length;
        const available = tr('直近' + n + '件', 'Last ' + n + ' trades');
        const controls = element('div', '', 'trend-controls');
        const run = button(tr(available + 'をAIで分析', 'Analyze last ' + n + ' with AI'), 'trend-run', () => start());
        const toggle = button('', 'trend-toggle', () => expand(body.hidden));
        toggle.hidden = true;
        const changeZone = button(historyOnly ? tr('市況も含める', 'Include market data') :
          tr('時刻を変更', 'Change time zone'), 'trend-zone', () => {
          chooseZone();
          node.querySelector('.trend-run').focus();
        });
        changeZone.hidden = !candidates.length;
        controls.append(toggle, run, changeZone);
        const help = note((n < limit ? tr('最大50件。', 'Up to 50 trades. ') : '') + (historyOnly
          ? tr('BULKの表示時刻を使い、取引履歴の集計のみをAIに送信します。', 'AI receives only aggregate trade counts based on the BULK display clock.')
          : stats.basis === 'none'
          ? tr('方向・取引区分・市況などの集計のみをAIに送信します。', 'AI receives aggregate side, action and market counts only.')
          : tr('勝敗・方向・市況などの集計のみをAIに送信します。', 'AI receives aggregate outcome, side and market counts only.')));
        const status = element('p', '', 'trend-status');
        status.setAttribute('role', 'status');
        const body = element('div', '', 'trend-result');
        body.hidden = true;
        node.replaceChildren(controls, help, status, body);
        if (historyOnly) historyView = [...node.childNodes];

        function expand(open) {
          toggle.hidden = false;
          toggle.setAttribute('aria-expanded', String(open));
          toggle.textContent = tr(available + 'の講評を' + (open ? '閉じる' : '見る'),
            (open ? 'Hide' : 'Show') + ' review · ' + available);
          body.hidden = !open;
          run.hidden = !open;
        }
        function finish(error, result) {
          stop();
          run.disabled = false;
          changeZone.disabled = false;
          if (error) {
            status.textContent = error === 'settings' ? tr('AI解説の接続を設定してください。', 'Connect AI explanations first.') :
              globalThis.PerpAtlasFundamentals.errorText(error, 'auto');
            run.textContent = tr('再試行', 'Retry');
            if (settings && ['settings','permission','unauthorized'].includes(error))
              status.append(button(tr('接続設定', 'Connections'), '', settings));
            return;
          }
          status.textContent = '';
          help.hidden = true;
          run.textContent = tr('再分析', 'Analyze again');
          const {output, marketContext} = result;
          const coverage = historyOnly ? tr('取引履歴のみで分析', 'History only') :
            marketContext ? tr('市況・報道と照合 ' + marketContext.covered + '/' + n + '件',
            'Market or news context for ' + marketContext.covered + '/' + n) :
            tr('市況・報道を照合できず、取引履歴のみで分析', 'History only · no matching market data or news');
          body.replaceChildren(element('h4', tr('取引の傾向', 'Trading patterns')));
          if (stats.basis === 'realized') body.append(element('p', realizedSummary(stats)));
          body.append(element('p', output.summary));
          for (const [field, title] of [['strengths', tr('良かった点', 'What worked')],
            ['weaknesses', tr('見直せる点', 'What to improve')], ['next', tr('次回の確認', 'Next time')]]) {
            const section = element('section');
            section.append(element('h4', title), element('p', output[field]));
            body.append(section);
          }
          body.append(note([zone, coverage].filter(Boolean).join(' · ')), breakdown(selected, marketContext, wallOffset));
          expand(true);
          if (node.getRootNode().activeElement === run) toggle.focus({preventScroll:true});
        }
        return start;
        function start() {
          if (port || key !== next || !node.isConnected || valid?.() === false) return;
          node.setAttribute('aria-busy', 'true');
          run.disabled = changeZone.disabled = true;
          status.textContent = historyOnly ? tr('取引履歴から傾向を分析中…', 'Analyzing trading patterns…') :
            tr('約定前後の市況・報道を照合中…', 'Checking market data and news around the trades…');
          try {
            const worker = globalThis.PerpAtlasFundamentals;
            const channel = port = chrome.runtime.connect({name:worker.portName});
            timer = setTimeout(() => finish('source_timeout'), 45_000);
            channel.onDisconnect.addListener(() => { if (port === channel) finish('offline'); });
            channel.onMessage.addListener(message => {
              if (port !== channel) return;
              if (message.op === 'verify') {
                if (!node.isConnected || valid?.() === false || document.hidden ||
                    !node.checkVisibility({visibilityProperty:true, opacityProperty:true}))
                  return finish('expired');
                if (!historyOnly) status.textContent = tr('市況と取引履歴から傾向を分析中…', 'Analyzing the available market data and trading patterns…');
                channel.postMessage({op:'verified', challenge:message.challenge});
              } else if (message.op === 'result') finish(null, message);
              else finish(message.code || 'invalid_output');
            });
            channel.postMessage({op:'trends', locale:globalThis.PerpAtlasI18n.language, stats, points, historyOnly});
          } catch { finish('offline'); }
        }
      }
    }
    dispose();
    return {node, update, dispose};
  }
  globalThis.PerpAtlasTrendUI = Object.freeze({create});
})();
