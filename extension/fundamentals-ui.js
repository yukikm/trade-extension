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
    const invalid = op === 'auto' ? ['AIの応答を確認できませんでした。通常枠を1回使用しました。',
      'Withheld. The AI response could not be verified. 1 standard use was consumed.'] :
      ['判断保留。AIの応答を確認できませんでした。通常枠を1回使用しました。再生成には再検索と送信内容の確認が必要です。',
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
      duplicate_request: op === 'auto' ? ['この講評は処理済みです。', 'This review was already processed.'] :
        ['処理済みです。再生成には再検索と確認が必要です。', 'Already processed. Search and confirm again for a new analysis.'],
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
    if (['auto','confirm'].includes(op) && ['source_timeout', 'source_unavailable', 'offline', 'rate_limited'].includes(code)) {
      message += op === 'auto' ? tr(' 送信済みの場合は通常枠を1回使用します。', ' A request sent to AI counts as 1 standard use.') :
        tr(' 送信済みの場合は通常枠を1回使用します。再生成には再検索と確認が必要です。',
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
          (reply.remaining.standardDailyLimit === null ? '' :
            tr(' · 通常枠1回（残り ', ' · 1 standard use (remaining ') + reply.remaining.standard + ')')));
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

  // Market, selected candles and individual fills share the same three
  // sections. The demo below keeps its step-by-step evidence walkthrough.
  function tradeActionLabel(action) {
    return ({ open:tr('新規', 'Open'), add:tr('増玉', 'Add'), reduce:tr('縮小', 'Reduce'),
      close:tr('決済', 'Close') })[action] ?? tr('約定', 'Fill');
  }

  function tradeContext(venue, asset, row) {
    const { time, side } = row;
    if (!asset || !Number.isSafeInteger(time) || time < Date.UTC(2020, 0, 1) + 300_000 ||
        time > Date.now() || row.unfilled || row.kind === 'funding') return null;
    const end = time - time % 300_000;
    const action = ({open:'open', increase:'add', decrease:'reduce', close:'close'})[row.activity ?? row.kind] ??
      row.action ?? (row.exit > 0 ? 'close' : null);
    return { kind:'trade', venue, asset, mode:'live', start:end - 300_000, end, time, minutes:5,
      review:{kind:'trade', side:side ?? null, action} };
  }

  function headline(item, indexed = false) {
    const publisher = indexed ? item.source : item.source === 'cryptobriefing' ? 'Crypto Briefing' : 'Benzinga';
    const card = el('article', '', 'block fund-card');
    const date = shortTime(indexed ? item.publishedAt : Date.parse(item.versionAvailableAt));
    const label = [publisher, date, item.updated && tr('更新', 'Updated')].filter(Boolean);
    if (indexed && item.revisedAt) label.push(tr('更新 ', 'Updated ') + shortTime(item.revisedAt));
    // Direct, indexed and matched sources have separate checks in the worker.
    const link = indexed ? item.url : item.url || item.originalUrl;
    const title = el(link ? 'a' : 'strong', indexed ? item.title : item.headline);
    title.lang = 'en';
    if (link) {
      title.className = 'news-original';
      title.href = link;
      title.target = '_blank';
      title.rel = 'noopener noreferrer';
      title.title = tr('原文を新しいタブで開く', 'Open original in a new tab') + ' · ' + title.hostname;
    }
    const byline = note(label.join(' · '));
    if (item.ref) byline.dataset.fundRef = item.ref;
    card.append(title, byline);
    if (item.summary && item.summary !== item.headline) {
      const summary = el('p', item.summary);
      summary.lang = 'en';
      card.append(details(tr('要旨', 'Summary'), summary));
    }
    return card;
  }

  function briefNews(area, result) {
    const { articles, omitted, followUp = [], gaps, unverified, reason, retrospective } = result.selection;
    const items = [...articles, ...omitted].sort((a,b) => Date.parse(b.versionAvailableAt) - Date.parse(a.versionAvailableAt));
    const indexed = (result.geckoNews ?? []).filter(row => !items.some(item =>
      item.url === row.url || item.originalUrl === row.url || item.headline === row.title));
    const archived = result.archiveNews ?? [];
    const historical = !['overview','spot'].includes(result.context.kind);
    const laterCount = historical && result.review ? followUp.length + (result.archiveFollowUp?.length ?? 0) : 0;
    const period = retrospective ? tr('約定前7日間', 'Prior 7 days') :
      result.review ? (historical ? tr('直前7日間', 'Prior 7 days') : tr('直近7日間', 'Last 7 days')) :
      tr('旧サーバーの検索範囲', 'Limited search window on the previous server');
    area.replaceChildren();
    const count = items.length + indexed.length + archived.length;
    const heading = area.parentElement;
    heading.querySelector('.fund-period')?.remove();
    const meta = note(period + (count || laterCount ?
      tr(' · ' + count + '件', ' · ' + count + (count === 1 ? ' report' : ' reports')) : ''));
    meta.classList.add('fund-period');
    heading.insertBefore(meta, area);
    const missing = gaps.find(g => ['rate_limited','news_unavailable'].includes(g.reason));
    const outsideArchive = gaps.some(g => g.reason === 'archive_limit');
    if (missing) area.append(note(word({
      rate_limited:['記事APIの利用上限に達しました。取得済みの分だけ表示します。','News rate limit reached. Only retrieved reports are shown.'],
      news_unavailable:['配信元に接続できない期間があります。再取得してください。','News coverage is incomplete. Refresh to retry.'],
    }, missing.reason)));
    else if (gaps.some(g => g.reason !== 'archive_limit') || unverified || ['partial','gap','boundary'].includes(reason))
      area.append(note(tr('取得できた範囲を表示しています。', 'Only part of this period could be verified.')));
    if (!count && !laterCount && !missing) area.append(note(reason === 'pool_changed' ? word(reasons, reason) :
      outsideArchive && result.archiveNews === undefined ? word(reasons, 'archive_limit') :
      outsideArchive && result.archiveNews === null ? tr('過去の記事を取得できませんでした。', 'Could not retrieve archived reports.') :
      result.geckoNews === null ? tr('該当する報道はなく、CoinGeckoの追加検索も利用できませんでした。',
        'No matching reports. CoinGecko news was unavailable.') :
      tr('この期間に確認できた関連記事はありません。', 'No matching reports were verified for this period.')));
    function list(cards, parent = area) {
      parent.append(...cards.slice(0, 3));
      if (cards.length > 3) parent.append(details(tr('ほか' + (cards.length - 3) + '件', 'More (' + (cards.length - 3) + ')'), ...cards.slice(3)));
    }
    list(items.map(item => headline(item)));
    if (indexed.length) {
      area.append(note(tr('CoinGecko収録の見出し · 公開日順。掲載当時の版は未確認のため、AIの講評には含めていません。',
        'Via CoinGecko · By publication date. Original versions unverified. Excluded from AI review.')));
      list(indexed.map(item => headline(item, true)));
    }
    if (archived.length) {
      if (items.length || indexed.length) area.append(note(archived.some(item => item.ref)
        ? tr('過去記事', 'Archive') : tr('過去記事（閲覧用）', 'Archive · For reading only')));
      list(archived.map(item => headline(item, true)));
    }
    if (retrospective) {
      const later = el('section', '', 'block fund-later');
      later.append(el('h4', tr('約定後7日間まで · ' + laterCount + '件',
        'Up to 7 days after · ' + laterCount + (laterCount === 1 ? ' report' : ' reports'))));
      list([...followUp.map(item => headline(item)), ...(result.archiveFollowUp ?? []).map(item => headline(item, true))], later);
      if (!laterCount) later.append(note(tr('約定後の記事は確認できませんでした。', 'No later reports were verified.')));
      area.append(later);
    } else if (historical && result.review) {
      const later = details(tr('その後7日間の報道', 'Following 7 days') + ' (' + laterCount + ')',
        note(tr('現在までの取得分です。当時の講評には含めていません。',
          'Through today. Excluded from the assessment at the selected time.')), ...followUp.map(item => headline(item)),
        ...(result.archiveFollowUp ?? []).map(item => headline(item, true)));
      later.className = 'fund-later';
      later.open = !count && laterCount > 0;
      area.append(later);
    }
    return count + laterCount;
  }

  function briefReview(ai, articles, output, result) {
    const { summary, detail, refs, retrospective } = output.synthesis ?? {};
    const trade = result.context.review?.kind === 'trade';
    ai.replaceChildren(el('h4', trade ? tr('約定時の判断', 'Decision at the fill') : tr('概要', 'Overview'), 'fund-overview'),
      el('p', summary || output.events.map(event => event.summary).join(' '), 'fund-reading'));
    if (trade) {
      const after = el('div', '', 'block fund-hindsight');
      after.append(el('h4', tr('約定後の検証', 'What followed')),
        retrospective ? el('p', retrospective.summary, 'fund-outcome') : note(result.selection.retrospective
          ? tr('まだ検証に使える市況や記事がありません。時間をおいて更新してください。',
            'No later observations or eligible reports yet. Refresh later to check again.')
          : tr('この接続では約定時の講評のみ利用できます。', 'This server only supports the assessment at the fill.')));
      ai.append(after);
    }
    if (detail) {
      const more = details(trade ? tr('約定時の判断を詳しく見る', 'Decision details') : tr('詳細', 'Details'),
        el('h4', tr('価格と出来高', 'Price and volume')), el('p', detail.market),
        el('h4', tr('記事の背景', 'News context')), el('p', detail.news),
        el('h4', tr('リスクと不確実性', 'Risks and uncertainty')), el('p', detail.risks));
      more.className = 'fund-review-detail';
      ai.append(more);
    }
    // A reader may have opened an article summary during generation.
    // Mark references in place without replacing the news or losing focus.
    for (const byline of articles.querySelectorAll('[data-fund-ref]')) {
      if (refs?.includes(byline.dataset.fundRef)) byline.append(tr(' · 講評で引用', ' · Cited'));
      if (retrospective?.refs.includes(byline.dataset.fundRef)) byline.append(tr(' · 約定後の検証で引用', ' · Cited in follow-up'));
    }
  }

  const priceFormat = new Intl.NumberFormat('en-US', { maximumSignificantDigits:7 });
  const compactUsd = new Intl.NumberFormat('en-US', { style:'currency', currency:'USD',
    notation:'compact', maximumFractionDigits:2 });
  const percent = new Intl.NumberFormat('en-US', { signDisplay:'exceptZero', maximumFractionDigits:2 });
  const ratioFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits:2 });
  const shortTime = time => utc(time).slice(0, 16) + ' UTC';
  const delta = (now, then) => now != null && then > 0 ? (now / then - 1) * 100 : null;
  function metric(value, type) {
    const number = Number(value);
    if (value == null || !Number.isFinite(number)) return null;
    const raw = priceFormat.format(number);
    const tiny = type === 'price' && /^0\.(0{3,})([1-9]\d*)$/.exec(raw);
    const sign = number < 0 ? '−' : '+';
    const small = number !== 0 && Math.abs(number) < 0.005;
    const text = type === 'change' ? (small ? sign + '<0.01' : percent.format(number)) + '%' :
      type === 'share' ? (small ? '<0.01' : ratioFormat.format(number)) + '%' :
      type === 'ratio' ? (small ? '<0.01' : number !== 1 && ratioFormat.format(number) === '1' ?
        (number < 1 ? '<1' : '>1') : ratioFormat.format(number)) + '×' :
      type === 'usd' ? (small ? '<$0.01' : compactUsd.format(number)) :
      tiny ? '$0.0' + String(tiny[1].length).replace(/\d/g, n => '₀₁₂₃₄₅₆₇₈₉'[n]) + tiny[2].slice(0,4) : '$' + raw;
    const amount = el('b', text, type === 'change' ? number > 0 ? 'up' : number < 0 ? 'down' : '' : '');
    if (type === 'price' || type === 'usd') amount.title = '$' + raw;
    if (tiny) amount.setAttribute('aria-label', '$' + raw);
    return amount;
  }

  function trendLine(day) {
    const svg = tag => document.createElementNS('http://www.w3.org/2000/svg', tag);
    const chart = svg('svg'), line = svg('polyline');
    const prices = day.map(([, price]) => price);
    const low = Math.min(...prices), high = Math.max(...prices);
    const start = day[0][0], span = day.at(-1)[0] - start;
    chart.setAttribute('viewBox','0 0 120 32');
    chart.setAttribute('role','img');
    chart.setAttribute('aria-label',tr('24時間の1時間ごとの価格推移', 'Hourly prices over 24 hours') +
      ' · $' + priceFormat.format(low) + ' – $' + priceFormat.format(high));
    chart.setAttribute('class', prices.at(-1) > prices[0] ? 'up' : prices.at(-1) < prices[0] ? 'down' : '');
    line.setAttribute('points', day.map(([at, price]) =>
      (1 + (at - start) / span * 118) + ',' + (high === low ? 16 : 29 - (price - low) / (high - low) * 26)).join(' '));
    line.setAttribute('stroke', 'currentColor');
    line.setAttribute('stroke-width', '1.8');
    line.setAttribute('stroke-linejoin', 'round');
    line.setAttribute('fill', 'none');
    chart.append(line);
    return chart;
  }

  function laterMarket(observations, current) {
    const section = el('section', '', 'block fund-follow-prices');
    section.append(el('h4', tr('約定後の市況', 'Market after the fill')));
    if (!observations.length) {
      section.append(note(tr('約定後の価格はまだ確認できません。', 'No later price observations available.')));
      return section;
    }
    const table = el('table');
    const header = table.createTHead().insertRow();
    for (const name of [tr('日時 UTC', 'Time UTC'), tr('現物価格', 'Spot'), ...(current ? [tr('約定前比', 'Change')] : []),
      tr('24h出来高', '24h vol.')]) header.append(el('th', name));
    const body = table.createTBody();
    for (const point of observations) {
      const row = body.insertRow();
      const at = el('time', utc(point.at).slice(5, 16));
      at.dateTime = new Date(point.at).toISOString();
      at.title = shortTime(point.at);
      row.insertCell().append(at);
      row.insertCell().append(metric(point.priceUsd, 'price'));
      if (current) row.insertCell().append(metric(delta(point.priceUsd, current.priceUsd), 'change'));
      row.insertCell().append(metric(point.volume24hUsd, 'usd') ?? '—');
    }
    section.append(table);
    if (current) section.append(note(tr('約定前の現物価格からの変化です。取引の損益とは異なります。',
      'Change from the spot price before the fill. This is separate from your P&L.')));
    return section;
  }

  function briefMarket(area, context, fallback, result) {
    const { current, previous } = result?.selection.coinGecko ?? {};
    const { spot, market, label } = result?.evidence ?? {};
    const trend = result?.trend ?? {};
    const bar = spot ?? fallback?.spot;
    const width = context.minutes + tr('分足', ' min');
    const pool = label || fallback?.spotSource || 'GeckoTerminal';
    const move = market?.price ?? delta(bar?.close, bar?.open);
    const relative = market?.volume ?? fallback?.relativeVolume;
    const grid = el('div', '', 'fund-stats');
    const extra = el('div', '', 'block');
    area.replaceChildren();
    function line(name, value, type, target = extra) {
      const amount = metric(value, type);
      if (!amount) return;
      const pair = el('div', '', 'pair');
      pair.append(el('span', name), amount);
      target.append(pair);
    }
    if (current) {
      const quote = el('div', '', 'fund-quote');
      const value = metric(current.priceUsd, 'price');
      value.setAttribute('aria-label', tr('現物価格 ', 'Spot price ') + (value.title || value.textContent));
      quote.append(value);
      const daily = metric(delta(current.priceUsd, previous?.priceUsd), 'change');
      if (daily) quote.append(daily, el('span', current.at - previous.at === 86_400_000 ? '24h' : '~24h', 'note'));
      if (trend.day) {
        quote.append(trendLine(trend.day));
        const prices = trend.day.map(([, price]) => price);
        line(tr('24時間安値（毎時）', '24h low · hourly samples'), Math.min(...prices), 'price');
        line(tr('24時間高値（毎時）', '24h high · hourly samples'), Math.max(...prices), 'price');
      }
      area.append(quote);
      for (const [duration, prior] of [['1h',trend.hour], ['6h',trend.sixHours], ['7d',trend.week]])
        line(duration, delta(current.priceUsd, prior), 'change', grid);
      line(tr('24時間出来高', '24h volume'), current.volume24hUsd, 'usd', grid);
      line(tr('出来高の前日比', 'Volume Δ 24h'), delta(current.volume24hUsd, previous?.volume24hUsd), 'change', grid);
      line(tr('時価総額', 'Market cap'), current.marketCapUsd, 'usd', grid);
      line(tr('時価総額の前日比', 'Market cap Δ 24h'), delta(current.marketCapUsd, previous?.marketCapUsd), 'change');
      if (current.marketCapUsd && current.volume24hUsd != null)
        line(tr('24時間出来高 / 時価総額', '24h volume / market cap'), 100 * current.volume24hUsd / current.marketCapUsd, 'share');
      if (previous) extra.append(note(tr('前日比の基準 ', 'Daily comparison from ') + shortTime(previous.at)));
    }
    if (bar) {
      const target = current ? extra : grid;
      if (current) extra.append(note(pool + ' · ' + shortTime(context.end)));
      else area.append(note(pool + ' · ' + shortTime(context.end)));
      line(width + tr('の終値', ' close'), bar.close, 'price', target);
      line(width + tr('の騰落率', ' change'), move, 'change', target);
      line(width + tr('の出来高', ' volume'), bar.volume, 'usd', target);
      line(tr('安値', 'Pool low'), bar.low, 'price');
      line(tr('高値', 'Pool high'), bar.high, 'price');
      line(tr('出来高 / 直前12本の中央値', 'Volume / prior 12-bar median'), relative, 'ratio');
      if (market?.venue) {
        const venue = market.venue;
        const kind = venue.basis === 'oracle' ? tr('オラクル', 'Oracle') : tr('先物', 'Perp');
        line(kind + ' · ' + venue.unit + tr(' 騰落率', ' change'), venue.change, 'change');
        line(kind + tr('と現物の終値乖離', ' close vs. pool'), venue.spread, 'change');
      }
    }
    if (grid.childElementCount) area.append(grid);
    if (result?.selection.retrospective) area.append(laterMarket(result.selection.retrospective.coinGecko, current));
    if (extra.childElementCount) {
      const more = details(tr('市況の詳細', 'Market details'), extra);
      more.className = 'fund-more-market';
      if (bar && current) {
        const summary = more.querySelector('summary');
        summary.append(' · ' + width + tr('の現物 ', ' pool '), metric(move, 'change') ?? '—');
        const ratio = metric(relative, 'ratio');
        if (ratio) summary.append(tr(' · 出来高 ', ' · Vol '), ratio);
      }
      area.append(more);
    }
    if (result?.review && !current && bar) area.append(note(tr('CoinGeckoの集計値は取得できませんでした。現物プールのデータを表示しています。',
      'CoinGecko totals unavailable. Showing spot pool data.')));
    if (!current && !bar) area.prepend(note(tr('対象時点の価格を取得できませんでした。', 'Price unavailable for this time.')));
  }

  function reviewConsent(reply, submit, cancel) {
    const { input, inputHash, remaining } = reply;
    const region = el('div', '', 'block fund-card');
    const approved = JSON.stringify(input, null, 2);
    const payload = el('pre', approved);
    const trade = input.review?.kind === 'trade';
    region.append(el('h3', input.asset + ' · ' + shortTime(input.market.end)),
      note(input.archive?.length || input.retrospective?.archive.length ? tr('OpenAIに市況と報道の情報を送ります。crypto.newsの過去記事から送るのは、話題の分類と日時だけです。',
        'Send market and news data to OpenAI. For archived crypto.news articles, only topic categories and timestamps are shared.') :
        input.retrospective ? tr('約定前後の市況と報道をOpenAIに送ります。', 'Send market data and reports around the fill to OpenAI.') :
        tr('OpenAIに市況と対象時点までの記事を送ります。', 'Send market data and reports available by the selected time to OpenAI.')),
      ...(trade ? [note(tr('方向と新規・決済などの区分を含みます。口座、数量、損益、正確な約定時刻は送りません。',
        'Includes direction and action. Accounts, sizes, P&L and exact fill times stay on this device.'))] : []),
      ...(remaining.standardDailyLimit === null ? [] : [
        note(tr('1回につき通常枠を1回使用します。残り', 'Each review uses one standard request. Remaining ') + remaining.standard)]),
      details(tr('送信内容を確認', 'Review what will be sent'), payload, note('SHA-256 · ' + inputHash),
        note(reply.model + ' · ' + tr('送信後は取り消せません。応答がない場合も1回分を使用します。OpenAIが不正利用監視のため通常最長30日間保持する場合があります。',
          'Sending is irreversible and counts even without a response. OpenAI may retain data for abuse monitoring for up to 30 days by default.'))));
    function run() {
      if (!region.contains(payload) || payload.textContent !== approved) return cancel('stale_snapshot');
      submit();
    }
    region.append(button(trade ? tr('この取引だけ講評', 'Review this trade once') :
      tr('今回だけ講評', 'Review once'), run, 'primary fund-submit'));
    region.append(button(tr('取り消す', 'Cancel'), cancel));
    return region;
  }

  function mount(container, { context, valid = () => true, panel = false, embedded = false, claim, demo, openPort,
    auto = false, fallback, settings, refresh }) {
    if (auto && !context.review) context = { ...context, review:{
      kind:['overview','spot'].includes(context.kind) ? 'market' : 'candle',
    } };
    const root = el('section', '', 'fundamentals block scenario');
    const info = el('div', '', 'block'), articles = el('div', '', 'block'), ai = el('div', '', 'block');
    const status = note(''), actions = el('div', '', 'fund-actions');
    status.setAttribute('role', 'status');
    const prices = el('div', '', 'block fund-prices'), priceTime = note('');
    const jump = button('', () => {
      const heading = articles.parentElement.querySelector('h3');
      heading.focus({preventScroll:true});
      heading.scrollIntoView({block:'start', container:'nearest'});
    }, 'fund-jump');
    function group(title, ...nodes) {
      const group = el('section', '', 'block');
      const heading = el('h3');
      heading.append(title);
      group.append(heading, ...nodes);
      return group;
    }
    if (auto) {
      root.className = 'fundamentals block fund-brief';
      const source = el('a', 'CoinGecko');
      source.href = 'https://www.coingecko.com/';
      source.target = '_blank';
      source.rel = 'noopener noreferrer';
      source.title = tr('市況データの提供元', 'Market data source');
      const market = group(source, priceTime, prices);
      market.classList.add('fund-market-summary');
      const news = group(tr('関連記事', 'Related news'), articles);
      news.classList.add('fund-news');
      news.firstElementChild.tabIndex = -1;
      ai.setAttribute('aria-live', 'polite');
      root.append(group(tr('AIの講評', 'AI review'), status, ai, actions, info),
        market, news);
    } else if (claim) root.append(status, ai);
    else if (!embedded) root.append(el('h3', tr('ファンダメンタル・出典', 'Fundamentals and sources')));
    if (!auto && !claim) root.append(info, status, actions, articles, ai);
    container.append(root);
    const locale = globalThis.PerpAtlasI18n.language;
    let port, result, expiry, pending, challenge, delayed;
    let toggle, reviewState, frameObserver;
    let frameVisible = window === window.top;
    const targets = new Map();
    function current() {
      return root.isConnected && !root.closest('[hidden]') && valid();
    }
    function detach() {
      const old = port;
      port = null;
      old?.disconnect();
      clearTimeout(expiry);
      clearTimeout(delayed);
      watcher.disconnect();
      frameObserver?.disconnect();
      document.removeEventListener('visibilitychange', resumeReview);
      window.removeEventListener('pagehide', reset);
      toggle?.parentElement.remove();
      toggle = reviewState = null;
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
    const watcher = new MutationObserver(() => {
      if (!current()) reset();
      else resumeReview();
    });
    function retry() {
      if (!current() || pending) return;
      if (refresh) return refresh();
      reset();
      start({ op:'search', context, locale });
    }
    function controls(code) {
      actions.replaceChildren();
      if (result && jump.textContent) actions.append(jump);
      if (settings && ['settings','permission','unauthorized','ai'].includes(code))
        actions.append(button(tr('記事・AIの接続設定', 'Connect news and AI'), settings, 'detail-action'));
      if (!claim) actions.append(button(tr('更新', 'Refresh'), retry, 'fund-search'));
      if (result?.automatic && !result.autoDefault) actions.append(button(tr('自動講評をオフ', 'Turn off auto review'), () => {
        port?.postMessage({op:'disable-auto'});
        result.automatic = false;
        controls();
      }, 'fund-disable'));
    }
    function reviewPreference() {
      const label = el('label', '', 'fund-auto');
      toggle = el('input');
      toggle.type = 'checkbox';
      toggle.checked = result.automatic;
      toggle.onchange = event => {
        if (!event.isTrusted || !current() || pending || !port || toggle.disabled) return;
        toggle.disabled = true;
        try { port.postMessage({op:toggle.checked ? 'enable-auto' : 'disable-auto'}); }
        catch { disconnected(); }
      };
      label.append(toggle, tr('自動講評', 'Auto review'));
      status.before(label);
    }
    function updatePreference(enabled, userAction) {
      result.automatic = enabled;
      if (toggle) {
        toggle.checked = enabled;
        toggle.disabled = !!pending;
      }
      // A change in another tab cannot submit an idle selection. A completed
      // or failed review is never retried by a preference or visibility change.
      if (reviewState) {
        reviewState = enabled && (userAction || reviewState === 'waiting') ? 'waiting' : 'idle';
        status.textContent = !enabled ? tr('自動講評はオフです。', 'Auto review is off.') :
          reviewState === 'idle' ? tr('次の選択から自動で講評します。', 'Auto review starts with the next selection.') :
          tr('AIの講評を準備中…', 'Preparing AI review…');
      }
      resumeReview();
    }
    // The deadline applies to sending evidence. Leave the rendered view in
    // place, including focus, open disclosures and the user's scroll position.
    function readingOnly() {
      if (!current()) return reset();
      if (!auto || !result?.autoDefault) return reset('expired');
      if (result.readOnly) return;
      clearTimeout(expiry);
      if (pending === 'auto' || reviewState === 'waiting')
        status.textContent = tr('講評を取得するには「更新」を押してください。', 'Refresh to request a review.');
      pending = challenge = reviewState = null;
      ai.removeAttribute('aria-busy');
      if (toggle) toggle.disabled = !port;
      const refreshButton = actions.querySelector('.fund-search');
      if (refreshButton) refreshButton.disabled = false;
      result = { autoDefault:true, automatic:result.automatic, readOnly:true };
    }
    function disconnected() {
      port = null;
      readingOnly();
      if (toggle) {
        toggle.checked = result.automatic;
        toggle.disabled = true;
        toggle.title = tr('更新すると設定を変更できます。', 'Refresh to change this setting.');
      }
    }
    function resumeReview() {
      const verify = pending === 'auto' && challenge;
      if (reviewState !== 'waiting' && !verify) return;
      if (!current() || Date.now() >= result.expiresAt) return readingOnly();
      if (verify && !result.automatic) {
        challenge = null;
        return port.postMessage({op:'cancel-auto', challenge:verify});
      }
      // Check twice, including after the quota request. Hold the original
      // challenge while hidden, never issue a second request on resume.
      if (document.hidden || !frameVisible || root.closest('.compact,[data-detail]') ||
          !root.checkVisibility({ visibilityProperty:true, opacityProperty:true })) return;
      if (verify) {
        challenge = null;
        return port.postMessage({op:'verified', challenge:verify});
      }
      reviewState = null;
      send({op:'auto'});
    }
    function reset(error) {
      detach();
      jump.textContent = '';
      articles.parentElement?.querySelector('.fund-period')?.remove();
      status.textContent = typeof error === 'string' ? errorText(error) : '';
      articles.replaceChildren();
      prices.replaceChildren();
      priceTime.textContent = '';
      ai.replaceChildren();
      actions.replaceChildren();
      info.replaceChildren();
      if (claim) {
        if (!error || typeof error !== 'string') status.textContent = errorText('expired');
        return;
      }
      if (auto) {
        if (error) {
          if (['expired','stale_snapshot'].includes(error)) status.textContent =
            tr('データを確認できませんでした。「更新」を押してください。', 'Could not verify the data. Choose Refresh to try again.');
          if (error === 'settings') status.textContent = tr('記事検索とAIを接続すると講評が表示されます。',
            'Connect news search and AI to see a review.');
          briefMarket(prices, context, fallback);
          const message = error === 'settings' ? tr('記事検索が未接続です。「記事・AIの接続設定」で検索を接続してください。',
            'News search is not connected. Choose Connect news and AI to enable search.') :
            error === 'rate_limited' ? tr('検索上限です。時間を置いて再取得してください。', 'Search limit reached. Try again later.') :
            ['expired','stale_snapshot'].includes(error) ? tr('記事を取得できませんでした。', 'Reports unavailable.') :
            tr('記事を取得できませんでした。上の接続状況をご確認ください。', 'News unavailable. Check the status above.');
          articles.append(note(message));
          controls(error);
        }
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
      if (auto) {
        controls(reason);
        if (reason) ai.replaceChildren(note(word(reasons, reason)));
        else if (result.autoDefault || result.automatic) {
          if (result.autoDefault) reviewPreference();
          reviewState = 'waiting';
          updatePreference(result.automatic);
        }
        else ai.replaceChildren(button(tr('講評を依頼', 'Get AI review'),
          () => send({ op:panel ? 'handoff' : 'preview' }), 'primary fund-preview'));
        return;
      }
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
      if (result?.readOnly) return;
      if (!current() || (result?.expiresAt && Date.now() >= result.expiresAt)) return readingOnly();
      pending = request.op;
      ai.setAttribute('aria-busy', 'true');
      challenge = request.challenge;
      status.textContent = request.op === 'search' ? tr('記事を検索中…', 'Searching…') :
        request.op === 'confirm' ? tr('分析中…', 'Analyzing…') : tr('根拠を確認中…', 'Checking evidence…');
      if (auto || claim) {
        if (request.op === 'auto') {
          if (toggle) toggle.disabled = true;
          actions.querySelector('.fund-search').disabled = true;
        } else actions.replaceChildren();
        if (request.op === 'search') {
          status.textContent = tr('市況と記事を取得中…', 'Loading market data and news…');
          if (fallback?.spot) briefMarket(prices, context, fallback);
          else prices.replaceChildren(note(tr('価格を取得中…', 'Loading prices…')));
          articles.replaceChildren(note(tr('関連記事を検索中…', 'Searching for relevant reports…')));
        } else if (['auto','confirm'].includes(request.op)) status.textContent = tr('AIが講評中…', 'Preparing AI review…');
      } else actions.replaceChildren(button(tr('取り消す', 'Cancel'), close));
      if (request.op !== 'handoff') ai.replaceChildren();
      try { port.postMessage(request); } catch { disconnected(); }
    }
    function onReply(reply) {
      if (!current() || reply.op === 'invalidate') return reset();
      if (reply.op === 'reading') return readingOnly();
      if (reply.op === 'error' && reply.erase) return reset(reply.code);
      if (result?.expiresAt && Date.now() >= result.expiresAt) {
        readingOnly();
        if (!result) return;
      }
      if (reply.op === 'auto-setting') {
        if (!auto || !result?.autoDefault) return;
        if (reply.failed) {
          if (reviewState) reviewState = 'idle';
          updatePreference(reply.automatic, false);
          status.textContent = tr('自動講評の設定を保存できませんでした。', 'Could not save the auto review setting.');
          return;
        }
        updatePreference(reply.automatic, reply.userAction);
        if (result.readOnly && !ai.childElementCount) status.textContent = reply.automatic ?
          tr('次の更新から自動で講評します。', 'Auto review starts with the next refresh.') :
          tr('自動講評はオフです。', 'Auto review is off.');
        else if (!reviewState && !pending) status.textContent = '';
        return;
      }
      if (result?.readOnly) return;
      if (reply.op === 'verify') {
        if (pending === 'auto') {
          challenge = reply.challenge;
          return resumeReview();
        }
        if (pending !== 'confirm' || !challenge || reply.challenge !== challenge) return reset('stale_snapshot');
        challenge = null;
        port.postMessage({ op: 'verified', challenge: reply.challenge });
        return;
      }
      const operation = pending;
      pending = null;
      if (toggle) toggle.disabled = false;
      ai.removeAttribute('aria-busy');
      status.textContent = '';
      if (!auto && !claim) actions.replaceChildren(button(tr('閉じる', 'Close'), close));
      if (reply.op === 'error') {
        if (auto && reply.code === 'settings' && reply.fallback) fallback = reply.fallback;
        if (!result) return reset(reply.code);
        // Keep the licensed originals visible and put the failure where
        // the preview was. The consumed challenge must never be retried.
        const failure = el('p', errorText(reply.code, operation), 'fund-error');
        failure.setAttribute('role', 'alert');
        failure.tabIndex = -1;
        ai.replaceChildren(failure);
        if (auto) controls(reply.code);
        else if (!claim) ai.append(button(tr('検索条件に戻る', 'Back to search'), () => {
          reset();
          actions.querySelector('.fund-search')?.focus();
        }));
        if (operation !== 'auto') failure.focus();
        return;
      }
      if (reply.op === 'articles') {
        result = reply;
        if (reply.expiresAt) expiry = setTimeout(readingOnly, Math.max(0, reply.expiresAt - Date.now()));
        if (auto) {
          if (Number.isFinite(reply.fetchedAt))
            info.append(note(tr('取得 ', 'Fetched ') + utc(reply.fetchedAt).slice(0, 19) + ' UTC'));
          const observation = result.selection.coinGecko?.current;
          priceTime.textContent = observation ? (result.selection.retrospective ? tr('約定前 · ', 'Before · ') : '') +
            shortTime(observation.at) : '';
          briefMarket(prices, context, fallback, result);
          const count = briefNews(articles, result);
          if (count) jump.textContent = tr('関連記事 ' + count + '件 ↓', 'Related news (' + count + ') ↓');
          return showAI();
        }
        if (claim && reply.context.review) return send({op:'preview'});
        if (claim) root.append(articles);
        articles.replaceChildren(sources(reply, demo, targets), marketView(reply.evidence, targets));
        if (reply.selection.coinGecko) articles.append(coinGeckoView(reply.selection, targets));
        if (claim) return send({op:'preview'});
        status.textContent = tr('検索結果', 'Search results');
        showAI();
      } else if (reply.op === 'cancelled' && auto) {
        if (operation === 'auto') {
          reviewState = 'idle';
          updatePreference(reply.automatic);
          controls();
        } else showAI();
      } else if (reply.op === 'opened' && panel && operation === 'handoff') {
        if (auto) showAI();
        else status.textContent = tr('検索結果', 'Search results');
        // A different detail may have opened while the worker rechecked the source.
        if (!root.closest('[data-detail]')) globalThis.PerpAtlasDetails.open(reply.url);
      } else if (reply.op === 'submitted' && panel) {
        if (auto) {
          status.textContent = tr('AIが講評中…', 'Preparing AI review…');
          actions.replaceChildren();
          ai.replaceChildren();
          return;
        }
        ai.replaceChildren(note(tr('送信済みです。もう一度分析するには再検索してください。',
          'Sent. Search again for a new analysis.')), button(tr('検索条件に戻る', 'Back to search'), close));
      } else if (reply.op === 'preview' && !panel) {
        if (auto || claim) {
          ai.replaceChildren(reviewConsent(reply,
            () => send({op:'confirm', challenge:reply.challenge}),
            reason => reason ? reset(reason) : claim ? close() : send({op:'cancel'})));
          ai.querySelector('button')?.focus({preventScroll:true});
          return;
        }
        ai.replaceChildren(confirmation(reply, demo,
          () => send({ op: 'confirm', challenge: reply.challenge }), reason => reason ? reset(reason) : close()));
        const heading = ai.querySelector('h3');
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
        ai.scrollIntoView({ block: 'start' });
      } else if (reply.op === 'result' && (auto || (claim && result.context.review))) {
        if (claim) return close();
        briefReview(ai, articles, reply.output, result);
        updatePreference(reply.automatic);
        if (operation === 'auto') actions.querySelector('.fund-search').disabled = false;
        else controls();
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
        session.onDisconnect.addListener(() => { if (port === session) disconnected(); });
        // Watch the ancestry including the shadow host, without monitoring
        // all unrelated updates to the exchange order book.
        for (let node = root; node; node = node.parentNode || node.host) {
          watcher.observe(node, { childList: true, attributes: true, attributeFilter: ['hidden','class','data-detail','open'] });
        }
        if (auto) {
          document.addEventListener('visibilitychange', resumeReview);
          if (window !== window.top) {
            frameVisible = false;
            frameObserver = new IntersectionObserver(([entry]) => {
              frameVisible = entry.isIntersecting;
              resumeReview();
            });
            frameObserver.observe(document.documentElement);
          }
        }
        window.addEventListener('pagehide', reset);
        send(request);
      } catch { reset('offline'); }
    }
    if (claim) start({ op: 'claim', token: claim });
    else if (auto) {
      // Moving across chart bars or changing a market in quick succession
      // should only request the selection the user settles on.
      status.textContent = tr('市況と記事を取得中…', 'Loading market data and news…');
      delayed = setTimeout(() => start({ op:'search', context, locale }), 220);
    }
    else reset();
    return dispose;
  }
  globalThis.PerpAtlasFundamentals = Object.freeze({ mount, errorText, portName, tradeContext, tradeActionLabel });
})();
