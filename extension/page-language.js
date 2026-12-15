import { confirmAction } from './confirm-action.js';
import { currentLanguage, ready, saveLanguage, tr } from './i18n.js';

// Translate the extension's static markup once, before mounting any controls.
// Never walk an exchange page or inspect a user's saved values or input.
const labels = {
  'Perp Atlas · 注文前分析': 'Perp Atlas · Pre-trade analysis',
  'ワークスペース': 'Workspace',
  '注文前分析': 'Pre-trade analysis',
  '取引レビュー': 'Trade review',
  '保存した計画': 'Saved plans',
  '端末内に保存': 'Stored locally',
  '取引所': 'Exchange',
  '銘柄': 'Asset',
  '＋ 銘柄を入力': '+ Enter ticker',
  '銘柄コード': 'Ticker',
  '表示': 'Show',
  'データ': 'Data',
  'リプレイ': 'Replay',
  '3分リプレイ': '3-minute replay',
  '1. ローソク足を選ぶ': '1. Select a candle',
  '2. 類似取引を見る': '2. Review similar trades',
  '3. 選択足に似た局面で元本を比較': '3. Compare sizes on similar setups',
  'サイズ別の損益表を見る': 'View the P&L table by size',
  '公開市場': 'Public market',
  '対象期間': 'Period',
  '直近3日間': 'Last 3 days',
  '企画書の12月4〜6日': 'Dec 4–6 example',
  '保存した相場ファイル': 'Market archive',
  '現物ソース': 'Spot source',
  'ローカル API': 'Local API',
  '再取得': 'Refresh',
  '注文欄と連動する試算は、取引所のタブで拡張アイコンを押して開きます。': 'Open the extension on the exchange tab to link the estimate to your order size.',
  '企画書の照合コマンドで保存した相場JSONを選択': 'Choose a market JSON file saved by the verification script',
  '今回の元本での条件付き損益': 'Estimated P&L at current size',
  '利確価格での損益': 'P&L at take profit',
  '損切価格での損益': 'P&L at stop loss',
  '市場再生の1回平均': 'Avg. replay P&L',
  '参考': 'Estimate',
  '無期限先物': 'Perpetual',
  '最終収録足の終値 · USD': 'Latest close · USD',
  '選択足': 'Selected candle',
  '現物騰落': 'Spot change',
  '先物騰落': 'Perp change',
  '現物出来高比': 'Relative spot volume',
  '似た局面の取引': 'Similar trades',
  '参照する口座': 'Account',
  '集計範囲': 'History',
  '直近100件': 'Last 100 closes',
  '取得済み全期間': 'All imported history',
  '直近の決済ごとの純損益': 'Net P&L per recent close',
  'この足の類似取引を見る →': 'View similar trades →',
  'サイズ別の損益': 'P&L by size',
  '費用控除後 · USD': 'Net of costs · USD',
  '市場履歴での再生': 'Market replay',
  '今回': 'Current',
  '比較': 'Comparison',
  '評価期間・費用・対象局面': 'Periods, costs and matching setups',
  '注文の試算': 'Order estimate',
  '方向': 'Direction',
  '↗ ロング': '↗ Long',
  '↘ ショート': '↘ Short',
  '想定元本': 'Notional',
  '比較する元本': 'Comparison notional',
  '過去の局面の入口条件': 'Backtest entry signal',
  '直近15分の現物変動幅': '15-minute spot move',
  '選択足に似た局面': 'Match the selected candle',
  '毎時00分に入る': 'Enter on the hour',
  '15分ごとに入る': 'Enter every 15 minutes',
  'UTC毎時20分に、売買方向への変動幅を判定します。': 'Check the price move at 20 minutes past each UTC hour.',
  '保有時間': 'Holding time',
  '5 分': '5 min',
  '15 分': '15 min',
  '30 分': '30 min',
  '60 分': '60 min',
  '現物変動幅': 'Spot move',
  '過去の局面で使う出口条件': 'Backtest exit settings',
  '出口ルール': 'Exit rule',
  '保有時間で決済': 'Exit after holding period',
  '利確幅・損切幅または保有期限': 'Take profit, stop loss or time limit',
  '過去の利確幅': 'Take-profit move',
  '過去の損切幅': 'Stop-loss move',
  '各局面の入口始値を基準に、到達が確定した次の足の始値で手仕舞います。': 'Levels use the entry open. Exit at the next candle’s open after a confirmed hit.',
  '出口のシナリオ': 'Exit scenarios',
  '利確価格': 'Take profit',
  '損切価格': 'Stop loss',
  '費用の仮定を編集': 'Cost assumptions',
  '手数料 / 片道 bp': 'Fee per side (bp)',
  '滑り / 片道 bp': 'Slippage per side (bp)',
  '保有費用 / 時間 bp': 'Hourly holding cost (bp)',
  '1 bp = 0.01%。保有費用は資金調達料・借入料の仮定。': '1 bp = 0.01%. Holding costs include estimated funding and borrowing fees.',
  '下振れ後の当日損益': 'Daily P&L after downside',
  '日付の基準': 'Time zone',
  '選択時点の確定損益（自己申告・USD）': 'Realized P&L at that time (self-reported, USD)',
  '未入力': 'Not entered',
  '他の建玉を固定し、当日中の決済・費用を照合できた独立評価の下位10%平均を加えます。足や日付の基準を変えると入力を消去します。': 'Adds the worst 10% mean of matched same-day independent settlements and costs, holding other positions fixed. Changing the candle or time zone clears this input.',
  '＋ 計画を保存': '+ Save plan',
  '注文前に保存した計画': 'Pre-trade plans',
  '確定損益の入力 · Perp Atlas': 'Realized P&L · Perp Atlas',
  '当日の確定損益': 'Realized P&L for the day',
  '注文パネルを確認中…': 'Checking the order panel…',
  '確定損益（USD）': 'Realized P&L (USD)',
  '例　-25.50': 'Example: -25.50',
  '損失はマイナスで入力してください。申告額はこのタブの試算に使い、計画の保存時に記録します。': 'Enter losses as negative amounts. This value is used in this tab and stored when you save a plan.',
  'キャンセル': 'Cancel',
  '試算に反映': 'Apply to estimate',
  'Perp Atlas · Chromeへの導入': 'Perp Atlas · Install in Chrome',
  'Chrome拡張を読み込む': 'Install the Chrome extension',
  'Perp Atlasを3分で試す': 'Try Perp Atlas in 3 minutes',
  'ウォレットや拡張機能のインストールは不要です。5社から取引所を選び、架空の相場と約定で注文サイズごとの損益を比べられます。': 'Choose one of five exchanges and compare P&L by order size with synthetic markets and fills. No wallet or extension required.',
  'Perp Atlas は取引所の注文画面に損益の試算を表示します。': 'Perp Atlas displays P&L estimates alongside your order on the exchange.',
  'Chrome で': 'In Chrome, open',
  'を開き、「デベロッパー モード」を有効にします。': 'and turn on Developer mode.',
  '「パッケージ化されていない拡張機能を読み込む」で': 'Click Load unpacked and select',
  'を選びます。ZIPを使用する場合は展開し、': '. If you have a ZIP, extract it and select the folder containing ',
  'のあるフォルダーを選びます。': '.',
  '取引したい先物を開き、画面とパネルの銘柄が一致することを確認してから、パネルと同じ単位の数量欄を選びます。Phoenixでは「Order Size」を取引する銘柄の単位にしてください。': 'Open a perpetual market and check that the symbol on the exchange matches the panel. Select the size field that matches the unit in Perp Atlas. On Phoenix, set Order Size to the asset you are trading.',
  'BULK のSOL注文画面を開く ↗': 'Open BULK SOL ↗',
  'Pacifica のSOL注文画面を開く ↗': 'Open Pacifica SOL ↗',
  'Jupiter Perps のSOL注文画面を開く ↗': 'Open Jupiter Perps SOL ↗',
  'GMTrade のSOL注文画面を開く ↗': 'Open GMTrade SOL ↗',
  'Phoenix Perp のSOL注文画面を開く ↗': 'Open Phoenix Perp SOL ↗',
  '合成データのリプレイを開く': 'Try replay with synthetic data',
};

