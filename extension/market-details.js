const ROOT = 'http://127.0.0.1:8787/v1/';
const MARKET = 'orca-sol-usdc';
const INTERVAL = 300000;
const active = new WeakMap();
const utc = (value) =>
  Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15
    ? new Date(value).toISOString().slice(0, 19).replace('T', ' ') + ' UTC'
    : '時刻不明';

const names = {
  spotReturnPct: '現物の騰落率 (%)',
  perpReturnPct: '先物の騰落率 (%)',
  volumeVsMedianRatio: '現物出来高の中央値比 (倍)',
  baselineBarCount: '出来高比較に使った足 (本)',
  evaluatedCount: '参考試算の評価件数 (件)',
};

// Build a fresh payload exclusively from the public market context. In
// particular the user's journal, sizing and price levels are never serialized.
export function commentaryInput(selectedTime, context, sim, interval = INTERVAL) {
  const asOf = selectedTime + interval;
  if (
    !Number.isSafeInteger(selectedTime) ||
    selectedTime < 0 ||
    !Number.isSafeInteger(interval) || interval <= 0 || interval > 86_400_000 ||
    (interval !== 60_000 && interval % INTERVAL !== 0) || selectedTime % interval !== 0 ||
    asOf > Date.now() ||
    context?.time !== selectedTime
  )
    return null;
  const metrics = {};
  for (const [key, value] of [
    ['spotReturnPct', context.spotChangePct],
    ['perpReturnPct', context.perpChangePct],
    ['volumeVsMedianRatio', context.volumeRatio],
  ]) {
    if (!Number.isFinite(value) || Math.abs(value) >= 1e21 || (key === 'volumeVsMedianRatio' && value < 0))
      continue;
    metrics[key] = value.toFixed(6).replace(/\.?0+$/, '') || '0';
  }
  if (Object.hasOwn(metrics, 'volumeVsMedianRatio')) metrics.baselineBarCount = 12;
  if (Number.isSafeInteger(sim?.evaluated) && sim.evaluated >= 0) metrics.evaluatedCount = sim.evaluated;
  return Object.keys(metrics).length ? { market: MARKET, asOf, metrics } : null;
}

function validatedReply(reply, sent) {
  if (
    typeof reply?.text !== 'string' ||
    !reply.text.trim() ||
    [...reply.text].length > 240 ||
    /[<>\u0000-\u001f]/u.test(reply.text) ||
    !Array.isArray(reply.evidence) ||
    !reply.evidence.length ||
    !reply.evidence.every((k) => typeof k === 'string' && Object.hasOwn(sent.metrics, k))
  ) {
    throw new Error('短評の本文または指標の対応を確認できません。');
  }
  return { text: reply.text.trim(), evidence: [...new Set(reply.evidence)] };
}

async function localRequest(fetcher, route, options, lifetime) {
  let response;
  try {
    response = await fetcher(ROOT + route, {
      ...options,
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([lifetime, AbortSignal.timeout(18000)]),
    });
  } catch {
    throw new Error('ローカル市場APIに接続できません。');
  }
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    if (error.code === 'commentary_disabled') throw new Error('ローカルサーバーの短評機能は無効です。');
    throw new Error('ローカル市場APIの応答は HTTP ' + response.status + ' でした。');
  }
  return response.json();
}

