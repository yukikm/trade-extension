import { tr } from './i18n.js';
import { isMarketSymbol } from './markets.js';
import { formatVolumeRatio } from './spot-regime.js';
import { loadSpotWindow } from './market.js';
import { readCandleNews } from './candle-news.js';
import { HOUR, newsTimeline, peerAssets } from './news-timeline.js';

const times = {
  before:['変化に先行。時間順だけでは原因を特定できません。','Preceded the move. Timing alone cannot establish cause.'],
  after:['値動きの後。変化開始の根拠にできません。','After the move. This version cannot explain its onset.'],
  overlap:['同じ5分足。前後関係は不明です。','Within the same five-minute candle. Order is unresolved.'],
  unknown:['変化開始を確認できません。','The onset could not be verified.'],
};
const notes = {
  fetch:['記事照会に失敗しました。記事の接続設定と利用枠を確認してください。','News lookup failed. Check news access and quota.'],
  coverage:['記事の収録期間・版・鮮度が不完全です。','Article coverage, revisions or freshness are incomplete.'],
  none:['この期間に照合できる記事はありません。','No matching articles in the interval.'],
  prices:['現物または取引所の確定足が欠けています。','Closed spot or exchange candles are missing.'],
  flat:['0.5%に達した足がありません。','Neither series reached the 0.5% threshold.'],
  overlap:['最初の確認版と値動きが同じ5分足にあり、前後関係が不明なためAI比較を保留します。',
    'The earliest verified version and the move fall in the same five-minute candle. Their order is unknown, so the AI comparison is withheld.'],
  peers:['比較市場の確定足が不足しています。','Peer market candles are incomplete.'],
  volume:['変化時の出来高または比較用の中央値を確認できません。','Volume or its historical median is unavailable.'],
  market:['他銘柄にも同方向の動きがあります。市場共通の要因も考えられます。','A peer moved in the same direction. A shared market factor is possible.'],
  quiet:['出来高は直前の中央値以下です。取引の急増は確認できません。','Volume did not exceed its preceding median. A surge is unsupported.'],
  opposite:['現物と取引所の変化方向が逆です。','Spot and exchange moves have opposite signs.'],
  multiple:['配信の重複を除いても候補が複数あり、1件には絞れません。','Multiple distinct items remain. A single explanation cannot be isolated.'],
};
const utc = t => new Date(t).toISOString().replace('T',' ').replace('.000Z',' UTC');
const pct = n => (n > 0 ? '+' : '') + n.toFixed(3) + '%';

export function renderNewsTimeline(root, report) {
  const node = (tag,text) => Object.assign(root.ownerDocument.createElement(tag), {textContent:text});
  const p = text => node('p',text);
  root.replaceChildren(p(tr('変化開始は区間始値から終値が初めて±0.5%に達した5分足、出来高比は直前12本の中央値比です。',
    'The first five-minute close at least 0.5% from the opening price marks the move. Volume is relative to the prior 12-bar median.')));
  const price = (name,series) => {
    const m = series?.move;
    const detail = m ? utc(m.start) + ' – ' + utc(m.end) + ' · ' + pct(m.change) +
      tr(' · 出来高 ', ' · Volume ') + (m.ratio == null ? '—' : formatVolumeRatio(m.ratio) + '×')
      : series ? tr('閾値未到達','Below threshold') : tr('欠損','Missing');
    root.append(p(name + ' · ' + detail + (series ? tr(' · 1時間 ', ' · 1 hour ') + pct(series.change) : '')));
  };
  price(report.symbol + tr(' 現物',' spot'), report.spot);
  price(report.symbol + (report.priceBasis === 'oracle' ? tr(' オラクル（約定価格未確認）',' oracle (fills unverified)') :
    tr(' 先物',' perpetual')),report.perp);
  root.append(node('strong',tr('他2銘柄の現物で見る市場の動き（市場全体の指数ではありません）',
    'Market context from two other spot assets (a proxy, not a broad index)')));
  for (const {asset,result} of report.market) price(asset,result);
  root.append(p(tr('配信時刻が未記録の足は終了時に利用可能と仮定します。','Candles without delivery timestamps are assumed available at close.')));
  for (const item of report.articles) {
    const link = node('a',item.source + ' · ' + item.title);
    link.href = item.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.dir = 'auto';
    root.append(link,p(tr('初回公開 ', 'Published ') + utc(item.publishedAt) +
      tr(' · 発行元更新 ', ' · Publisher update ') + (item.publisherRevision == null ? '—' : utc(item.publisherRevision)) +
      tr(' · この版の利用可能時刻 ', ' · Version available ') + utc(item.versionAvailableAt) +
      tr(' · 取得 ', ' · Retrieved ') + utc(item.observedAt) +
      (item.observedAt > report.end ? tr('（締切後に発行元の版を照合）',' (publisher version verified retrospectively)') : '')),
      p(tr(...times[item.relation])));
  }
  root.append(node('strong',tr('反証と別の可能性','Counterevidence and alternatives')),
    p(tr('個別の注文や流動性の変化も考えられます。記事との因果関係は未確認です。',
      'Order flow or liquidity changes may also matter. A causal link to any article is unverified.')));
  for (const key of report.alternatives) root.append(p(tr(...notes[key])));
  if (report.reasons.length) root.append(node('strong',tr('判定保留','Inconclusive')));
  for (const key of report.reasons) root.append(p(tr(...notes[key])));
}

