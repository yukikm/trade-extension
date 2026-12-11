import {compareReplay} from './comparison.mjs';

// The package supplies lexical constants data and checks inside the same
// inline script; the viewer has no storage, network or wallet integration.
let locale=navigator.language?.startsWith('ja')?'ja':'en', selected=checks.bar;
let size=checks.principalCents[0],shown=false,calculated=false;
const t=(ja,en)=>locale==='ja'?ja:en;
const text=(tag,value)=>{const node=document.createElement(tag);node.textContent=value;return node;};
function button(label,act) {const node=text('button',label);node.type='button';node.onclick=act;return node;}
function label(title,control) {const e=text('label',title);e.append(control);return e;}
const usd=cents=>(cents/100).toLocaleString(locale,{style:'currency',currency:'USD'});
const cashTitles=()=>[t('粗損益','Gross'),t('取引手数料','Trading fees'),t('資金調達','Funding'),t('借入','Borrowing'),t('丸め','Rounding'),t('純損益','Net')];
function table(labels,rows) {
  const node=document.createElement('table'), header=node.createTHead().insertRow(),body=node.createTBody();
  for(const label of labels) header.append(text('th',label));
  for(const values of rows){const row=body.insertRow();for(const value of values)row.append(text('td',value));}
  return node;
}
function draw(canvas) {
  const ctx=canvas.getContext('2d'),bars=data.bars,high=Math.max(...bars.map(b=>b[1])),low=Math.min(...bars.map(b=>b[2]));
  const y=p=>112-92*(p-low)/Math.max(1,high-low),step=canvas.width/bars.length;
  ctx.fillStyle='#a9b99f';ctx.fillRect(selected*step,0,Math.max(step,1),canvas.height);
  bars.forEach(([o,h,l,c],i)=>{const x=(i+.5)*step;
    ctx.strokeStyle=ctx.fillStyle=c>=o?'#00856c':'#bd6041';ctx.beginPath();ctx.moveTo(x,y(l));ctx.lineTo(x,y(h));ctx.stroke();
    ctx.fillRect(x-step*.25,Math.min(y(o),y(c)),Math.max(1,step*.5),Math.max(2,Math.abs(y(o)-y(c))));});
}
function render() {
  document.documentElement.lang=locale;
  const app=document.querySelector('#app'), title=data.kind==='actual'?t('匿名化した実約定リプレイ','Anonymized actual execution replay'):
    t('合成テスト専用リプレイ','Synthetic test replay');
  document.title='Perp Atlas · '+title;
  const header=document.createElement('header');header.append(text('h1',title),button(t('English','日本語'),()=>{locale=locale==='ja'?'en':'ja';render();}));
  const source=data.marketSource==='venue-candles'?data.venue:'GeckoTerminal';
  app.replaceChildren(header,text('p',data.venue.toUpperCase()+' · '+data.symbol+' · '+data.version+' · '+data.period.join(' – ')),
    text('p',t('出典　約定・費用は取引所の決済明細。市場足は ','Sources · executions and costs from exchange settlements. Market candles from ')+source+'.'),
    text('p',t('時刻は相対30分区間、価格は最初の始値を100とする整数指数、数量は入口・出口それぞれの累積割合を5ポイント刻みに丸めた差で示します。各側の合計は100%で、小さな約定は0%と表示される場合があります。',
      'Times use relative 30-minute intervals. Prices are rounded indices starting at 100. Each fill shows the change in the cumulative share rounded to 5 percentage points. Entry and exit shares each total 100%. A small fill can display as 0%.')));
  const select=document.createElement('select');select.id='bar';
  data.bars.forEach((_,i)=>select.add(new Option(t('区間 ','Interval ')+(i+1),String(i))));
  select.value=String(selected);
  select.onchange=()=>{selected=Number(select.value);shown=calculated=false;render();};
  const canvas=document.createElement('canvas');canvas.width=880;canvas.height=132;canvas.setAttribute('aria-hidden','true');
  const box=text('section',''),b=data.bars[selected];
  box.append(text('h2',t('市場足を選ぶ','Select a market candle')),label(t('対象の足','Candle'),select),canvas,
    text('p',t('始値・高値・安値・終値　','Open / high / low / close · ')+b.join(' / ')),
    button(t('この足に似た取引を見る','Show similar trades'),()=>{shown=true;calculated=false;render();}));app.append(box);draw(canvas);
  if(shown) {
    const comp=compareReplay(data,selected,size),panel=text('section','');
    panel.append(text('h2',t('類似取引','Similar trades')),text('p',t('入口の直前の足が選択足と同じ方向に動き、選択区間より前に決済した建玉が対象です。','Includes positions that closed before the selected interval and whose preceding entry candle moved in the same direction.')),
      text('p',comp.ids.length+t('件　',' matched · ')+comp.ids.join(', ')));
    if(comp.ids.length) {
      const input=document.createElement('input');input.id='size';input.type='number';input.min='0.01';input.max='1000000';input.step='0.01';input.value=(size/100).toFixed(2);
      const result=text('output',calculated?t('試算の平均純損益　','Simulated mean net P&L · ')+usd(comp.meanCents):'');
      result.setAttribute('aria-live','polite');
      const controls=text('div','');controls.className='controls';
      controls.append(label(t('比較元本（USD）','Comparison principal (USD)'),input),button(t('再試算','Recalculate'),()=>{
        if(!input.reportValidity()||!input.value)return;
        size=Math.round(input.valueAsNumber*100);calculated=true;
        result.textContent=t('試算の平均純損益　','Simulated mean net P&L · ')+usd(compareReplay(data,selected,size).meanCents);
      }),result);input.oninput=()=>{result.textContent='';calculated=false;};panel.append(controls,text('small',t('加工後の実績比率を元本に適用した比較です。注文量による価格・費用の変化は未評価です。','This comparison scales the transformed historical returns to the chosen principal. It does not model size-dependent fill prices or costs.')));
    } app.append(panel);
  }
  const cash=text('section','');cash.id='cash';
  cash.append(text('h2',t('実績と費用内訳','Historical results and costs')),text('p',t('数値は入口元本に対するbp。費用は正が支払、負が受取です。','Values are basis points of entry notional. A positive cost is a payment and a negative cost is a receipt.')),
    table(['ID',...cashTitles()],data.positions.map(p=>[p.id,...['gross','fees','funding','borrow','rounding','net'].map(k=>p.cashBps[k])])));
  app.append(cash);
  const fills=text('details','');fills.append(text('summary',t('各約定の加工後明細','Transformed fills')),table(['ID',t('売買方向','Side'),t('区分','Phase'),t('区間','Interval'),t('価格指数','Price index'),t('数量の割合','Size share')],data.positions.flatMap(p=>p.fills.map(f=>[f.id,t(p.side==='long'?'ロング':'ショート',p.side),t(f.phase==='entry'?'入口':'出口',f.phase),f.bar+1,f.index,f.sharePct+'%']))));app.append(fills);
  const check=text('details','');check.append(text('summary',t('検算値とデータ版','Independent check and data version')),text('p','SHA-256 · '+checks.hash),
    text('p',t('検算の区間 ','Verified interval ')+(checks.bar+1)+' · '+checks.results[0].ids.join(', ')),
    table([t('比較元本','Principal'),t('期待する平均純損益','Expected mean net P&L')],checks.results.map((r,i)=>[usd(checks.principalCents[i]),usd(r.meanCents)])));app.append(check);
}
render();
