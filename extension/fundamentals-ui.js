// Shared by the isolated exchange panel and extension pages. Only an authorized
// extension document can receive the model input and its single-use challenge.
(() => {
  const { tr } = globalThis.PerpAtlasI18n;
  const portName = 'perp-fundamentals-v1';
  const word = (table, key) => Object.hasOwn(table, key) ? tr(...table[key]) : key;
  function el(tag, text = '', css = '') {
    const node = document.createElement(tag);
    node.textContent = text;
    node.className = css;
    return node;
  }
  const note = text => el('p', text, 'note');
  function button(label, run, css) {
    const node = el('button', label, css);
    node.type = 'button';
    node.onclick = event => { if (event.isTrusted && !node.disabled) run(); };
    return node;
  }
  function details(title, ...body) {
    const node = el('details');
    node.append(el('summary', title), ...body);
    return node;
  }
  const utc = (ms, tail = '') => new Date(ms).toISOString().replace('T', ' ').replace('Z', tail).replace(/\.000$/, '');
  const interval = (from, to, tail) => utc(from, tail) + ' – ' + utc(to, tail) + ' UTC';
  const stamp = value => typeof value === 'number' ? utc(value) + ' UTC' : value;
  const unavailable = () => tr('不明', 'Unknown');
  const reasons = {
    gap: ['検索対象の一部を取得できていません。', 'Part of the requested period is unavailable.'],
    partial: ['部分取得のため全件を確認できません。', 'Only part of the search results was retrieved.'],
    boundary: ['時刻の前後関係が不明です。', 'The order of events is uncertain.'],
    unverified: ['記事の内容や日時を確認できません。', 'Some article text or timestamps could not be verified.'],
    no_articles: ['該当記事はありません。', 'No eligible articles.'],
    background_only: ['足に先行する記事がありません。', 'No article preceded the candle.'],
    too_many: ['先行記事が5件を超えました。', 'More than five articles preceded the candle.'],
    ineligible: ['送信できない先行記事があります。', 'A preceding article cannot be sent.'],
    coin_gecko: ['対象期間のCoinGeckoの市場データを2時点分確認できません。記事は閲覧できます。',
      'Two verified CoinGecko observations are unavailable for this period. You can still read the articles.'],
    no_price: ['現物足を確認できません。', 'No verified spot candle.'],
    pool_changed: ['記事検索とチャートの現物プールが異なります。チャートを更新して再検索してください。',
      'The news search and chart identified different spot pools. Refresh the chart and search again.'],
    flat: ['現物の騰落率がゼロです。', 'Spot was flat.'],
    limit: ['上限超過', 'Article limit'], headline: ['見出しの長さ', 'Headline length'],
    summary: ['要旨の欠落・長さ', 'Missing or overlong summary'], fragment: ['断片のみ', 'Excerpt only'],
    unsafe: ['URL・命令文など', 'Link or instructions'], duplicate: ['重複', 'Duplicate'],
    retired: ['タグ失効', 'Tag removed'], language: ['言語', 'Language'], topic: ['主題', 'Topic'],
    source: ['出典', 'Source'], version: ['版', 'Version'], out_of_scope: ['対象外', 'Out of scope'],
    stale: ['対象期間外', 'Outside period'],
    missing: ['記録なし', 'Missing records'], unobserved: ['収録期間外', 'Outside recorded coverage'],
    interrupted: ['収集の中断', 'Collection interrupted'], deleted: ['記事削除', 'Article deleted'],
    delayed: ['配信遅延', 'Delivery delay'], future: ['まだ到達していない時刻', 'Future time'],
    archive_limit: ['配信プランの検索範囲外', 'Outside the provider plan’s history'],
    ai: ['「AI解説」に接続してから再検索してください。', 'Connect AI explanations and search again.'],
    search_only: ['この接続では記事の閲覧のみ可能です。', 'This connection only supports reading articles.'],
  };
  function errorText(code, op) {
    const invalid = ['判断保留。AIの応答を確認できませんでした。通常枠を1回使用しました。再生成には再検索と送信内容の確認が必要です。',
      'Withheld. The AI response could not be verified. 1 standard use was consumed. Search again and reconfirm the evidence for a new analysis.'];
    const aiDisabled = ['AI総合分析を利用できません。サーバーのAI設定と利用許諾を確認してください。',
      'AI analysis is disabled. Check the server settings and AI permissions.'];
    const unsupported = ['接続先が未対応です。拡張とサーバーのバージョンを確認してください。',
      'This endpoint is unsupported. Check your extension and server versions.'];
    const errors = {
      partial: ['部分取得です。すべてのページを確認できません。再検索してください。', 'Partial results. Search again to retrieve every page.'],
      fundamentals_disabled: ['サーバーで記事検索が有効になっていません。Cloudflare接続のベータ版では接続コードは不要です。',
        'News search has not been enabled on the server. The Cloudflare beta needs no pairing code.'],
      asset_unlicensed: ['この銘柄の記事は現在の配信契約の対象外です。', 'The current news subscription does not cover this symbol.'],
      asset_unresolved: ['この銘柄の原資産に対応するCoinGecko IDを一意に確認できません。',
        'Could not identify a unique CoinGecko ID for the underlying asset.'],
      source_timeout: ['応答が時間内に届きませんでした。時間を置いてお試しください。', 'Request timed out. Try again later.'],
      source_unavailable: ['サービスを利用できません。時間を置いてお試しください。', 'Service unavailable. Try again later.'],
      offline: ['接続できません。ネットワークとサーバーの起動状態を確認してください。', 'Check your network and whether the server is running.'],
      unauthorized: ['検索をやり直してください。接続コードを使う場合は有効期限を確認してください。',
        'Search again. If you use a pairing code, check its expiry.'],
      permission: ['サーバーへの接続許可を確認してください。', 'Check the server permission.'],
      forbidden: ['配信の利用許諾を確認してください。', 'Check your data access rights.'],
      feature_disabled: aiDisabled, explanations_disabled: aiDisabled,
      not_found: unsupported, method_not_allowed: unsupported,
      expired: ['期限切れです。対象を選び直してください。', 'Expired. Select the target again.'],
      stale_snapshot: ['記事の版または期限が変わりました。再検索してください。', 'The article selection changed or expired. Search again.'],
      duplicate_request: ['処理済みです。再生成には再検索と確認が必要です。', 'Already processed. Search and confirm again for a new analysis.'],
      invalid_request: op === 'pair' ? ['検索専用コードを確認してください。', 'Check your search access code.'] :
        ['送信内容を確認できません。対象を選び直してください。', 'Could not verify the request. Select the target again.'],
      input_too_large: ['送信上限を超えました。別の時点を選んでください。', 'Evidence exceeds the size limit. Select another time.'],
      rate_limited: ['混雑しています。時間を置いてお試しください。', 'Rate limited. Try again later.'],
      quota_exceeded: ['本日の利用枠がありません。翌日（UTC）に再検索してください。', 'Daily allowance used up. Search again tomorrow (UTC).'],
      budget_exceeded: ['サーバーの費用上限に達しました。時間を置いて再検索してください。', 'Server budget reached. Search again later.'],
      busy: ['進行中の分析の完了をお待ちください。', 'Wait for the current request to finish.'],
      invalid_output: invalid, invalid_explanation: invalid,
      settings: ['注文前分析で検索接続を設定してください。', 'Set up search access in Pre-trade analysis.'],
    };
    let message = Object.hasOwn(errors, code) ? word(errors, code)
      : tr('接続設定と対象を確認し、選び直してください。', 'Check access and select the target again.');
    if (op === 'confirm' && ['source_timeout', 'source_unavailable', 'offline', 'rate_limited'].includes(code)) {
      message += tr(' 送信済みの場合は通常枠を1回使用します。再生成には再検索と確認が必要です。',
        ' A request sent to AI counts as 1 standard use. Search and confirm again for a new analysis.');
    }
    return message + (code ? ' (' + code + ')' : '');
  }
  function targetInfo(context, demo) {
    const { asset, start, end, time = end, subMs = '' } = context;
    const hour = 3_600_000, daily = end - start === 24 * hour;
    const bucket = Math.ceil((time + (subMs || context.afterMs ? 1 : 0)) / hour) * hour;
    const area = el('div', '', 'block fund-intro');
    area.append(el('strong', asset + ' · ' + interval(start, end)),
      note(tr('分析の基準時刻　', 'As of · ') + utc(time, subMs) + ' UTC'),
      note(tr('対象期間　', 'Evidence window · ') + interval(time - (daily ? 48 : 24) * hour, time, subMs)),
      note(tr('検索依頼　', 'Search window · ') + interval(bucket - (daily ? 48 : 25) * hour, bucket)),
      note(demo ? tr('英語記事の架空例', 'Fictional English articles') : tr('英語の配信記事', 'English-language articles')));
    if (!demo) area.append(note(tr('検索ごとに指定した銘柄と期間の記事をAPIへ問い合わせます。市場データの取得時にはCoinGeckoに同じ銘柄と、検索枠の末尾からさかのぼって最大28時間の範囲を伝えます。',
      'Each search requests articles for this asset and period. Market data requests share the same asset and up to 28 hours ending at the rounded search boundary with CoinGecko.')));
    if (context.afterMs && !subMs) area.append(note(word(reasons, 'boundary')));
    if (!demo) area.append(note(tr(
      '検索先に銘柄と上記の検索枠が伝わり、閲覧時間帯を推測できます。AI送信時は足の終了から約5分の取引時間帯が推測される場合があります。口座、注文、約定時刻は送りません。',
      'Search shares the asset and rounded window, revealing the period you viewed. With AI, the candle end can reveal a roughly five-minute trading window. No accounts, orders or exact fill times are sent.')));
    if (!demo) area.append(note(tr(
      '未登録の銘柄は、銘柄コードをGeckoTerminalに送って現物プールや記事の対象を照合します。候補を一つに絞れない場合は照合を保留します。',
      'For unregistered assets, GeckoTerminal receives the ticker to identify the spot pool or the asset covered by the news. A unique match is required.')));
    if (!demo && context.kind === 'spot') area.append(note(tr(
      '取引所の足を確認できないため、直近の確定5分足を対象にします。GeckoTerminal にプールと終了時刻を伝え、現物足を13本取得します。',
      'Exchange candles unavailable. GeckoTerminal receives the pool and latest closed interval end for 13 five-minute spot candles.')));
    if (!demo && context.kind === 'position') {
      const { venue } = context;
      const contract = asset + (venue === 'bulk' ? '-USD' : venue === 'jupiter' ? 'USD' : '');
      const day = utc(start).slice(0, 10);
      area.append(note(tr(
        '現物足の取得時、GeckoTerminal にプールと上記の検索終了時刻（未来なら直近の確定時刻）を伝え、5分足を25本取得します。',
        'GeckoTerminal receives the spot pool and the search end time above, capped at the latest closed candle, for 25 five-minute bars.')),
      note(venue === 'gmtrade' ? tr(
        'GMTrade には契約 ' + contract + ' を伝え、日付を指定せずに直近の足を取得します。',
        'GMTrade receives the contract ' + contract + ' and returns a rolling window without a date parameter.') : tr(
        '取引所（' + venue + '）に契約 ' + contract + ' と足の開始日（UTC日付 ' + day + '）を伝え、公開足を取得します。',
        'The exchange (' + venue + ') receives the contract ' + contract + ' and the UTC day of the candle start (' + day + ') for public candles.')));
    }
    return area;
  }

  function refTarget(node, ref, targets) {
    node.tabIndex = -1;
    node.dataset.evidence = ref;
    targets.set(ref, node);
  }
  function articleCard(item, demo, targets) {
    const reported = item.availabilityBasis === 'reported';
    const publisher = item.source === 'cryptobriefing' ? 'Crypto Briefing' : 'Benzinga';
    const card = el('article', '', 'block fund-card');
    const heading = word({
      before: ['足の前', 'Before candle'], inside: ['足の中・背景のみ', 'Within candle · background only'],
      after: ['確定以降・背景のみ', 'After close · background only'],
    }, item.relation);
    if (item.ref) refTarget(card, item.ref, targets);
    const label = item.ref || tr('省略', 'Omitted') + ' · ' + word(reasons, item.reason);
    card.append(el('strong', label + ' · ' + heading +
      (item.updated ? tr(' · 更新', ' · Update') : '') +
      (item.newSinceOpen && reported ? tr(' · 配信元の更新日時が新規後', ' · Reported update after opening') :
        item.revisedSinceOpen ? tr(' · 新規後に更新された版', ' · Revised since opening') :
          item.newSinceOpen ? tr(' · 新規後に判明', ' · Learned after opening') : '')));
    const headline = el('h4', item.headline), summary = el('span', item.summary || '—');
    headline.lang = summary.lang = 'en';
    const copy = el('p', tr('配信要旨　', 'Wire summary · '));
    copy.append(summary);
    card.append(headline, copy);
    // The worker has already checked and normalized this exact source URL.
    if (!demo && /^https:\/\/(?:www\.)?(?:benzinga\.com|cryptobriefing\.com)\//i.test(item.url)) {
      const inPanel = globalThis.PerpAtlasDetail || globalThis.PerpAtlasDetails;
      const link = el('a', publisher + (inPanel ? tr(' 原文URL', ' source URL') : tr(' 原文 ↗', ' original ↗')));
      link.href = item.url;
      if (!inPanel) link.target = '_blank';
      link.rel = 'noopener noreferrer';
      card.append(link);
    } else card.append(note(publisher));
    card.append(note(tr('作成 ', 'Created ') + stamp(item.createdAt) + tr(' · 更新 ', ' · Updated ') + stamp(item.updatedAt)),
      details((reported ? tr('配信元の更新日時 ', 'Reported update time ') :
        tr('この版の利用可能時刻 ', 'Version available ')) + stamp(item.versionAvailableAt),
        note(reported ? tr('配信元の更新日時で前後を比較します。この本文が当時存在したことの証明ではありません。',
          'Ordering uses the publisher-reported update time. It does not prove this text existed at that time.') : item.availabilityBasis === 'observed'
          ? tr('本文を初めて観測した時刻を使います。', 'Based on the first observation of this text.')
          : tr('配信元が証明した時刻を使います。', 'Based on a publisher-certified release time.')),
        note((reported ? tr('今回の取得 ', 'Retrieved for this search ') : tr('初回観測 ', 'First observed ')) + stamp(item.observedAt))));
    return card;
  }
  function sources(result, demo, targets) {
    const { articles, omitted, excluded, unverified, gaps, reason } = result.selection;
    const onDemand = result.searchMode === 'on_demand';
    const area = el('div', '', 'block');
    const partial = gaps.length || unverified || ['partial', 'gap', 'boundary'].includes(reason);
    const counts = Object.entries(excluded).map(([key, n]) => word(reasons, key) + ' ' + n);
    area.append(el('strong', partial ? tr('部分取得', 'Partial results') : onDemand
      ? tr('検索結果の取得完了', 'Search results retrieved') : tr('対象期間の収録を確認', 'Window covered')),
      note(tr('採用 ', 'Included ') + articles.length + tr(' / 5 · 除外 ', ' / 5 · Excluded ') +
        Object.values(excluded).reduce((a, b) => a + b, 0) + tr(' · 未確認 ', ' · Unverified ') + unverified +
        tr(' · 省略 ', ' · Omitted ') + omitted.length));
    if (counts.length) area.append(note(counts.join(' · ')));
    const candidates = [...articles, ...omitted];
    if (candidates.length) {
      const count = relation => candidates.filter(item => item.relation === relation).length;
      area.append(el('p', tr('足の前 ', 'Before candle ') + count('before') +
        tr(' · 足の中 ', ' · Within candle ') + count('inside') +
        tr(' · 確定以降 ', ' · At or after close ') + count('after'), 'fund-timing'),
      note(onDemand ? tr('省略分を含む件数です。参考判定には、配信元の更新日時が足の前の記事だけを使います。',
        'Counts include omitted articles. The reference verdict uses only articles with reported update times before the candle.') :
        tr('省略分を含む件数です。方向を判定するのは足の前に確認できた記事だけです。',
          'Counts include omitted articles. Only reports known before the candle can affect the verdict.')));
    }
    for (const gap of gaps) area.append(note((onDemand ? tr('未取得 ', 'Unavailable ') : tr('欠測 ', 'Gap ')) + interval(gap.from, gap.to) +
      tr('（終了時刻を含まず）', ' (end excluded)') + ' · ' + word(reasons, gap.reason)));
    if (result.expiresAt) area.append(note(tr('この内容でAI送信できる期限　', 'Send this selection to AI by · ') + stamp(result.expiresAt)));
    if (onDemand) area.append(note(tr('今回取得した記事による参考分析です。選択した過去時点に同じ本文が存在したことは証明できません。',
      'Reference analysis uses articles retrieved now. It cannot prove the same text existed at the selected past time.')));
    area.append(details(onDemand ? tr('検索結果・時刻の見方', 'Search results and timing') : tr('収録状況・時刻の見方', 'Coverage and timing'),
      note(tr('検索時刻 ', 'Retrieved ') + stamp(result.fetchedAt)),
      note(onDemand ? tr('指定した検索の応答を確認した状態であり、全報道の網羅を意味しません。配信元の日時と出来事の発生時刻は異なります。確認からAI送信までは同じ取得内容を使い、再検索するとAPIへ問い合わせ直します。',
        'A completed query does not establish complete news coverage. Reported dates may differ from event times. The preview and AI use the same retrieved text; a new search calls the API again.') :
        tr('収録状況は本サービスの観測記録です。全報道の網羅は保証しません。配信時刻と出来事の発生時刻は異なります。原文に後日の訂正が含まれる場合があります。',
          'Coverage describes our observations. Some reporting may be absent. Publication times can differ from event times. The original link may include later corrections.'))));
    for (const article of [...articles].reverse()) area.append(articleCard(article, demo, targets));
    for (const item of omitted) area.append(articleCard(item, demo, targets));
    return area;
  }

  function marketView(record, targets) {
    const area = el('section', '', 'block fund-market');
    area.append(el('h3', tr('現物市場', 'Spot market')));
    if (!record?.market) {
      area.append(note(word(reasons, 'no_price')));
      return area;
    }
    const { market, retrievedAt, availableAt, spot, perp, history } = record;
    const { price, volume, venue, basis, start, end } = market;
    area.append(note('CoinGecko (GeckoTerminal) · ' + record.label), note(interval(start, end)),
      note(basis === 'assumed' ? tr('足の確定時点で利用可能と仮定（assumed）', 'Availability assumed at close (assumed)') : basis));
    const metric = (ref, text) => {
      const row = el('p', ref + ' · ' + text);
      refTarget(row, ref, targets);
      area.append(row);
    };
    metric('M1', record.label + ' · ' + tr('始値比 ', 'Open to close ') + price + '%');
    metric('M2', tr('直前12本の出来高中央値比 ', 'Volume / prior 12-bar median ') + (volume == null ? unavailable() : volume + '×'));
    metric('M3', (venue ? record.venue + ' · ' +
      (venue.basis === 'oracle' ? tr('オラクル', 'Oracle') : tr('約定', 'Trade')) +
      ' (' + venue.unit + ') ' + venue.change + '%' : tr('比較先なし', 'No venue comparison')) +
      tr(' · 乖離率 ', ' · Spread ') + (venue?.spread == null ? unavailable() : venue.spread + '%'));
    const values = details(tr('元の数値と計算式', 'Source values and formulas'),
      note(tr('取得 ', 'Retrieved ') + stamp(retrievedAt) + tr(' · 利用可能 ', ' · Available ') + stamp(availableAt)),
      note(tr('出来高比 = 現物足の出来高 ÷ 同じ長さの直前12本の出来高中央値。欠測や中央値ゼロの場合は不明です。',
        'Volume ratio = spot volume / median volume for the previous 12 equal intervals. Missing bars or a zero median leave this unknown.')),
      note(tr('騰落率 = 100 × (終値 − 始値) ÷ 始値。乖離率 = 100 × (取引所のUSD終値 − 現物終値) ÷ 現物終値。',
        'Move = 100 × (close − open) / open. Spread = 100 × (venue USD close − spot close) / spot close.')));
    const ohlcv = bar => [bar.open, bar.high, bar.low, bar.close, bar.volume].map(x => x ?? '—').join(' / ');
    if (spot) values.append(note(tr('現物 OHLCV (USD) ', 'Spot OHLCV (USD) ') + ohlcv(spot)));
    if (perp && venue) values.append(note(record.venue + ' OHLCV · ' + ohlcv(perp)));
    values.append(note(tr('比較期間の現物出来高 (USD)', 'Spot volume baseline (USD)')));
    for (const bar of history || []) if (bar) values.append(note(interval(bar.start, bar.end) + ' · ' + (bar.volume ?? '—')));
    area.append(values);
    return area;
  }

  function coinGeckoView({ coinGecko: { previous, current }, articles }, targets) {
    const area = el('section', '', 'block fund-market');
    refTarget(area, 'M4', targets);
    area.append(el('h3', tr('M4 · CoinGecko 複数市場の集計（USD）', 'M4 · CoinGecko across markets (USD)')),
      note(tr('足の終了時刻以前の直近値と、その約24時間前の値です。各時点の出来高は直前24時間の合計です。',
        'Latest observation at or before the candle close and one about a day earlier. Volume covers the 24 hours ending at each observation.')));
    const later = articles.filter(a => a.relation === 'before' && a.reportedAfterCoinGecko).map(a => a.ref);
    if (later.length) area.append(note(tr('直近の集計より後の報道　', 'Reported after the latest observation · ') +
      later.join(', ') + tr('。両時点の数値は報道前の市場状況を示します。',
        '. Both observations describe market conditions before that news.')));
    const amounts = new Intl.NumberFormat('en-US', { maximumFractionDigits: 30 });
    const observations = el('div', '', 'fund-observations');
    for (const point of [previous, current]) {
      const group = el('div');
      group.append(el('strong', stamp(point.at)));
      const values = el('dl');
      for (const [label, value] of [
        [tr('価格', 'Price'), point.priceUsd],
        [tr('時価総額', 'Market cap'), point.marketCapUsd],
        [tr('24時間出来高', '24h volume'), point.volume24hUsd],
      ]) values.append(el('dt', label), el('dd', amounts.format(value)));
      group.append(values);
      observations.append(group);
    }
    area.append(observations, note(tr(
      '単一の現物プールの足とは対象市場と集計期間が異なります。過去の数値は取得時点のもので、後から修正される場合があります。',
      'The single-pool spot candle has its own interval and coverage. Historical figures reflect this lookup and may be revised.')));
    return area;
  }

  const verdicts = {
    aligned: ['整合', 'Aligned'], divergent: ['逆行', 'Divergent'], mixed: ['混在', 'Mixed'], withheld: ['判断保留', 'Withheld'],
  };
  const stages = {
    proposal: ['提案', 'Proposed'], filed: ['申請', 'Filed'], approved: ['承認', 'Approved'],
    rejected: ['却下', 'Rejected'], active: ['発生・実施', 'Active'], resolved: ['解消', 'Resolved'], unclear: ['段階不明', 'Stage unclear'],
  };
  const channels = {
    demand: ['需要', 'Demand'], supply: ['供給', 'Supply'], network: ['ネットワークの稼働', 'Network operations'],
    regulation: ['規制', 'Regulation'], liquidity: ['流動性', 'Liquidity'], other: ['その他', 'Other'],
  };
  const uncertainty = {
    unconfirmed: ['未確認', 'Unconfirmed'], ambiguous: ['複数の解釈', 'Ambiguous'], insufficient: ['根拠不足', 'Insufficient evidence'],
  };
  const hypotheses = {
    demand: [['需要が増える', 'demand could rise'], ['需要が減る', 'demand could fall']],
    supply: [['供給が絞られる', 'supply could tighten'], ['供給が増える', 'supply could expand']],
    network: [['稼働への懸念が和らぐ', 'operational concerns could ease'], ['稼働リスクが高まる', 'operational risk could rise']],
    regulation: [['規制の制約が和らぐ', 'regulatory constraints could ease'], ['規制の制約が強まる', 'regulatory constraints could tighten']],
    liquidity: [['資金移動が容易になる', 'liquidity could improve'], ['資金移動が制限される', 'liquidity could deteriorate']],
  };
  // Only prior reports can explain the verdict. Keep background text out
  // of the directional argument, even when the model supplied an effect.
  function synthesis(events, evaluation, market, cite) {
    const line = el('p', '', 'fund-synthesis');
    const up = Number(market.price) > 0;
    const move = market.price.replace(/^-/, '') + '%';
    line.append(tr('現物は' + move + (up ? '上昇' : '下落') + 'しました。', 'Spot ' + (up ? 'rose ' : 'fell ') + move + '. '), cite('M1'));
    for (const item of events) {
      if (evaluation.background.includes(item.ref)) continue;
      line.append(el('br'), cite(item.ref), ' ');
      if (item.effect === 'unknown') {
        line.append(tr('方向を判断できません', 'Direction is unclear') + ' (' + word(uncertainty, item.uncertainty) + ')');
        continue;
      }
      const positive = item.effect === 'positive';
      const supports = positive === up;
      const [ja, en] = hypotheses[item.channel][positive ? 0 : 1];
      line.append(tr(ja + 'という仮説は、現物の動きと' + (supports ? '一致します。' : '逆方向です。'),
        'The hypothesis that ' + en + (supports ? ' fits' : ' conflicts with') + ' the spot move.'));
    }
    if (evaluation.counter.includes('M3')) {
      line.append(el('br'), cite('M3'), tr(' 比較先は現物と逆方向に動きました。', ' The venue moved against spot.'));
    }
    if (evaluation.verdict === 'mixed' && evaluation.support.some(ref => ref.startsWith('F')) &&
        evaluation.counter.some(ref => ref.startsWith('F'))) line.append(el('br'), tr(
      '先行記事には上昇と下落の両方を示す材料があります。', 'Preceding reports suggest pressure in both directions.'));
    if (evaluation.verdict === 'withheld') line.append(el('br'), tr(
      '方向不明の先行記事があるため、全体の判定を保留します。',
      'A preceding report has no clear direction, so the overall verdict is withheld.'));
    return line;
  }
  function analysis(reply, result, targets, demo) {
    const { output, evaluation } = reply, { market } = result.evidence;
    const reading = result.selection.coinGecko && output.synthesis;
    const region = el('section', '', 'block fund-analysis');
    region.append(el('h3', (demo ? tr('総合分析の架空例', 'Fictional analysis') : tr('AI総合分析', 'AI analysis')) +
      (reading ? '' : ' · ' + word(verdicts, evaluation.verdict))));
    if (result.searchMode === 'on_demand') region.append(note(tr(
      '今回取得した記事と配信元の更新日時による参考分析です。当時の本文を再現するものではありません。',
      'Reference analysis uses articles retrieved now and publisher-reported update times. It does not reconstruct the text available then.')));
    let back;
    function cite(ref) {
      const link = button('[' + ref + ']', () => {
        const target = targets.get(ref);
        back?.remove();
        back = button(tr('分析結果に戻る', 'Back to analysis'), () => {
          back.remove();
          link.focus();
        }, 'fund-return');
        target.after(back);
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: 'center' });
      }, 'fund-ref');
      return link;
    }
    if (reading) {
      const references = el('p', tr('先行記事と市場データ　', 'Preceding reports and market data '));
      for (const ref of [...reading.refs, 'M1', 'M4']) references.append(cite(ref), ' ');
      region.append(el('p', reading.summary, 'fund-reading'), references,
        note(tr('CoinGeckoの約24時間の変化と現物足の動きを比較しています。報道と値動きの因果関係は判断できません。',
          'The comparison uses CoinGecko observations about a day apart and the selected spot candle. It cannot establish that the news caused the move.')),
        el('strong', tr('現物との照合（端末で判定）', 'Spot comparison (calculated locally)') + ' · ' + word(verdicts, evaluation.verdict)));
    }
    region.append(synthesis(output.events, evaluation, market, cite));
    const { price, volume, venue } = market;
    const metrics = {
      price: ['M1', result.evidence.label + ' · ' + price + '%'],
      volume: ['M2', volume == null ? tr('出来高比は不明', 'Volume comparison unavailable') :
        (Number(volume) > 1 ? tr('出来高は中央値超 ', 'Volume above median ') : Number(volume) < 1
          ? tr('出来高は中央値未満 ', 'Volume below median ') : tr('出来高は中央値と一致 ', 'Volume at median ')) + volume + '×'],
      venue: ['M3', venue ? result.evidence.venue + ' (' + venue.unit + ') ' + venue.change + '%' +
        (venue.spread == null ? '' : tr(' · 乖離率 ', ' · Spread ') + venue.spread + '%')
        : tr('比較先なし', 'Venue comparison unavailable')],
    };
    for (const key of new Set([output.focus, 'price', 'volume', 'venue'])) {
      const [ref, label] = metrics[key], line = el('p', label + ' ');
      line.append(cite(ref));
      region.append(line);
    }
    const groups = {
      support: ['現物と同方向', 'Supports the spot move'], counter: ['反証・逆方向', 'Counters the spot move'],
      unknown: ['方向不明', 'Direction unknown'], neutral: ['横ばい', 'Neutral'], background: ['背景のみ', 'Background only'],
    };
    for (const key of Object.keys(groups)) {
      const refs = evaluation[key];
      if (!refs.length) continue;
      region.append(el('strong', word(groups, key)));
      for (const ref of refs) {
        const item = output.events.find(event => event.ref === ref);
        const article = result.selection.articles.find(v => v.ref === ref);
        const row = el('p');
        row.append(cite(ref));
        if (item) {
          row.append(' ' + (demo ? tr('要約例　', 'Example summary · ') : tr('AI要約　', 'AI summary · ')) +
            item.summary, el('br'), word(channels, item.channel) + ' · ' + word(stages, item.stage));
          if (key === 'background') row.append(el('br'), article.relation === 'inside'
            ? tr('足の途中のため値動きとの順序は不明です。', 'The timing within the candle is unclear.')
            : article.availabilityBasis === 'reported' ? tr('配信元の更新日時が足の確定以降です。',
              'The reported update time is at or after the close.') : tr('足の確定以降に判明しました。', 'Known only at or after the close.'));
          else row.append(' · ' + (item.effect === 'unknown' ? word(uncertainty, item.uncertainty) :
            item.effect === 'positive' ? tr('上昇圧力の仮説', 'Possible upward pressure') : tr('下落圧力の仮説', 'Possible downward pressure')));
        } else row.append(' ' + metrics.venue[1]);
        region.append(row);
        if (item) {
          const original = el('p', article.headline + ' — ' + article.summary);
          original.lang = 'en';
          region.append(details(tr('英語の見出し・要旨と照合 ', 'Compare with source text ') + '[' + ref + ']', original));
        }
      }
    }
    region.append(note(tr('判定は先行記事の仮説と現物・比較先の騰落方向から端末で計算します。出来高比は参考値です。単一プールの観測から報道と値動きの因果関係や売買の偏りは判断できません。',
      'The verdict is calculated locally from preceding signals, spot and venue moves. Volume is context only. One pool cannot establish causation or the balance of buyers and sellers.')));
    if (result.evidence.wrapped) region.append(note(tr('現物はラップ資産の価格です。', 'The pool trades a wrapped asset.')));
    if (venue?.basis === 'oracle') region.append(note(tr('比較先はオラクル参照値です。', 'The venue uses an oracle reference.')));
    if (venue?.unit === 'USDC' && venue.spread == null) region.append(note(tr('USD換算元がなく乖離率は不明です。', 'No USD conversion for the spread.')));
    if (market.basis === 'assumed') region.append(note(tr('足の確定時に利用可能と仮定しています。', 'Availability at close is assumed.')));
    return region;
  }

  function confirmation(reply, demo, submit, cancel) {
    const region = el('div', '', 'block fund-card');
    const approved = JSON.stringify(reply.input, null, 2);
    const payload = el('pre', approved);
    region.append(el('h3', demo ? tr('送信前の確認例', 'Example preview') : tr('送信前の確認', 'Review before sending')),
      note(demo ? tr('架空の送信例です。外部通信・課金はありません。', 'Fictional preview. No network or charges.')
        : tr('解説サーバー経由で OpenAI に送信　', 'Via the explanation server to OpenAI · ') + reply.model +
          tr(' · 通常枠1回（残り ', ' · 1 standard use (remaining ') + reply.remaining.standard + ')'));
    if (reply.input.evidenceBasis === 'reported_dates') region.append(note(tr(
      '今回取得した記事による参考分析です。配信元の更新日時を使い、当時の本文が確認済みとは扱いません。',
      'This reference analysis uses articles retrieved now and reported update times, without treating their past text as verified.')));
    if (reply.input.coinGecko) region.append(note(tr(
      '現物足の指標に加え、CoinGeckoの2時点の価格・時価総額・24時間出来高（USD）と各時刻をOpenAIに送ります。',
      'Along with the spot candle metrics, OpenAI receives two CoinGecko timestamps and the price, market cap and 24h volume in USD at each time.')));
    if (!demo) region.append(
      note(tr('英語見出し・配信要旨と市場情報を送ります。銘柄や足の終了から約5分の取引時間帯が推測される場合があります。口座、数量、損益、約定時刻、記事URLは送りません。',
        'The English headlines, wire summaries and market data may reveal a roughly five-minute trading window. No accounts, quantities, P&L, exact fill times or article URLs are sent.')),
      note(tr('OpenAI は不正利用監視のため内容と応答を通常最長30日間保持する場合があります。送信後の取消はできず、応答がなくても1回消費します。',
        'OpenAI may retain requests and responses for abuse monitoring for up to 30 days by default. Sending is irreversible and uses one request even without a response.')));
    region.append(payload, note('SHA-256 · ' + reply.inputHash),
      button(tr('この内容で総合分析', 'Analyze this evidence'), () => {
        if (!region.contains(payload) || payload.textContent !== approved) return cancel('stale_snapshot');
        submit();
      }, 'primary fund-submit'),
      button(tr('取り消す', 'Cancel'), cancel));
    return region;
  }

  function mount(container, { context, valid = () => true, panel = false, embedded = false, claim, demo, openPort }) {
    const root = el('section', '', 'fundamentals block scenario');
    const info = el('div', '', 'block'), articles = el('div', '', 'block'), ai = el('div', '', 'block');
    const status = note(''), actions = el('div', '', 'fund-actions');
    status.setAttribute('role', 'status');
    if (!embedded) root.append(el('h3', tr('ファンダメンタル・出典', 'Fundamentals and sources')));
    root.append(info, status, actions, articles, ai);
    container.append(root);
    const locale = globalThis.PerpAtlasI18n.language;
    let port, result, expiry, pending, challenge;
    const targets = new Map();
    function current() {
      return root.isConnected && !root.closest('[hidden]') && valid();
    }
    function detach() {
      const old = port;
      port = null;
      old?.disconnect();
      clearTimeout(expiry);
      watcher.disconnect();
      window.removeEventListener('pagehide', reset);
      pending = null;
      challenge = null;
      ai.removeAttribute('aria-busy');
      result = null;
      targets.clear();
    }
    function dispose() { detach(); root.remove(); }
    function close() {
      if (claim) globalThis.PerpAtlasDetail.close();
      else reset();
    }
    const watcher = new MutationObserver(() => { if (!current()) reset(); });
    function reset(error) {
      detach();
      status.textContent = typeof error === 'string' ? errorText(error) : '';
      articles.replaceChildren();
      ai.replaceChildren();
      actions.replaceChildren();
      info.replaceChildren();
      if (claim) {
        if (!error || typeof error !== 'string') status.textContent = errorText('expired');
        return;
      }
      if (!context.asset) {
        status.textContent = tr('対象外の銘柄です。', 'Unsupported asset.');
        return;
      }
      info.append(targetInfo(context, demo));
      if (panel && !context.token) {
        status.textContent = tr('照合済みの足を選び直してください。', 'Select a verified candle again.');
        return;
      }
      if (!demo) info.append(note(tr(
        '検索するとサーバーに接続します。Cloudflare接続のベータ版では接続コードは不要です。同じIPアドレスからの利用には上限があります。OpenAIへの送信前に内容を確認できます。',
        'Search contacts the server. The Cloudflare beta works without a code and shares usage limits by IP address. You review the evidence before sending it to OpenAI.')));
      actions.append(button(tr('英語記事を検索', 'Search English news'),
        () => start({ op: 'search', context, locale }), 'fund-search'));
      if (demo) actions.append(
        button(tr('ETF申請中の例', 'Pending ETF example'),
          () => start({ op: 'search', context, locale, pending: true }), 'fund-pending'),
        button(tr('部分取得の例', 'Partial coverage example'),
          () => start({ op: 'search', context, locale, partial: true }), 'fund-partial'));
    }
    function showAI() {
      const reason = result.selection.reason || (!result.ai && (result.searchOnly ? 'search_only' : 'ai'));
      ai.replaceChildren(el('h3', tr('AI総合分析', 'AI analysis')));
      if (reason) {
        ai.append(note(word(verdicts, 'withheld') + ' · ' + word(reasons, reason)),
          note(tr('AIには送信していません。枠の消費はありません。', 'Nothing was sent to AI. No allowance used.')));
      } else {
        ai.append(button(tr('AIに送る根拠を確認', 'Preview evidence for AI'),
          () => send({ op: panel ? 'handoff' : 'preview' }), 'fund-preview'));
      }
    }
    function send(request) {
      if (pending || !port) return;
      if (!current() || (result?.expiresAt && Date.now() >= result.expiresAt)) return reset('expired');
      pending = request.op;
      ai.setAttribute('aria-busy', 'true');
      challenge = request.challenge;
      status.textContent = request.op === 'search' ? tr('記事を検索中…', 'Searching…') :
        request.op === 'confirm' ? tr('分析中…', 'Analyzing…') : tr('根拠を確認中…', 'Checking evidence…');
      actions.replaceChildren(button(tr('取り消す', 'Cancel'), close));
      if (request.op !== 'handoff') ai.replaceChildren();
      try { port.postMessage(request); } catch { reset('expired'); }
    }
    function onReply(reply) {
      if (!current() || (result?.expiresAt && Date.now() >= result.expiresAt)) return reset('expired');
      if (reply.op === 'verify') {
        if (pending !== 'confirm' || !challenge || reply.challenge !== challenge) return reset('stale_snapshot');
        challenge = null;
        port.postMessage({ op: 'verified', challenge: reply.challenge });
        return;
      }
      const operation = pending;
      pending = null;
      ai.removeAttribute('aria-busy');
      status.textContent = '';
      actions.replaceChildren(button(tr('閉じる', 'Close'), close));
      if (reply.op === 'error') {
        if (reply.erase || !result) return reset(reply.code);
        // Keep the licensed originals visible and put the failure where
        // the preview was. The consumed challenge must never be retried.
        const failure = el('p', errorText(reply.code, operation), 'fund-error');
        failure.setAttribute('role', 'alert');
        failure.tabIndex = -1;
        ai.replaceChildren(failure);
        if (!claim) ai.append(button(tr('検索条件に戻る', 'Back to search'), () => {
          reset();
          actions.querySelector('.fund-search')?.focus();
        }));
        failure.focus();
        return;
      }
      if (reply.op === 'articles') {
        result = reply;
        if (reply.expiresAt) expiry = setTimeout(() => reset('expired'), Math.max(0, reply.expiresAt - Date.now()));
        if (claim) info.replaceChildren(targetInfo(reply.context, false));
        articles.replaceChildren(sources(reply, demo, targets), marketView(reply.evidence, targets));
        if (reply.selection.coinGecko) articles.append(coinGeckoView(reply.selection, targets));
        status.textContent = tr('検索結果', 'Search results');
        if (claim && !result.selection.reason && result.ai) send({ op: 'preview' });
        else showAI();
      } else if (reply.op === 'opened' && panel && operation === 'handoff') {
        status.textContent = tr('検索結果', 'Search results');
        // A different detail may have opened while the worker rechecked the source.
        if (!root.closest('[data-detail]')) globalThis.PerpAtlasDetails.open(reply.url);
      } else if (reply.op === 'submitted' && panel) {
        ai.replaceChildren(note(tr('送信済みです。もう一度分析するには再検索してください。',
          'Sent. Search again for a new analysis.')), button(tr('検索条件に戻る', 'Back to search'), close));
      } else if (reply.op === 'preview' && !panel) {
        ai.replaceChildren(confirmation(reply, demo,
          () => send({ op: 'confirm', challenge: reply.challenge }), reason => reason ? reset(reason) : close()));
        const heading = ai.querySelector('h3');
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
        ai.scrollIntoView({ block: 'start' });
      } else if (reply.op === 'result' && !panel) {
        ai.replaceChildren(analysis(reply, result, targets, demo));
        status.textContent = reply.output.synthesis ? tr('AI総合分析が完了しました', 'AI analysis complete') :
          tr('分析結果', 'Analysis complete') + ' · ' + word(verdicts, reply.evaluation.verdict);
        const heading = ai.querySelector('h3');
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
        ai.scrollIntoView({ block: 'nearest' });
      } else reset('expired');
    }
    function start(request) {
      if (port || !current()) return;
      try {
        const session = openPort ? openPort() : chrome.runtime.connect({ name: portName });
        port = session;
        session.onMessage.addListener(reply => { if (port === session) onReply(reply); });
        session.onDisconnect.addListener(() => { if (port === session) reset('expired'); });
        // Watch the ancestry including the shadow host, without monitoring
        // all unrelated updates to the exchange order book.
        for (let node = root; node; node = node.parentNode || node.host) {
          watcher.observe(node, { childList: true, attributes: true, attributeFilter: ['hidden'] });
        }
        window.addEventListener('pagehide', reset);
        send(request);
      } catch { reset('offline'); }
    }
    if (claim) start({ op: 'claim', token: claim });
    else reset();
    return dispose;
  }
  globalThis.PerpAtlasFundamentals = Object.freeze({ mount, errorText, portName });
})();
