// Isolated world. The dashboard is the only document allowed to ask the
// explanation worker for a classification. Order capture only reads memory.
(() => {
  const tr = globalThis.PerpAtlasI18n?.tr ?? (ja => ja);
  const {validPublicKey} = globalThis.PerpAtlasOrderDecision;
  const permission = 'perp-atlas/assistance/v1/pause';
  const venues = ['bulk','pacifica','phoenix','jupiter','gmtrade'];
  const valid = n => Number.isSafeInteger(n) && n > 0 && n < 8640000000000000;
  const scale = 10n ** 30n;
  function amount(value) {
    const m = typeof value === 'string' && /^(-?)(\d{1,38})(?:\.(\d{1,30}))?$/.exec(value);
    if (!m) return null;
    return (BigInt(m[2]) * scale + BigInt((m[3] || '').padEnd(30,'0'))) * (m[1] ? -1n : 1n);
  }
  const sign = n => n < 0n ? '-1' : n > 0n ? '1' : '0';
  function observationDeadline(evidence) {
    if (evidence?.validUntil === 0 && evidence.freshness?.reason === 'unmeasured_policy')
      return evidence.observationValidUntil;
    return evidence?.validUntil;
  }
  function snapshot({venue,symbol,config:c,evidence:e,data:d,result:r}, now, target = 'both') {
    const day = e?.daily, observationUntil = observationDeadline(e);
    if (!valid(now) || !venues.includes(venue) || !globalThis.PerpAtlasHistoryMarket?.isMarketSymbol(symbol) ||
        !c || c.dailyOnly || !validPublicKey(c.account) || !c.ruleRevision || c.ruleRevision !== e?.ruleRevision ||
        (venue!=='bulk' && c.dailyBasis!=='posted-cashflows') ||
        e.ok !== true || e.account !== c.account || e.symbol !== symbol || e.positionsChanged || e.pdaConflicted ||
        !valid(e.observedAt) || e.observedAt > now || !valid(observationUntil) || now >= Math.min(observationUntil,e.observedAt+5000) ||
        day?.status !== 'verified' || day.currency !== 'USD' || day.venue !== venue || day.account !== c.account ||
        day.basis !== 'posted-cashflows' || day.timeZone !== c.timeZone ||
        !valid(day.start) || !valid(day.end) || !valid(day.asOf) || day.start > day.asOf || day.asOf > now ||
        !valid(day.validUntil) || now >= Math.min(day.end,day.validUntil) ||
        !['pdaIndex','subaccount'].every(k=>Number.isInteger(c[k]) && c[k]>=0 && c[k]<=(venue==='phoenix'?255:0) &&
          c[k]===e[k] && c[k]===day[k]) ||
        d?.status !== 'bound' || d.unit !== symbol || !d.fingerprint || d.side !== r?.side ||
        !['long','short'].includes(r?.side) || !['pause','pass'].includes(r.decision) ||
        !(['open','increase'].includes(r.purpose) ||
          r.purpose === 'open-or-increase' && ['jupiter','gmtrade'].includes(venue)) ||
        (target !== 'both' && (!['open','increase'].includes(target) || target !== r.purpose)) ||
        !Array.isArray(e.rules) || e.rules.length !== (c.lossThreshold ? 2 : 1) ||
        !e.rules.every(rule=>rule?.status === 'inactive' || rule?.status === 'active' && valid(rule.until) && rule.until > now) ||
        (r.decision === 'pause') !== e.rules.some(rule=>rule.status === 'active')) return null;
    const limit = amount(c.dailyLimit), net = amount(day.net);
    if (!(limit > 0n) || net === null) return null;
    const values = { daily_remaining:sign(limit+net), waiting_remaining:e.rules[1]?.status === 'active' ? '1' : '0', eligible_count:'1' };
    const until = Math.min(observationUntil,e.observedAt+5000,day.validUntil,day.end,...e.rules.filter(rule=>rule.status==='active').map(rule=>rule.until));
    // A local read time is not proof of the exchange's source time. None of
    // the current adapters certifies both positions and ledger (#30).
    const f = e.freshness;
    const source = f ? {
      verified:f.reason === null && !!f.calibration && valid(f.ttlMs) && f.ruleRevision === c.ruleRevision &&
        f.validUntil === e.validUntil && f.state?.verified === true && f.history?.verified === true,
      positionAt:f.state?.sourceAt, ledgerAt:f.history?.sourceAt, validUntil:f.validUntil,
      stateSequence:f.state?.sequence, historySequence:f.history?.sequence, calibration:f.calibration,
    } : e.sourceFreshness;
    const certified = !r.observationOnly && valid(e.validUntil) && source?.verified === true &&
      valid(source.positionAt) && valid(source.ledgerAt) && source.positionAt <= (f?.stateReceivedAt ?? e.observedAt) &&
      source.ledgerAt <= (f?.historyReceivedAt ?? day.asOf) && valid(source.validUntil) &&
      now < Math.min(source.validUntil,source.positionAt+5000,source.ledgerAt+5000);
    const stopUntil = certified ? Math.min(until,source.validUntil,source.positionAt+5000,source.ledgerAt+5000) : 0;
    // Identical prices and balances do not make a later read or a new clock proof interchangeable.
    const key = JSON.stringify([target,venue,symbol,c.account,c.accountGeneration,c.pdaIndex,c.subaccount,c.ruleRevision,
      c.dailyLimit,c.dailyBasis,c.timeZone,c.lossThreshold,c.cooldownMs,day.start,day.end,day.asOf,day.net,day.validUntil,
      e.observedAt,e.validUntil,observationUntil,e.guardLedger?.revision,source,stopUntil,e.position,e.positionVersion,e.rules,
      d.fingerprint,d.rawValue,d.displayedSize,d.value,d.side,r.purpose,r.decision]);
    return {key,values,until,stopUntil,baseline:r.decision==='pause',side:d.side,venue,symbol,account:c.account};
  }

  function compare(current,advice,mode,now) {
    if (!current || !valid(current.until) || !advice || !['observe','enforce'].includes(mode) ||
        current.key !== advice.key || !valid(now) || !valid(advice.at) || advice.at > now ||
        !valid(advice.until) || now >= Math.min(current.until,advice.until,advice.at+5000) ||
        !['review_rule','ask_user'].includes(advice.focus)) return null;
    const predicted = advice.focus === 'review_rule';
    const pause=mode === 'enforce' && predicted && now < current.stopUntil && now < advice.stopUntil;
    const expires=Math.min(current.until,advice.until,advice.at+5000);
    return {baseline:current.baseline,predicted,at:now,focus:advice.focus,values:{...current.values},
      market:current.venue+' / '+current.symbol,side:current.side,pause,
      until:pause ? Math.min(expires,current.stopUntil,advice.stopUntil) : expires};
  }
  function totals(log) {
    const n = log.length;
    const excess = log.filter(row=>row.predicted && !row.baseline).length;
    const missed = log.filter(row=>!row.predicted && row.baseline).length;
    return {n,excess,missed,agreement:n ? Math.round(100*(n-excess-missed)/n) : null};
  }

  function mount({make,details,signal,read,venue,selectedAccount,onObserve,api=globalThis.chrome}) {
    if (!api?.runtime?.onConnect || !api.storage?.local) return;
    const wrap = make('div'), status = make('p'), metrics = make('p'), history = make('ol');
    const controls = make('div'), actions = {};
    const targetLabel = make('label',tr('AIで確認する注文','Orders for AI review'));
    const target = make('select');
    target.id = 'pause-target';
    target.add(new Option(tr('新規と増玉','New entries and increases'),'both'));
    target.add(new Option(tr('新規のみ','New entries only'),'open'));
    target.add(new Option(tr('増玉のみ','Increases only'),'increase'));
    targetLabel.append(target);
    const targetNote = make('p',tr(
      '対象を変更すると観察と追加休止を解除し、照合記録を消去します。新規と増玉を区別できない注文は、両方を選んだ場合のみ対象です。',
      'Changing the selection disables review and clears comparisons. Orders that could be either a new entry or an increase qualify only when both are selected.'));
    targetNote.className='note';
    target.addEventListener('change',()=>{reset(); update();},{signal});
    const help = make('p',tr(
      'このタブの新規・増玉だけが対象です。観察は既存ルールとAIの提案を比べます。追加休止を選ぶと、AIがルール確認を提案した場合に最長5秒休止します。取引所の情報時刻を検証できない場合は観察のみです。現在の5社は観察のみです。',
      'Only verified new entries and increases in this tab qualify. Observe compares AI suggestions with existing rules. Extra pause holds a rule-review suggestion for up to five seconds when exchange timestamps are verified. All five current venues are observation-only.'));
    const disclosure = make('p',tr(
      '保存した日次上限と照合済みの当日受払が必要です。ダッシュボードの「追加AI機能の設定」→「休止」で毎回送信を確認します。照合記録はこのタブに最新100件だけ保持し、解除・口座切替で消去します。',
      'Requires a saved daily limit and verified daily cash flows. Confirm each request under Additional AI feature settings → Pause on the dashboard. The last 100 comparisons stay in this tab until disabled or the account changes.'));
    wrap.className='fields'; wrap.hidden=true;
    status.setAttribute('role','status');
    const rows = make('details'); rows.append(make('summary',tr('既存ルールとの照合記録','Comparisons with existing rules')),history);
    for (const [id,label] of Object.entries({observe:tr('観察を開始','Observe'),enforce:tr('追加休止を許可','Allow extra pause'),off:tr('解除・記録を削除','Disable and clear')})) {
      const b=actions[id]=make('button',label); b.type='button'; b.id='pause-'+id;
      b.addEventListener('click',event=>{
        if (!event.isTrusted || !allowed || wrap.hidden || !scope || mode===id || accountMismatch() || scope.needsBasis) return;
        revoke(); mode=id; selectedTarget=target.value; if(id==='off') log.length=0; update();
        if (id!=='off') onObserve?.();
      },{signal});
      controls.append(b);
    }
    wrap.append(help,disclosure,targetLabel,targetNote,controls,status,metrics,rows); details.append(wrap);
    let allowed=false,scope=false,mode='off',selectedTarget=null,pending,advice,serial=0;
    const clients=new Set(),log=[];
    function send(port,message) { try {port.postMessage(message);} catch {clients.delete(port);} }
    function withdraw(offers) {
      for (const [port,id] of offers) if (clients.has(port)) send(port,{op:'withdraw',id});
    }
    function revoke() {
      if (pending) withdraw(pending.offers);
      if (advice) withdraw([[advice.port,advice.id]]);
      pending=advice=null;
    }
    function reset() {
      revoke();
      mode='off'; selectedTarget=null; log.length=0; history.replaceChildren();
      status.textContent=metrics.textContent=''; rows.hidden=true;
    }
    function accountMismatch() {
      const account=selectedAccount?.();
      return validPublicKey(account) && account!==scope.account;
    }
    // Bind the selected purpose at opt-in, not from the DOM at submission.
    function eligible(context,now) {
      return selectedTarget && target.value===selectedTarget ? snapshot(context,now,selectedTarget) : null;
    }
    const get = now => { try {return eligible(read(),now);} catch {return null;} };
    function update() {
      wrap.hidden=!scope || !allowed;
      if (wrap.hidden) return;
      const mismatch=accountMismatch();
      target.disabled=mismatch || scope.needsBasis;
      if (mode!=='off' && target.value!==selectedTarget) reset();
      if (mismatch || scope.needsBasis) {
        reset();
        for (const b of Object.values(actions)) b.disabled=true;
        status.textContent=mismatch ?
          tr('取引所の口座が変わったため設定と照合記録を消去しました。口座を照合して観察を再度有効にしてください。',
            'The exchange account changed. Settings and comparisons were cleared. Verify the account and enable observation again.') :
          tr('AIの観察には日次上限の集計方法で「受払の計上日」を選び、休止ルールを保存してください。',
            'To observe AI suggestions, select Cashflow posting day for the daily limit and save the safeguards.');
        return;
      }
      for (const [id,b] of Object.entries(actions)) b.disabled=id===mode;
      const now=Date.now(), current=mode==='off' ? null : get(now);
      if(pending && (!current || current.key!==pending.key || now < pending.at || now >= pending.until)) revoke();
      const row=compare(current,advice,mode,now);
      if (advice && !row) revoke();
      if(current && !pending && !advice) {
        pending={key:current.key,offers:new Map(),at:now,until:current.stopUntil || current.until,stopUntil:current.stopUntil};
        for (const port of clients) publish(port,current);
      }
      const prefix = mode==='off' ? tr('無効','Off') : mode==='enforce' && current?.stopUntil>now ?
        tr('追加休止を許可','Extra pause allowed') : tr('観察のみ','Observation only');
      const note=mode==='off' ? '' : !current ? tr('対象注文と当日の根拠を確認してください。','Check the eligible order and daily evidence.') :
        !row ? tr('ダッシュボードで送信内容を確認してください。','Review the request on the dashboard.') :
        (row.predicted ? tr('AIは休止ルールの確認を提案','AI suggests reviewing your pause rule') : tr('AIは振り返りを提案','AI suggests reflection')) +
          tr(' · 期限 ', ' · Expires ') + new Date(row.until).toLocaleTimeString();
      status.textContent=[prefix,note].filter(Boolean).join(' · ');
      const {n,agreement,excess,missed}=totals(log);
      metrics.textContent=tr('比較 '+n+'件 · 一致率 ','Compared '+n+' · Agreement ')+(n ? agreement+'%' : '—')+
        tr(' · 過剰停止候補 '+excess+'件 · 見逃し '+missed+'件',' · Extra pause candidates '+excess+' · Missed '+missed);
      rows.hidden=!n;
      if(!n) history.replaceChildren();
    }
    function publish(port,current) {
      if(!pending || pending.key!==current?.key || pending.offers.has(port)) return;
      const {venue,account,symbol,values,side}=current;
      const id=crypto.randomUUID();
      pending.offers.set(port,id);
      send(port,{op:'source',id,venue,account,symbol,values,side,until:pending.until,mode});
    }
    function connect(port) {
      const [channel, panelKey] = port.name.split('/');
      if (channel !== 'perp-pause-source-v1') return;
      const sender=port.sender;
      // Chrome's tabs.connect omits tab and frameId even on the top-level
      // dashboard. Never infer top-level status from missing fields alone.
      // Only the bootstrap is web-accessible. The private standalone page
      // also rejects framing before starting any dashboard code.
      const manifest = api.runtime.getManifest?.();
      const ancestors = manifest?.content_security_policy?.extension_pages?.split(';')
        .find(rule => /^\s*frame-ancestors\b/i.test(rule))?.trim().split(/\s+/).slice(1);
      const restricted = ancestors?.length && ancestors.every(origin => origin === "'none'" ||
        manifest.content_scripts?.some(script => script.matches.includes(origin + '/*') && /^https:\/\/[a-z.]+$/.test(origin)));
      const standalone = restricted && !manifest.web_accessible_resources?.some(entry =>
        entry.resources.some(resource => resource !== 'panel.html')) &&
        sender?.url?.split(/[?#]/)[0]===api.runtime.getURL('dashboard.html') &&
        (sender.frameId===undefined || sender.frameId===0);
      if(sender?.id!==api.runtime.id || sender.origin!==api.runtime.getURL('').slice(0,-1) ||
          (!standalone && !globalThis.PerpAtlasDetails?.owns(sender, 'dashboard', panelKey)) ||
          sender.tab!==undefined && !Number.isInteger(sender.tab?.id)) { port.disconnect(); return; }
      clients.add(port);
      port.onDisconnect.addListener(()=>{
        clients.delete(port); pending?.offers.delete(port);
        if(advice?.port===port){revoke();update();}
      });
      port.onMessage.addListener(msg=>{
        if(!clients.has(port) || !msg?.id) return;
        if(advice) {
          if (advice.port===port && advice.id===msg.id && msg.op==='cancel') {revoke();update();}
          return;
        }
        if(!pending || pending.offers.get(port)!==msg.id) return;
        if(msg.op==='cancel') {
          pending.offers.delete(port);
          send(port,{op:'withdraw',id:msg.id});
          update();
          publish(port,get(Date.now()));
          return;
        }
        const now=Date.now(),current=get(now);
        if(msg.op!=='result' || !allowed || !scope || mode==='off' || !current || current.key!==pending.key ||
          now<pending.at || now>=pending.until || !valid(msg.expiresAt) || msg.expiresAt<=now || msg.expiresAt>now+5000 ||
          !['review_rule','ask_user'].includes(msg.focus)) {revoke();update();return;}
        // Consume this review exactly once. Only its accepting dashboard can cancel it.
        advice={key:pending.key,id:msg.id,focus:msg.focus,at:now,until:Math.min(current.until,msg.expiresAt,pending.until),
          stopUntil:pending.stopUntil,port};
        pending.offers.delete(port);
        withdraw(pending.offers);
        pending=null;
        update();
      });
      if(pending) publish(port,get(Date.now()));
    }
    function evaluate(context,now) {
      if(!allowed || !scope || mode==='off' || !advice || !clients.has(advice.port)) return false;
      const current=eligible(context,now);
      const row=compare(current,advice,mode,now);
      if(!row) {revoke();return false;}
      if(mode==='observe' || now>=Math.min(current.stopUntil,advice.stopUntil)) {
        log.unshift(row); if(log.length>100) log.pop();
        const label=v=>v?tr('休止','pause'):tr('通過','pass');
        const signLabel=v=>v==='1'?tr('正','positive'):v==='-1'?tr('負','negative'):tr('ゼロ','zero');
        const reason=row.predicted ? tr('休止条件の確認','review the pause rule') : tr('本人に確認','ask the user');
        history.prepend(make('li',new Date(now).toLocaleTimeString()+' · '+row.market+' / '+row.side+' · '+
          tr('既存 ','Rules ')+label(row.baseline)+' · AI '+label(row.predicted)+' ('+reason+')'+
          tr(' · 日次残枠 ',' · Daily remaining ')+signLabel(row.values.daily_remaining)+
          tr(' · 待機残り ',' · Wait remaining ')+signLabel(row.values.waiting_remaining)+
          tr(' · 対象件数 ',' · Eligible count ')+signLabel(row.values.eligible_count)+
          tr(' · 期限 ',' · Expires ')+new Date(row.until).toLocaleTimeString()));
        if(history.children.length>100) history.lastElementChild.remove();
      }
      return row.pause;
    }
    function setScope(next) {
      reset();
      target.value='both';
      scope=next?.dailyLimit && !next.dailyOnly && next.ruleRevision ?
        {account:next.account,needsBasis:venue!=='bulk' && next.dailyBasis!=='posted-cashflows'} : null;
      update();
    }
    function grant(value) {
      allowed=value===true;
      if(!allowed) reset();
      update();
    }
    function changed(changes,area) {
      if(area==='local' && changes[permission]) {serial++;grant(changes[permission].newValue);}
    }
    api.runtime.onConnect.addListener(connect);
    api.storage.onChanged?.addListener(changed);
    const seq=serial;
    void api.storage.local.get(permission).then(v=>{if(seq===serial && !signal.aborted) grant(v[permission]);}).catch(()=>{});
    signal.addEventListener('abort',()=>{
      serial++; revoke(); api.runtime.onConnect.removeListener(connect); api.storage.onChanged?.removeListener(changed);
      for(const port of clients) port.disconnect();
    },{once:true});
    return {setScope,revoke,update,evaluate, observing:()=>allowed && !!scope && mode!=='off', hasReview:()=>!!advice};
  }
  globalThis.PerpAtlasPauseAdvice=Object.freeze({observationDeadline,snapshot,compare,totals,mount});
})();