function element(doc, tag, text) {
  const node = doc.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function snapshotLines(doc, response) {
  if (
    response?.market !== MARKET ||
    response.priceKind !== 'coin_aggregate' ||
    !Array.isArray(response.data)
  ) {
    throw new Error('市場指標の応答を読み取れません。');
  }
  const labels = { spot_price: 'SOL の集計現物価格', coin_volume_24h: 'SOL の24時間出来高' };
  const lines = [];
  for (const metric of response.data) {
    if (
      !metric ||
      !Object.hasOwn(labels, metric.kind) ||
      metric.unit !== 'USD' ||
      typeof metric.value !== 'string' ||
      !Number.isFinite(Number(metric.value))
    )
      continue;
    lines.push(
      element(doc, 'p', labels[metric.kind] + '　' + metric.value + ' USD　' + utc(metric.observedAt))
    );
  }
  if (!lines.length) lines.push(element(doc, 'p', '現在の現物価格と出来高を照会できませんでした。'));
  lines.push(
    element(
      doc,
      'small',
      'CoinGecko · 銘柄全体 · 取得 ' +
        utc(response.fetchedAt) +
        (response.freshness === 'stale' ? ' · 期限切れの値' : '')
    )
  );
  return lines;
}

function materialLines(doc, response, from, cutoff) {
  if (response?.market !== MARKET || response.knownThrough !== cutoff || !Array.isArray(response.data)) {
    throw new Error('記事の応答を読み取れません。');
  }
  const lines = [];
  for (const item of response.data) {
    if (
      !item ||
      typeof item.title !== 'string' ||
      typeof item.source !== 'string' ||
      !Number.isSafeInteger(item.publishedAt) ||
      item.publishedAt < from ||
      item.publishedAt > cutoff ||
      !Number.isSafeInteger(item.versionAvailableAt) ||
      item.versionAvailableAt > cutoff
    )
      continue;
    let url;
    try {
      url = new URL(item.url);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' || url.username || url.password) continue;
    const link = element(doc, 'a', item.title);
    link.href = url.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    const row = element(doc, 'p', utc(item.publishedAt) + ' · ' + item.source + '　');
    row.append(link);
    lines.push(row);
  }
  if (!lines.length)
    lines.push(
      element(
        doc,
        'p',
        response.coverage === 'complete' && response.freshness === 'fresh'
          ? '選択足の時間内に公表された材料を特定できませんでした。'
          : 'この時間帯の材料を照会できませんでした。'
      )
    );
  lines.push(
    element(
      doc,
      'small',
      'CoinGecko · 公開時刻の上限 ' +
        utc(cutoff) +
        (response.coverage !== 'complete' ? ' · 収録範囲に欠損あり' : '') +
        (response.freshness === 'stale' ? ' · 期限切れの値' : '')
    )
  );
  return lines;
}

export function renderMarketDetails(
  container,
  { data, selectedTime, context, nativeContext, provider, sim, fetcher = globalThis.fetch }
) {
  active.get(container)?.abort();
  container.replaceChildren();
  container.hidden = !(
    provider === 'local' &&
    data?.mode === 'live' &&
    data.symbol === 'SOL' &&
    Number.isSafeInteger(selectedTime) &&
    selectedTime >= 0 &&
    selectedTime % INTERVAL === 0 &&
    selectedTime + INTERVAL <= Date.now()
  );
  if (container.hidden) return;
  const controller = new AbortController();
  active.set(container, controller);
  const doc = container.ownerDocument;
  const cutoff = nativeContext?.end ?? selectedTime + INTERVAL;
  const intervalStart = nativeContext?.start ?? selectedTime;
  const minutes = (cutoff - intervalStart) / 60_000;
  const base = 'markets/' + MARKET + '/';
  const create = (tag, text) => element(doc, tag, text);
  const section = create('details');
  section.append(create('summary', '現物市場・公開記事・短評'));
  container.append(section);

  function action(label, request) {
    const button = create('button', label);
    button.type = 'button';
    const output = create('div');
    output.setAttribute('aria-live', 'polite');
    section.append(button, output);
    button.onclick = async () => {
      if (controller.signal.aborted || button.disabled) return;
      button.disabled = true;
      output.replaceChildren(create('p', '取得中…'));
      try {
        const nodes = await request();
        if (!controller.signal.aborted) output.replaceChildren(...nodes);
      } catch (err) {
        if (!controller.signal.aborted) output.replaceChildren(create('p', err.message));
      } finally {
        if (!controller.signal.aborted) button.disabled = false;
      }
    };
  }
  action('現在の現物市場を照会', async () =>
    snapshotLines(doc, await localRequest(fetcher, base + 'snapshot?quote=USD', {}, controller.signal))
  );
  action('選択した' + minutes + '分間の公開記事を照会', async () => {
    const query = new URLSearchParams({ from: intervalStart, to: cutoff + 1, knownThrough: cutoff });
    return materialLines(
      doc,
      await localRequest(fetcher, base + 'materials?' + query, {}, controller.signal),
      intervalStart,
      cutoff
    );
  });

  const change = (bar) => bar && (bar.close / bar.open - 1) * 100;
  const metrics = nativeContext ? {
    time: intervalStart,
    spotChangePct: change(nativeContext.spot),
    perpChangePct: change(nativeContext.perp),
    volumeRatio: nativeContext.volumeRatio,
  } : context;
  const input = commentaryInput(intervalStart, metrics, sim, cutoff - intervalStart);
  if (!input) return;
  const label = create('label');
  const check = create('input');
  check.type = 'checkbox';
  label.append(check, create('span', '選択足のAI短評を有効にする'));
  const preview = create('div');
  preview.hidden = true;
  const send = create('button', 'この内容で短評を取得');
  send.type = 'button';
  const result = create('div');
  result.setAttribute('aria-live', 'polite');
  preview.append(create('p', '選択した' + minutes + '分足の短評。ローカルサーバーから OpenAI に送る値　' + MARKET + ' · ' + utc(cutoff)));
  for (const [key, value] of Object.entries(input.metrics))
    preview.append(create('small', names[key] + '　' + value));
  preview.append(send, result);
  section.append(label, preview);
  let pending;
  check.onchange = () => {
    pending?.abort();
    preview.hidden = !check.checked;
    result.replaceChildren();
    send.disabled = false;
  };
  send.onclick = async () => {
    if (!check.checked || send.disabled || controller.signal.aborted) return;
    pending = new AbortController();
    const signal = AbortSignal.any([pending.signal, controller.signal]);
    send.disabled = true;
    result.replaceChildren(create('p', '短評を取得中…'));
    try {
      const reply = await localRequest(
        fetcher,
        'commentaries',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input),
        },
        signal
      );
      if (signal.aborted || !check.checked) return;
      const checked = validatedReply(reply, input);
      result.replaceChildren(
        create('p', checked.text),
        create('small', '根拠　' + checked.evidence.map((k) => names[k] + ' ' + input.metrics[k]).join(' · '))
      );
    } catch (err) {
      if (!signal.aborted) result.replaceChildren(create('p', '短評を取得できませんでした。' + err.message));
    } finally {
      if (!signal.aborted) send.disabled = false;
    }
  };
}
