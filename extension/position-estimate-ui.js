// Shared by the order panel and the immutable saved-plan view.
(() => {
  function render(container, report, {privateValues = false} = {}) {
    const {tr} = globalThis.PerpAtlasI18n;
    container.replaceChildren();
    if (!report) return;
    const purposes = {open:['新規','Open'],increase:['増玉','Add'],reduce:['縮小','Partial close'],
      close:['全決済','Full close'],reverse:['反転','Reversal']};
    const reasons = {
      snapshot:['口座・建玉の照合待ち','Verify the order account and positions'],
      ticket:['注文用途の照合待ち','Order intent is unverified'],target:['対象建玉の照合待ち','Target position is unverified'],
      lot:['取引所のロット仕様が不明','Market lot rules unavailable'],offLot:['端数ロットの受付数量が不明','Accepted size for the fractional lot is unknown'],
      belowMinimum:['取引所の最低注文額未満','Below the minimum order notional'],
      aboveMaximum:['取引所の最大注文額超過','Above the maximum order notional'],
      belowLot:['最小ロット未満','Below one lot'],size:['注文数量の単位が不明','Order quantity units are unverified'],
      sizeQuote:['注文元本と価格の通貨換算が不明','Order notional and price use different currencies'],
      displayed:['担保からの正確な建玉数量が不明','Exact position size from collateral is unavailable'],
      contract:['1枚あたりの原資産数量が不明','Base quantity per contract is unknown'],
      collateral:['担保・レバレッジの換算規約が不明','Collateral and leverage conversion is unverified'],
      price:['価格が不明','Price unavailable'],holding:['建玉と注文の数量単位を照合できません','Could not reconcile position and order quantity units'],
      reduceOnly:['決済専用の対象または受付数量が不明','Reduce-only target or accepted quantity is unverified'],
      basis:['既存建玉の原価が不明','Existing position cost basis unavailable'],
      quote:['原価と決済価格の通貨が異なります','Cost basis and closing price use different currencies'],
      exit:['新規分の出口が未確定','Exit for new exposure is unconfirmed'],
    };
    function append(parent,tag,value,privateValue) {
      const element = document.createElement(tag);
      if (privateValues && privateValue) {
        element.className = 'private-amount';
        element.setAttribute('role','img');
        element.setAttribute('aria-label',value);
      } else element.textContent = value;
      parent.append(element);
      return element;
    }
    append(container,'strong',tr('現在の建玉からの試算','Estimate against current positions'));
    const fmt = new Intl.NumberFormat(tr('ja-JP','en-US'), {maximumFractionDigits:30});
    for (const [key,label] of [['current',tr('今回','Current')],['comparison',tr('比較','Comparison')]]) {
      const item = report[key];
      if (!item) continue;
      const group = append(container,'div','');
      append(group,'b',label + (purposes[item.purpose] ? ' · ' + tr(...purposes[item.purpose]) : ''));
      const line = (name, raw, unit) => {
        if (raw == null) return;
        const row = append(group,'div','');
        append(row,'span',name + ' ');
        append(row,'span',fmt.format(raw) + ' ' + unit,true);
      };
      line(tr('丸め後の数量','Order after lot rounding'),item.quantity,item.unit);
      if (item.basis != null) line(tr('既存建値','Existing entry'),item.basis,item.basisQuote);
      if (item.closed && item.closed !== '0') {
        line(tr('決済数量','Closing size'),item.closed,item.unit);
        line(tr('決済手数料','Closing fee'),item.closingFee,report.quote);
        line(tr('決済手数料控除後','Realized after closing fee'),item.realized,report.quote);
      }
      if (item.added && item.added !== '0') {
        line(item.side === 'short' ? tr('新規ショート','New short') : tr('新規ロング','New long'),item.added,item.unit);
        line(tr('新規元本','New notional'),item.openingNotional,report.quote);
        line(tr('新規手数料','Opening fee'),item.openingFee,report.quote);
      }
      for (const [outcome,exit] of Object.entries(item.exits ?? {})) {
        const name = outcome === 'takeProfit' ? tr('利確時','At take profit') : tr('損切時','At stop loss');
        line(name + tr(' · 新規分の純額',' · New exposure net'),exit.net,report.quote);
        line(name + tr(' · 出口手数料',' · Exit fee'),exit.exitFee,report.quote);
        line(name + tr(' · 保有費用',' · Holding cost'),exit.carry,report.quote);
        line(name + tr(' · 条件付き合計',' · Conditional total'),exit.total,report.quote);
      }
      line(tr('合計','Total'),item.total,report.quote);
      if (item.reason && reasons[item.reason]) append(group,'small',tr(...reasons[item.reason]));
    }
  }
  globalThis.PerpAtlasPositionEstimateUI = Object.freeze({render});
})();