if (window !== window.top && !globalThis.PerpAtlasDetail) throw Error('Invalid frame');
await ready;
const language = currentLanguage();
document.documentElement.lang = language;
if (language === 'en') {
  const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const key = node.data.trim();
    if (Object.hasOwn(labels, key)) node.data = node.data.replace(key, labels[key]);
  }
  for (const attr of ['aria-label', 'placeholder']) {
    for (const node of document.querySelectorAll('[' + attr + ']')) {
      const key = node.getAttribute(attr);
      if (Object.hasOwn(labels, key)) node.setAttribute(attr, labels[key]);
    }
  }
}
const toggle = document.getElementById('language');
if (toggle) {
  toggle.textContent = tr('English', '日本語');
  toggle.lang = tr('en', 'ja');
  toggle.onclick = async () => {
    if (!await confirmAction(tr(
      '英語に切り替えるとこのページを再読み込みし、未保存の入力を消去します。開いている取引所のタブは手動で再読み込みしてください。\nSwitch to English and reload?',
      'Switching to Japanese reloads this page and clears unsaved inputs. Refresh existing exchange tabs manually.\n日本語に切り替えますか？'
    ), tr('英語に切り替える','Switch to Japanese'))) return;
    try {
      await saveLanguage(toggle.lang);
      window.dispatchEvent(new Event('perp-language-reload'));
      if (globalThis.PerpAtlasDetail) globalThis.PerpAtlasDetail.replace(location.href);
      else location.reload();
    } catch {
      const error = tr('言語設定を保存できませんでした。', 'Could not save your language preference.');
      if (globalThis.PerpAtlasDetail) toggle.textContent = error;
      else alert(error);
    }
  };
}
document.body.hidden = false;
globalThis.PerpAtlasDetail?.ready?.();
if (document.getElementById('draft')) await import('./dashboard.js');
else if (document.getElementById('baseline')) await import('./daily-editor.js');
