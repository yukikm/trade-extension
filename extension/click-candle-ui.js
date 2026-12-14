// Isolated-world view. Public prices may appear in selectable text. Render
// imported executions with the panel's private figures, never with raw IDs.
(() => {
  const tr = globalThis.PerpAtlasI18n.tr;
  const change = bar => bar && 100 * (bar.close - bar.open) / bar.open;
  const time = t => new Date(t).toISOString().slice(11, 19);
  const date = t => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
  const range = (start, end) => date(start) + ' – ' +
    (date(start).slice(0, 10) === date(end).slice(0, 10) ? date(end).slice(11) : date(end)) + ' UTC';

  function create({ el, note, button, sideText, number, pct, figure, tone, reviewButton, send, linkedOrder,
    openCandle, replay, amount, venue, symbol = 'SOL', defaultSide = 'long', settings, refresh }) {
    const actions = {
      '新規': tr('新規', 'Open'), '増玉': tr('増玉', 'Add'),
      '部分決済': tr('部分決済', 'Reduce'), '決済': tr('決済', 'Close'),
    };
    const compact = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 7 });
    const usdc = venue === 'pacifica' || venue === 'phoenix';
    const cell = (value, native = false) => {
      const prefix = native && usdc ? '' : '$';
      const td = el('td', '', value > 0 ? prefix + compact.format(value) : '—');
      if (value > 0) td.title = prefix + String(value);
      return td;
    };
    const price = n => Number.isFinite(n) && n > 0 ? '$' + number(n) : '—';
    const row = (label, value) => el('div', 'pair', el('span', '', label), el('b', '', value));
    function moves({perp, spot, oracle}) {
      const area = el('div', 'topline');
      const label = oracle ? tr('オラクル', 'Oracle') : tr('先物', 'Perp');
      for (const [name, bar] of [[label, perp], [tr('現物', 'Spot'), spot]]) {
        if (bar) area.append(el('b', tone(change(bar)), name + ' ' + pct(change(bar))));
      }
      return area;
    }
    function prices({ perp, spot, spotSource, spotError, volumeRatio, volumeRatioLabel, previousClose, oracle }) {
      const basis = oracle ? tr('オラクル', 'Oracle') : tr('先物', 'Perp');
      const table = el('table', 'results',
        el('thead', '', el('tr', '', ...[tr('価格', 'Price'), basis + (usdc ? ' · USDC' : ''), tr('現物', 'Spot')].map(label => el('th', '', label)))));
      const body = el('tbody');
      for (const [key, label] of [['open', tr('始値', 'Open')], ['high', tr('高値', 'High')],
        ['low', tr('安値', 'Low')], ['close', tr('終値', 'Close')]]) {
        body.append(el('tr', '', el('th', '', label), cell(perp[key], true), cell(spot?.[key])));
      }
      table.append(body);
      const result = el('div', 'block', table);
      if (previousClose != null) result.append(note(tr('チャートは前の終値から描画。表は約定足の始値を使用。', 'The chart starts at the previous close. The table uses the first trade.')));
      if (spot) {
        if (usdc) result.append(row(tr('先物と現物の騰落率差', 'Perp minus spot return'),
          pct(change(perp) - change(spot)).replace('%', ' pt')));
        else result.append(row(tr('現物終値との乖離', 'Close vs. spot'), pct(100 * (perp.close - spot.close) / spot.close)));
        result.append(row(tr('現物出来高', 'Spot volume'), amount(spot.volume)),
          row(tr('直前12本の出来高中央値との比', 'Volume vs. median of prior 12 bars'),
            Number.isFinite(volumeRatio) ? volumeRatioLabel + '×' : '—'));
        if (!Number.isFinite(volumeRatio) && !spotError)
          result.append(note(tr('出来高または比較元の中央値を確認できません。', 'Volume or its comparison median is unavailable.')));
      } else if (!spotError) result.append(note(tr('同じ時間帯の現物足が不足しています。', 'Spot candles are missing for this interval.')));
      if (spotError) result.append(note(spotError + tr('「選択足」で再取得できます。', ' Choose Candle to retry.')));
      const pool = spotSource ?? {SOL:'Orca SOL/USDC', BTC:'Orca cbBTC/USDC · Solana', ETH:'Uniswap v3 WETH/USDC · Ethereum'}[symbol] ?? symbol;
      result.append(note(tr('現物はCoinGecko（GeckoTerminal）の' + pool + '。騰落は始値から終値まで。', 'Spot data from CoinGecko (GeckoTerminal) · ' + pool + '. Moves are open to close.')));
      return result;
    }

    function trades(activity, valid) {
      const result = el('div', 'block scenario', el('h3', '', tr('この足での約定（取込履歴）', 'Imported fills in this candle')));
      result.id = 'candle-trades';
      if (activity.closes) result.append(el('div', 'pair',
        el('span', '', tr('決済した建玉の純損益', 'Net on positions closed')), figure(activity.netLabel, activity.net)));
      if (activity.tradeCloses) {
        const verified = activity.tradeCloses + ' / ' + (activity.tradeCloses + activity.tradeGrossOnly);
        result.append(el('div', 'pair', el('span', '', tr('取引純損益 ', 'Trade net P&L ') + verified),
          figure(activity.tradeNetLabel, activity.tradeNet)),
          note(tr('費用を照合した決済のみ。最低オラクル価格で換算し、ビルダー料・スワップ・ネットワーク費用は除外。',
            'Verified closes only, at minimum oracle prices. Excludes builder, swap and network fees.')));
      }
      for (const item of activity.items) {
        const line = el('div', 'block fill-line',
          el('div', 'topline', el('span', '', actions[item.action] + ' · ' + sideText(item.side)), figure(time(item.time) + ' UTC')),
          el('div', 'topline', figure(item.sizeUsd != null ? number(item.sizeUsd) + ' USD' : number(item.quantity) + ' ' + symbol), figure(price(item.price))));
        if (Number.isFinite(item.tradeNet)) {
          const link = item.matchKey ? reviewButton({symbol, matchKey: item.matchKey}, valid)
            : note(tr('取引純損益', 'Trade net P&L'));
          line.append(el('div', 'topline', link, figure(item.tradeNetLabel, item.tradeNet)));
        } else if (item.unverifiedNet) {
          line.append(note(tr('純損益は未確定です。', 'Net P&L is unverified.')));
          if (item.matchKey) line.append(reviewButton({symbol, matchKey: item.matchKey}, valid));
        } else if (Number.isFinite(item.net)) {
          const link = item.matchKey ? reviewButton({symbol, matchKey: item.matchKey}, valid)
            : note(tr('純損益', 'Net P&L'));
          line.append(el('div', 'topline', link, figure(item.netLabel, item.net)));
        } else if (item.matchKey) line.append(reviewButton({symbol, matchKey:item.matchKey},valid));
        result.append(line);
      }
      if (activity.count > activity.items.length)
        result.append(figure(tr('全' + activity.count + '件中、先頭12件を表示', 'Showing first 12 of ' + activity.count + ' legs')));
      result.append(note(tr('終了時刻の約定は次の足に含めます。反転時は決済と新規を分けて表示します。',
        'Fills at the end time belong to the next candle. Reversals show both legs.')));
      return result;
    }

    // If the exchange cannot verify OHLC, no evidence receipt exists. Keep
    // the time-only news search available without implying verified prices.
    function publications(bar, valid) {
      const area = el('div', 'block');
      const output = el('div', 'block');
      output.setAttribute('aria-live', 'polite');
      const instant = t => new Date(t).toISOString().replace('T', ' ').replace('Z', ' UTC');
      const action = button(tr('この足の公開記事を照会', 'Find news for this candle'), async () => {
        if (!valid() || action.disabled) return;
        action.disabled = true;
        output.replaceChildren(note(tr('記事を照会中…', 'Looking up news…')));
        const reply = await send('live-candle-news', { bar }).catch(() => null);
        if (!valid()) return;
        action.disabled = false;
        const limited = tr('記事APIの利用上限に達しました。', 'News API rate limit reached.');
        if (reply?.status !== 'ok') {
          const errors = { limited, settings: tr('分析画面の「選択足の公開記事」で接続を許可してください。',
            'Grant access under News for selected candles on the dashboard.'),
            unauthorized: tr('分析画面で記事専用の招待コードを確認してください。', 'Check the news invitation code on the dashboard.') };
          output.replaceChildren(note(errors[reply?.status] || tr('この時間帯の記事を照会できませんでした。', 'Could not retrieve news for this interval.')));
          return;
        }
        output.replaceChildren();
        for (const item of reply.articles) {
          const link = el('a', 'news-original', item.title);
          link.href = item.url;
          link.target = '_blank';
          link.title = tr('原文を新しいタブで開く', 'Open original in a new tab') + ' · ' + link.hostname;
          link.rel = 'noopener noreferrer';
          output.append(el('div', 'block', note(instant(item.publishedAt) + ' · ' + item.source), link));
          if (item.versionAvailableAt > item.publishedAt)
            output.append(note(tr('見出しの版を確認 ', 'Headline version available ') + instant(item.versionAvailableAt)));
        }
        if (!reply.articles.length) output.append(note(reply.coverage === 'complete' && !reply.stale
          ? tr('対象時間内の関連記事は0件です。', 'No relevant articles in this interval.')
          : tr('取得できた範囲に該当記事はありません。', 'No matching articles in the retrieved coverage.')));
        if (reply.limited) output.append(note(limited));
        if (reply.stale) output.append(note(tr('前回取得した記事を表示しています。', 'Showing the last retrieved articles.')));
        for (const gap of reply.gaps) {
          const label = gap.reason === 'headline_version_unavailable'
            ? tr('当時の見出しを確認できない記事の公開時刻 ', 'Publication time with an unverified headline version ')
            : tr('記事の収録を確認できない範囲 ', 'Unverified archive interval ');
          output.append(note(label + instant(gap.from) + ' – ' + instant(gap.to - 1)));
        }
        if (reply.articles.length) output.append(note(tr('見出しの版は配信元が示す更新日時か、このサービスがその版を観測した時刻に基づきます。',
          'Headline versions use the publisher’s revision time or the time this service observed that version.')));
        output.append(note(tr('出典 CoinGecko · 記事の公表時刻は値動きの原因を示しません。',
          'Source: CoinGecko. Publication times alone do not establish what caused a price move.')));
      });
      action.id = 'candle-news';
      area.append(action, output);
      return area;
    }

    async function render(view, bar, valid, again) {
      const duration = bar.minutes === 1440 ? tr('日足', '1 day') : bar.minutes + tr('分足', ' min');
      const metrics = el('div', 'block', note(tr('公開価格と照合中…', 'Checking public candles…')));
      metrics.id = 'candle-metrics';
      metrics.setAttribute('role', 'status');
      const end = bar.start + bar.minutes * 60_000;
      view.append(el('div', 'topline', el('div', 'block',
        el('h2', '', symbol + ' · ' + duration), note(range(bar.start, end))), again),
        note(tr('足の確定時点の市況を確認し、それ以前の値動きで損益を試算できます。',
          'Review the market at this close and test P&L using earlier prices.')), metrics);
      const reply = await send('live-candle', { bar }).catch(() => null);
      if (!valid()) return;
      if (!reply?.ok) {
        metrics.replaceChildren(note(reply?.error || tr('足を確認できませんでした。選び直してください。', 'Could not verify this candle. Select it again.')));
        view.append(publications(bar, valid));
        return;
      }
      metrics.replaceChildren(prices(reply.candle));
      if (Number.isFinite(reply.candle.retrievedAt)) metrics.append(note(tr('最終取得 ', 'Last retrieved ') +
        new Date(reply.candle.retrievedAt).toISOString()));
      if (reply.candle.gaps) metrics.append(note(reply.candle.gaps));
      // Both actions are pinned to the displayed order. A replaced estimate
      // must never silently select a new size or the unlinked defaults.
      const order = linkedOrder();
      const label = order ? tr('注文条件でバックテスト', 'Backtest with order settings') :
        tr('この足でバックテスト', 'Backtest this candle');
      const status = note('');
      status.setAttribute('role', 'status');
      status.hidden = true;
      const output = el('div', 'block');
      output.id = 'candle-replay-output';
      output.hidden = true;
      output.setAttribute('aria-live', 'polite');
      const hide = tr('バックテストを閉じる', 'Hide backtest');
      const run = button(label, async () => {
        if (!valid() || run.disabled) return;
        status.hidden = true;
        if (output.childElementCount) {
          output.hidden = !output.hidden;
          run.setAttribute('aria-expanded', String(!output.hidden));
          run.textContent = output.hidden ? label : hide;
          return;
        }
        run.disabled = dashboard.disabled = true;
        run.setAttribute('aria-busy', 'true');
        run.textContent = tr('試算中…', 'Running backtest…');
        status.hidden = false;
        status.textContent = tr('選択時点までの市場データを照合中…', 'Checking market data up to the selected close…');
        try {
          const result = await openCandle(bar, order?.id, true);
          if (!valid()) return;
          if (!result?.ok) throw Error(result?.error || tr('試算できませんでした。', 'Backtest unavailable.'));
          output.replaceChildren(replay(result, { candle:true }));
          output.hidden = false;
          status.hidden = true;
          run.setAttribute('aria-expanded', 'true');
          run.textContent = hide;
          output.scrollIntoView({ block:'nearest', container:'nearest' });
        } catch (error) {
          if (!valid()) return;
          run.textContent = tr('バックテストを再試行', 'Retry backtest');
          status.textContent = error.message || tr('試算できませんでした。', 'Backtest unavailable.');
          status.scrollIntoView({ block:'nearest', container:'nearest' });
        } finally {
          run.disabled = dashboard.disabled = false;
          run.removeAttribute('aria-busy');
        }
      });
      run.id = 'candle-replay';
      run.className = 'primary';
      run.setAttribute('aria-controls', output.id);
      run.setAttribute('aria-expanded', 'false');
      const dashboard = button(tr('バックテストの詳細', 'Backtest details'), async () => {
        if (!valid() || dashboard.disabled) return;
        dashboard.disabled = run.disabled = true;
        status.hidden = true;
        try { await openCandle(bar, order?.id); }
        catch (error) {
          if (!valid()) return;
          status.textContent = error.message || tr('拡張を再読み込みしてください。', 'Reload the extension.');
          status.hidden = false;
        } finally { dashboard.disabled = run.disabled = false; }
      });
      dashboard.id = 'candle-dashboard';
      dashboard.className = 'detail-action';
      const orderInfo = order ? el('div', 'pair', el('span', '', tr('連携中の注文', 'Linked order')),
        figure(sideText(order.side) + ' · ' + amount(order.notional))) :
        note(sideText(defaultSide) + tr('を15分保有 · $1,000と$500で比較', ' · 15 min hold · $1,000 vs. $500'));
      const fundamentals = el('div', 'block');
      const controls = el('section', 'block', orderInfo, el('div', 'detail-actions', run, dashboard), status, output);
      const details = el('details', '', el('summary', '', tr('取引所と現物の四本値', 'Exchange and spot prices')));
      metrics.replaceWith(moves(reply.candle), controls, fundamentals, details);
      details.append(metrics);
      if (reply.activity?.count) view.append(trades(reply.activity, valid));
      const { spot, spotSource, volumeRatio, fundamentalsToken } = reply.candle;
      globalThis.PerpAtlasFundamentals?.mount(fundamentals, {
        panel:true, auto:true, valid, settings, refresh, fallback:{ spot, spotSource, relativeVolume:volumeRatio },
        context:{ kind:'candle', asset:symbol, venue, start:bar.start, end, time:end, minutes:bar.minutes,
          token:fundamentalsToken },
      });
      return true;
    }
    render.forming = function(view, bar, again) {
      const observed = new Date(bar.observedAt).toISOString().replace('T', ' ').replace('Z', ' UTC');
      const end = bar.start + bar.minutes * 60_000;
      const block = el('div', 'block', el('h2', '', tr('形成中の足', 'Forming candle') + ' · ' + bar.exchange + ' ' + bar.symbol),
        note(tr('足が確定すると当時の市況と関連記事を取得し、バックテストが使えます。',
          'When the candle closes, we’ll load its market data and related news and enable the backtest.')),
        note(tr('開始・終了予定 ', 'Start and scheduled close ') + range(bar.start, end)),
        note(tr('観測時刻 ', 'Observed at ') + observed));
      block.id = 'forming-candle';
      block.append(note(['GMX','Jupiter Perps'].includes(bar.exchange)
        ? tr('照合元　取引所のオラクル価格足', 'Reference series · exchange oracle candles')
        : tr('照合元　取引所の約定価格足', 'Reference series · exchange trade candles')));
      for (const [key, label] of [['open', tr('始値', 'Open')], ['high', tr('高値', 'High')],
        ['low', tr('安値', 'Low')], ['close', tr('暫定終値', 'Provisional close')]]) {
        block.append(row(label, price(bar[key])));
      }
      view.append(block, again);
    };
    return render;
  }
  globalThis.PerpAtlasCandle = Object.freeze({ create });
})();
