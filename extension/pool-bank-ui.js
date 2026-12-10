import { textAmount } from './decimal.js';
import { GMTRADE_POOLS, gmtradeSymbol } from './gmtrade-settlement.js';
import { captureJupiterBank, jupiterBankFees, readJupiterBank } from './jupiter-pool-bank.js';
import { observeGmPool, gmBankPair } from './gm-pool-state.js';
import { compareBankReceipt, poolQuoteBytes } from './pool-quotes.js';
import { tr } from './i18n.js';

const el = (tag, text = '') => Object.assign(document.createElement(tag), { textContent:text });
function bankError(error) {
  return ({
    bank_size:tr('大小の異なる正のUSD元本をmicro-USD単位で指定し、口座の1建玉上限を確認してください。',
      'Use distinct positive micro-USD notionals within the custody’s position limit.'),
    bank_clock:tr('finalized slotとチェーン時刻を確認できません。', 'Cannot verify the finalized slot and chain time.'),
    bank_oracle:tr('オラクル価格または公表時刻を確認できません。', 'Oracle price or publication time is unavailable.'),
    bank_model:tr('この口座の価格影響パラメータは計算対象外です。', 'Unsupported custody price-impact parameters.'),
    bank_layout:tr('プール、mint、プログラムまたは口座レイアウトを照合できません。', 'Cannot verify the pool, mint, program or account layout.'),
    bank_rpc:tr('finalized RPCの応答を取得できません。', 'Finalized RPC response unavailable.'),
  })[error?.message] || error?.message || tr('取得できませんでした。', 'Observation unavailable.');
}

