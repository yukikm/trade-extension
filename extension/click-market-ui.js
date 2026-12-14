// The panel receives only public market observations and a one-use preview token.
(() => {
  function create({ el, note, pair, stats, metric, button, number, pct, send, name, venue }) {
    const tr = globalThis.PerpAtlasI18n.tr;
    const date = value => new Date(value).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
    const labels = {
      spotReturnPct: tr('現物騰落率 (%)', 'Spot change (%)'),
      perpReturnPct: tr('先物騰落率 (%)', 'Perp change (%)'),
      volumeVsMedianRatio: tr('現物出来高の中央値比 (倍)', 'Spot volume vs. median (×)'),
      baselineBarCount: tr('出来高比較の足数', 'Candles in volume baseline'),
    };
    const status = code => ({
      limited: tr('APIの利用上限に達しました。', 'API rate limit reached.'),
      disabled: tr('短評は未設定です。ローカル市場APIの短評設定と拡張の接続許可を確認してください。',
        'Commentary is not configured. Check the local market API settings and extension permission.'),
      expired: tr('市況を更新して送信する数値を選び直してください。', 'Refresh the snapshot to preview the current figures.'),
      unavailable: tr('取得できませんでした。', 'Data unavailable.'),
    })[code] || tr('取得できませんでした。', 'Data unavailable.');
    function section(block, id, label) {
      const node = el('section', 'block', el('h3', '', label));
      node.id = id;
      block.append(node);
      return node;
    }

    function showCommentary(block, symbol, overview, valid) {
      const area = section(block, 'market-commentary', tr('市況の短評', 'Market commentary'));
      const { input, token } = overview;
      if (!overview.configured || !input || !token) {
        area.append(note(status(overview.configured ? 'unavailable' : 'disabled')));
        return;
      }
      const preview = button(tr('送信する根拠を確認', 'Preview supporting figures'), () => {
        if (!valid()) return;
        preview.disabled = true;
        area.append(note(tr('ローカル市場APIから OpenAI に送る数値　', 'Figures sent to OpenAI via the local market API · ') +
          input.market + ' · ' + date(input.asOf)));
        for (const [key, value] of Object.entries(input.metrics)) area.append(pair(labels[key], String(value)));
        const output = note('');
        output.id = 'commentary-result';
        output.setAttribute('role', 'status');
        const submit = button(tr('この数値で短評を取得', 'Request commentary using these figures'), async () => {
          if (!valid() || submit.disabled) return;
          submit.disabled = true;
          output.textContent = tr('短評を取得中…', 'Requesting commentary…');
          const reply = await send('live-click-commentary', { symbol, token }).catch(() => null);
          if (!valid()) return;
          output.textContent = reply?.ok ? reply.text : status(reply?.status);
          if (reply?.ok) area.append(note(tr('根拠　', 'Based on ') +
            reply.evidence.map(key => labels[key] + ' ' + input.metrics[key]).join(' · ')));
        });
        submit.id = 'commentary-send';
        area.append(submit, output);
      });
      preview.id = 'commentary-preview';
      area.append(preview);
    }

    function showQuote(area, overview, unit, valid) {
      const quote = overview.quote;
      function reference(previous) {
        if (previous) area.append(note(tr('前回取得時の参考値 ', 'Previous quote (reference only) ') +
          number(previous.price) + ' ' + unit + ' · ' + date(previous.fetchedAt)));
      }
      if (!quote) {
        area.append(note(status(overview.quoteStatus)));
        reference(overview.previousQuote);
        return;
      }
      const page = area.ownerDocument;
      let timer;
      function update() {
        clearTimeout(timer);
        if (!valid() || !area.isConnected || !Number.isSafeInteger(quote.validUntil) || Date.now() >= quote.validUntil) {
          page.removeEventListener('visibilitychange', update);
          page.defaultView.removeEventListener('pageshow', update);
          if (valid() && area.isConnected) {
            area.replaceChildren(el('h3', '', tr('公表価格の参考値', 'Reference quote')));
            reference(quote);
          }
          return;
        }
        timer = setTimeout(update, Math.max(0, quote.validUntil - Date.now()));
      }
      area.append(pair(quote.priceKind === 'oracle-mid' ? tr('オラクル中間値', 'Oracle midpoint') :
        tr('最終約定値', 'Last trade'), number(quote.price) + ' ' + unit),
        note(quote.source + ' · ' + (venue === 'bulk' ? tr('ティッカー更新時刻 ', 'Ticker update time ') : '') +
          date(quote.observedAt)));
      page.addEventListener('visibilitychange', update);
      page.defaultView.addEventListener('pageshow', update);
      update();
    }

    return async function marketDetails(block, pick, valid) {
      const reply = await send('live-click-market', { symbol: pick.symbol }).catch(() => null);
      if (!valid()) return;
      const m = reply?.market, overview = reply?.overview;
      const unit = ['pacifica', 'phoenix'].includes(venue) ? 'USDC' : 'USD';
      block.replaceChildren();
      if (overview) {
        const area = section(block, 'market-quote', tr('直近の公表価格', 'Latest quoted price'));
        showQuote(area, overview, unit, valid);
      }
      if (m) {
        block.append(el('div', 'topline', el('h2', '', unit === 'USDC' ? number(m.close) + ' USDC' : '$' + number(m.close)),
          note(m.oracle ? tr('オラクル参照値', 'Oracle reference') : tr('先物終値', 'Perp close'))),
          note(name + ' · ' + tr('確定5分足 · ', 'Closed 5-minute candle · ') + unit + ' · ' + date(m.time)),
          ...(Number.isFinite(overview?.spotSpreadPct) ? [pair(m.oracle
            ? tr('オラクルと現物の終値乖離', 'Oracle close vs. spot') : tr('先物と現物の終値乖離', 'Perp close vs. spot'),
            pct(overview.spotSpreadPct))] : []),
          stats(metric(tr('15分騰落', '15 min'), pct(m.change15), m.change15),
            metric(tr('1時間騰落', '1 hour'), pct(m.change60), m.change60)));
        if (Number.isFinite(m.low) && Number.isFinite(m.high)) {
          if (m.high > m.low) {
            const range = el('div', 'range', el('i'));
            range.firstChild.style.left = Math.max(0, Math.min(100, 100 * (m.close - m.low) / (m.high - m.low))) + '%';
            block.append(range);
          }
          block.append(pair(tr('直近1時間の安値・高値', '1-hour low and high'), number(m.low) + ' – ' + number(m.high) + ' ' + unit));
        }
        if (Number.isFinite(overview?.perpVolume)) block.append(pair(tr('先物5分出来高', 'Perp 5-minute volume'),
          overview.perpVolume.toLocaleString(tr('ja-JP', 'en-US'), { maximumSignificantDigits: 8 }) + ' ' + pick.symbol));
      } else block.append(note(overview?.perpStatus === 'limited' ? status('limited') :
        tr('直近の確定5分足を確認できません。出来高ゼロの約定足は対象外です。',
          'No verified close for the latest 5-minute candle. Trade candles with zero volume are excluded.')));
      if (!overview) return;
      const spot = section(block, 'market-spot', tr('現物プール', 'Spot pool'));
      const bar = overview.spot;
      spot.append(note(overview.spotSource + ' · ' + tr('確定5分足 · ', 'Closed 5-minute candle · ') + date(overview.end)));
      if (bar) {
        spot.append(pair(tr('現物終値', 'Spot close'), number(bar.close) + ' USD'),
          pair(tr('安値・高値', 'Low and high'), number(bar.low) + ' – ' + number(bar.high) + ' USD'),
          pair(tr('現物5分出来高', 'Spot 5-minute volume'), Number.isFinite(bar.volume)
            ? bar.volume.toLocaleString(tr('ja-JP', 'en-US'), { maximumSignificantDigits: 8 }) + ' USD' : '—'));
        if (overview.relativeVolume)
          spot.append(pair(tr('現物出来高比（直前12本の中央値比）', 'Spot volume vs. prior 12-bar median'), overview.relativeVolume + '×'));
      } else spot.append(note(status(overview.spotStatus)));
      const disposeFundamentals = globalThis.PerpAtlasFundamentals?.mount(block, { panel: true, valid, context: {
        kind: 'overview', asset: pick.symbol, venue, start: overview.end - 300_000, end: overview.end,
        time: overview.end, minutes: 5, token: overview.fundamentalsToken,
      } });
      const metrics = section(block, 'market-venue', tr('取引所の板・保有費用', 'Exchange depth and holding costs'));
      for (const row of overview.rows) {
        const source = el('a', '', row.title);
        source.href = row.source;
        source.title = tr('出典URLを表示', 'Show source URL');
        source.rel = 'noopener noreferrer';
        metrics.append(source);
        if (row.error) metrics.append(note(row.error.includes('HTTP 429') ? status('limited') : status('unavailable') + ' ' + row.error));
        else for (const line of row.lines) metrics.append(note(line));
        if (row.observedAt) metrics.append(note(tr('取引所時刻 ', 'Exchange time ') + date(row.observedAt)));
        if (row.slot) metrics.append(note(tr('取引所スロット ', 'Exchange slot ') + row.slot));
        if (row.fetchedAt) metrics.append(note(tr('取得 ', 'Retrieved ') + date(row.fetchedAt)));
      }
      if (!overview.rows.length) metrics.append(note(status('unavailable')));
      if (overview.retrievedAt) block.append(note(tr('足の最終取得 ', 'Candles last retrieved ') + date(overview.retrievedAt)));
      if (overview.gaps) block.append(note(overview.gaps));
      const refresh = button(tr('この市場を再取得', 'Refresh this market'), () => {
        if (!valid() || refresh.disabled) return;
        refresh.disabled = true;
        disposeFundamentals?.();
        void marketDetails(block, pick, valid);
      });
      block.append(refresh);
      showCommentary(block, pick.symbol, overview, valid);
    };
  }
  globalThis.PerpAtlasMarket = Object.freeze({ create });
})();