export function initNewsTimeline(root, {readNews = readCandleNews, readSpot = loadSpotWindow, changed = () => {}} = {}) {
  let request, evidence = null, generation = 0;
  const node = (tag,text) => Object.assign(root.ownerDocument.createElement(tag),{textContent:text});
  root.ontoggle = () => {
    if (!root.open) {
      request?.abort(); request=null; evidence=null;
      root.querySelector('button')?.removeAttribute('disabled');
      root.querySelector('[role="status"]')?.replaceChildren();
      root.querySelector('[data-timeline-output]')?.replaceChildren();
    }
    changed();
  };
  function update(data, cutoff) {
    request?.abort();
    request = null;
    generation++;
    evidence = null;
    changed();
    root.hidden = true;
    root.replaceChildren();
    if (data?.mode !== 'live' || !Number.isSafeInteger(cutoff) || cutoff > Date.now() ||
        cutoff < Date.UTC(2020,0,1) + HOUR || !isMarketSymbol(data.symbol)) return;
    const end = Math.floor(cutoff / HOUR) * HOUR;
    const label = data.symbol + ' · ' + utc(end-HOUR) + ' – ' + utc(end);
    const output = node('div',''), status = node('p','');
    status.setAttribute('role','status');
    output.setAttribute('data-timeline-output','');
    const button = node('button',tr('公開記事と比較市場を照会','Get news and peer prices'));
    button.type = 'button';
    root.append(node('summary',tr('ニュースと値動きの時間比較','News and price timeline')),
      node('p',tr('選択時点までに閉じた直近のUTC時間足 ','Last complete UTC hour at selection · ') + label),
      node('p',tr('記事APIに対象市場と時間帯、GeckoTerminalに比較対象の公開プールと時間帯を送ります。見出しや本文はAIに送りません。',
        'The news API receives the market and interval. GeckoTerminal receives public peer pools and times. No headlines or article bodies go to AI.')),
      button,status,output);
    root.hidden = false;
    const own = generation;
    button.onclick = async event => {
      if (!event.isTrusted || own !== generation || button.disabled || !root.open || root.hidden) return;
      const controller = request = new AbortController();
      evidence = null;
      changed();
      button.disabled = true;
      output.replaceChildren();
      status.textContent = tr('照会中…','Loading…');
      try {
        const news = await readNews(data.symbol,{start:end-HOUR, minutes:60});
        if (controller.signal.aborted) return;
        const peers = {};
        if (news?.status === 'ok') await Promise.all(peerAssets(data.symbol).map(async asset => {
          try { peers[asset] = await readSpot(end, {asset, count:24, signal:controller.signal}); }
          catch { peers[asset] = []; }
        }));
        if (controller.signal.aborted || !root.isConnected || root.hidden) return;
        const report = newsTimeline({ ...data, end, news, peers });
        renderNewsTimeline(output,report);
        if (report.values) evidence = {values:report.values, revision:crypto.randomUUID(), report};
        status.textContent = '';
      } catch {
        if (!controller.signal.aborted) status.textContent = tr(...notes.fetch);
      } finally {
        if (!controller.signal.aborted) { button.disabled = false; changed(); }
      }
    };
  }
  return {update, evidence:() => root.isConnected && root.open && !root.hidden ? evidence : null};
}