export function mountPoolBank(panel, journal, reasons) {
  const group = el('section'), heading = el('h3', tr('同じSolana slotで2サイズを再計算', 'Recalculate both sizes at one Solana slot'));
  const pool = el('select'), collateral = el('select'), acquire = el('button', tr('現在の公開プール状態を取得', 'Read current public pool state'));
  const upload = el('input'), save = el('button', tr('この公開状態を保存', 'Save this public state')), output = el('div');
  const poolLabel = el('label', tr('プール ', 'Pool ')), collateralLabel = el('label', tr('担保 ', 'Collateral '));
  const fileLabel = el('label', tr('保存した公開口座を再計算 ', 'Replay a saved public account snapshot '));
  acquire.type = save.type = 'button'; upload.type = 'file'; upload.accept = '.json,application/json';
  poolLabel.append(pool); collateralLabel.append(collateral); fileLabel.append(upload);
  output.setAttribute('role','status');
  group.append(heading, poolLabel, collateralLabel, acquire, fileLabel, save, output); panel.append(group);
  let venue, symbol, draft, capture, error, pending = false, generation = 0;
  const sizes = () => [draft?.notional, draft?.compareNotional];
  const gmOptions = () => ({ pool:pool.value, collateral:collateral.value, side:draft.side, sizes:sizes() });
  let selectionScope, references = [];
  const clear = () => { selectionScope = null; references = []; generation++; capture = undefined; error = ''; pending = false; upload.value = ''; };
  function collaterals() {
    const labels = /\[([^\]]+)\]/.exec(GMTRADE_POOLS.get(pool.value) || '');
    collateral.replaceChildren(...[...new Set(labels?.[1].split('-') || [])].map(t => new Option(t, t)));
  }
  function compareReceipts(scope, snapshot, quotes) {
    const key = JSON.stringify([scope, snapshot.slot, ...quotes.map(q => q.size)]);
    if (selectionScope !== key) { selectionScope = key; references = []; }
    let positions;
    try { positions = journal()?.nativePositions; } catch { /* Show unavailable history. */ }
    if (!Array.isArray(positions)) positions = [];
    const choices = new Map();
    for (const p of positions) {
      if (!p?.native || p.venue !== venue || p.side !== scope.side || p.symbol !== symbol) continue;
      const ev = p.events?.[0], position = p.positionId ?? p.position;
      if (!ev?.id || !p.account || !position || !Number.isSafeInteger(ev.time)) continue;
      const reference = { account:p.account, position, event:ev.id };
      choices.set(JSON.stringify(reference), new Date(ev.time).toISOString() + ' · ' +
        (ev.sizeUsd ?? ev.afterUsd ?? '—') + ' USD · ' + p.account + ' · ' + ev.id);
    }
    const labels = {
      price: venue === 'jupiter' ? tr('執行単価 (USD / 原資産)', 'Execution price (USD / asset)') :
        tr('執行単価 (USD / 指数最小単位)', 'Execution price (USD / index atom)'),
      openingFee:tr('借入を除く新規手数料 (USD)', 'Opening fee excluding borrow (USD)'),
      impactFee:tr('価格影響手数料の内数 (USD)', 'Impact component of opening fee (USD)'),
      impact:tr('執行価格に含む価格影響 (USD)', 'Impact included in execution price (USD)'),
      fee:tr('注文手数料 (USD、見積りは割引前)', 'Order fee (USD, estimate before discounts)'),
      feeAtoms:tr('注文手数料（担保最小単位）', 'Order fee (collateral atoms)'),
      quantity:tr('成立数量（指数最小単位）', 'Filled size (index atoms)'),
    };
    let matched = 0;
    for (const [leg, q] of quotes.entries()) {
      const label = el('label', q.size + ' USD · ' + tr('照合する入口明細 ', 'Opening receipt to compare '));
      const select = el('select'), ref = references[leg];
      select.append(new Option(tr('明細を選択', 'Select a receipt'), ''));
      for (const [id, title] of choices) select.add(new Option(title,id));
      if (ref && !choices.has(JSON.stringify(ref)))
        select.add(new Option(tr('選択した明細は履歴にありません', 'Selected receipt is no longer in history'),JSON.stringify(ref)));
      select.value = ref ? JSON.stringify(ref) : '';
      select.onchange = () => { references[leg] = select.value ? JSON.parse(select.value) : null; render(); };
      label.append(select); output.append(label);
      const result = compareBankReceipt(scope,snapshot,q,ref,positions);
      if (result.reason) {
        output.append(el('p',reasons()[!ref && !choices.size ? 'no_history' : result.reason]));
        continue;
      }
      matched++;
      const table = el('table'); table.className = 'numbers';
      const header = table.createTHead().insertRow();
      for (const t of [tr('項目', 'Field'),tr('同じslotの試算', 'Bank estimate'),tr('実明細', 'Receipt'),
        tr('差（実明細 − 試算）', 'Difference (receipt − estimate)')]) header.append(el('th',t));
      const body = table.createTBody(), missing = tr('未確認', 'Unverified');
      for (const [kind, field] of Object.entries(result.fields)) {
        body.insertRow().append(el('th',labels[kind]), ...[field.estimated,field.actual,field.delta].map(v => el('td',v ?? missing)));
      }
      output.append(el('p',new Date(result.at).toISOString()),table);
    }
    output.append(el('p',tr('このバンクの見積りに対応する入口明細 ', 'Opening receipts matched to this bank ') + matched + '/' + quotes.length));
  }
  function render() {
    const jupiter = venue === 'jupiter';
    poolLabel.hidden = collateralLabel.hidden = jupiter;
    save.hidden = !capture; acquire.disabled = pending || !draft;
    output.replaceChildren();
    if (pending || error) { output.append(el('p', error || tr('公開口座を読込中…', 'Reading public accounts…'))); return; }
    if (!capture || !draft) return;
    try {
      if (jupiter) {
        const state = readJupiterBank(capture, symbol, draft.side);
        output.append(el('p', 'JLP · Slot ' + state.slot + ' · ' + new Date(state.at).toISOString() +
          ' · ' + tr('担保 ', 'Collateral ') + state.collateral),
          el('p', tr('Dovesオラクル ', 'Doves oracle ') + textAmount(state.asset.price) + ' USD / ' + symbol +
          ' · ' + new Date(state.asset.oracleTime).toISOString()),
          el('p', tr('担保プールの未ロック資産のオラクル評価 ', 'Oracle value of unlocked collateral-pool assets ') +
          textAmount(state.liquidity) + ' USD'));
        const quotes = jupiterBankFees(state,draft);
        for (const q of quotes)
          output.append(el('p', q.size + ' USD · ' + tr('新規手数料合計 ', 'Opening fee total ') + q.fee + ' USD · ' +
            tr('うちサイズ別価格影響手数料 ', 'including size-dependent impact fee ') + q.impact + ' USD'));
        output.append(el('p', tr('JupiterのHTTP見積りはbank slotを返さないため、この料金試算の執行単価は未確認です。',
          'Jupiter’s HTTP quote omits its bank slot. The model execution price is unverified.')));
        compareReceipts({ venue,symbol,side:draft.side,pool:'JLP',collateral:state.collateralMint },state,quotes);
      } else {
        const result = gmBankPair(capture,gmOptions());
        output.append(el('p', GMTRADE_POOLS.get(result.pool) + ' · Slot ' + result.slot + ' · ' + new Date(result.at).toISOString()),
          el('p', tr('建玉USD（ロング・ショート） ', 'Open interest in USD (long / short) ') +
            result.longOpenUsd + ' / ' + result.shortOpenUsd),
          el('p', tr('同方向の建玉上限までの余額 (USD) ', 'Remaining open-interest capacity for this side (USD) ') +
            result.openInterestHeadroomUsd));
        for (const [label, value] of [[tr('同方向プールの資産時価 (USD)', 'Pool asset value for this side (USD)'),result.poolLiquidityUsd],
          [tr('準備金上限 (USD)', 'Reserve limit (USD)'),result.reserveLimitUsd]]) {
          output.append(el('p', label + ' ' + (value ?? '—')));
        }
        if (result.oracleMin != null && result.oracleMax != null)
          output.append(el('p', tr('オラクル USD / 指数トークン最小単位 ', 'Oracle USD / index atom ') + result.oracleMin + ' – ' + result.oracleMax));
        for (const q of result.quotes) {
          const lines = [q.size + ' USD'];
          for (const [label, value] of [[tr('価格影響 (USD)', 'Impact (USD)'),q.impactUsd],
            [tr('割引前の注文手数料 (USD)', 'Order fee before discounts (USD)'),q.feeUsd],
            [tr('担保建て手数料の最小単位数', 'Fee in collateral atoms'),q.feeCollateralAtoms], [tr('執行単価 (USD / 最小単位)', 'Execution price (USD / atom)'),q.executionPricePerAtom],
            [tr('指数トークン最小単位数', 'Index token atoms'),q.quantityAtoms]])
            lines.push(label + ' ' + (value ?? '—'));
          output.append(el('p', lines.join(' · ')));
          for (const reason of q.reasons) output.append(el('p',reason));
        }
        compareReceipts({ venue,symbol,side:result.side,pool:result.pool,collateral:result.collateral },result,result.quotes);
      }
    } catch (e) { output.append(el('p', bankError(e))); }
  }
  pool.onchange = () => { clear(); collaterals(); render(); };
  collateral.onchange = render;
  acquire.onclick = async () => {
    clear();
    const id = generation, selected = { symbol, side:draft.side }, gm = gmOptions();
    pending = true; render();
    try {
      const allowed = await chrome.permissions.request({origins:['https://api.mainnet-beta.solana.com/*']});
      if (id !== generation) return;
      if (!allowed) throw Error(tr('公開RPCへの接続が許可されていません。', 'Public RPC access was declined.'));
      const observation = venue === 'jupiter' ? await captureJupiterBank(selected.symbol,selected.side) : await observeGmPool(gm);
      if (id === generation) capture = observation;
    } catch (e) { if (id === generation) error = bankError(e); }
    finally { if (id === generation) { pending = false; render(); } }
  };
  upload.onchange = async () => {
    const file = upload.files[0]; clear();
    if (!file) { render(); return; }
    const id = generation; pending = true; render();
    try {
      if (file.size > poolQuoteBytes) throw Error(tr('資料は2 MiBまでです。', 'Archive exceeds 2 MiB.'));
      const observation = JSON.parse(await file.text());
      if (id !== generation) return;
      if (venue === 'jupiter') readJupiterBank(observation,symbol,draft.side);
      else gmBankPair(observation,gmOptions());
      capture = observation;
    } catch (e) { if (id === generation) error = bankError(e); }
    finally { if (id === generation) { pending = false; render(); } }
  };
  save.onclick = () => {
    if (!capture) return;
    const href = URL.createObjectURL(new Blob([JSON.stringify(capture)], {type:'application/json'}));
    const a = el('a'); a.href = href; a.download = venue + '-' + symbol + '-pool-' + capture.slot + '.json';
    a.click(); setTimeout(() => URL.revokeObjectURL(href),1000);
  };
  return (data, currentDraft) => {
    if (venue !== data?.exchange || symbol !== data?.symbol || draft?.side !== currentDraft?.side) {
      clear(); venue = data?.exchange; symbol = data?.symbol;
      pool.replaceChildren(...[...GMTRADE_POOLS].filter(([key]) => gmtradeSymbol(key) === symbol)
        .map(([key,label]) => new Option(label,key)));
      collaterals();
    }
    draft = currentDraft;
    if (panel.open && !panel.hidden) render();
  };
}
