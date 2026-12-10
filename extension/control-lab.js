import { tr } from './i18n.js';
import { replayScale } from './markets.js';
import { evaluateRules, evaluateOrder } from './order-control.js';

function node(type, value) {
  const el = document.createElement(type);
  if (value != null) el.textContent = value;
  return el;
}
function field(grid, label, values, initial) {
  const wrap = node('label', label);
  const control = node(values ? 'select' : 'input');
  if (values)
    for (const [value, text] of values) {
      const opt = node('option', text);
      opt.value = value;
      control.append(opt);
    }
  else {
    control.type = 'number';
    control.step = 'any';
    control.required = true;
  }
  control.value = initial;
  wrap.append(control);
  grid.append(wrap);
  return control;
}
export function renderControlLab(container, mode, symbol = 'SOL') {
  container.replaceChildren();
  if (mode !== 'demo') return;
  const scale = replayScale(symbol);
  const details = node('details');
  details.className = 'panel';
  const description = node(
    'p',
    tr('架空口座の損失直後の注文を再生します。待機条件に達したとき、操作・方向・数量によって通過または休止になる理由を確認できます。', 'Replay an order after a simulated loss. See how the action, direction and size affect whether the order goes through during a cooldown.')
  );
  details.append(node('summary', tr('休止ルールをリプレイで試す', 'Test order safeguards in replay')), description);
  const grid = node('div');
  grid.className = 'lab-grid';
  const position = field(grid, tr(`現在の建玉（${symbol}、ショートは負）`, `Current position in ${symbol} (negative for short)`), null, String(2 / scale));
  const operation = field(
    grid,
    tr('操作', 'Action'),
    [
      ['order', tr('通常注文', 'Regular order')],
      ['reduceOnly', tr('決済専用', 'Reduce only')],
      ['cancel', tr('単純取消', 'Cancel order')],
    ],
    'order'
  );
  const side = field(
    grid,
    tr('方向', 'Direction'),
    [
      ['buy', tr('買い', 'Buy')],
      ['sell', tr('売り', 'Sell')],
    ],
    'sell'
  );
  const quantity = field(grid, tr(`注文数量（${symbol}）`, `Order size (${symbol})`), null, String(3 / scale));
  const dailyLimit = field(grid, tr('日次損失上限（USD）', 'Daily loss limit (USD)'), null, '100');
  const lossThreshold = field(grid, tr('待機を発動する損失（USD）', 'Loss that starts a cooldown (USD)'), null, '50');
  const elapsed = field(grid, tr('最終決済からの経過（分）', 'Minutes since last close'), null, '10');
  elapsed.min = '0';
  elapsed.max = '10080';
  const result = node('p');
  result.className = 'lab-result';
  result.setAttribute('role', 'status');
  function update() {
    const start = Date.UTC(2026, 11, 6, 23, 50);
    if (
      ![position, quantity, dailyLimit, lossThreshold, elapsed].every((x) => x.validity.valid) ||
      dailyLimit.valueAsNumber <= 0 ||
      lossThreshold.valueAsNumber <= 0
    ) {
      result.textContent = tr('有効な数量・損失額・経過時間を指定してください。', 'Enter a valid size, loss and elapsed time.');
      return;
    }
    const now = start + elapsed.valueAsNumber * 60000;
    const rules = evaluateRules({
      now,
      timeZone: 'UTC',
      dailyLimit: dailyLimit.value,
      lossThreshold: lossThreshold.value,
      cooldownMs: 1800000,
      cashflows: [{ time: start, amount: '-100' }],
      closes: [{ time: start, pnl: '-100' }],
      dailyComplete: true,
      closesComplete: true,
    });
    const res = evaluateOrder({
      now,
      routeVerified: true,
      positionFresh: true,
      mode: 'net',
      position: position.value,
      side: side.value,
      quantity: quantity.value,
      operation: operation.value,
      rules,
    });
    const type = {
      open: tr('新規', 'Open'),
      increase: tr('増玉', 'Add'),
      reduce: tr('縮小', 'Reduce'),
      close: tr('全決済', 'Close'),
      reverse: tr('反転', 'Reverse'),
      cancel: tr('取消', 'Cancel'),
      reduceOnly: tr('決済専用', 'Reduce only'),
      unknown: tr('判定不能', 'Unknown'),
    };
    result.textContent =
      { pass: tr('通過', 'Allowed'), pause: tr('休止', 'Paused'), unknown: tr('判定不能で通過', 'Allowed (unable to verify)') }[res.decision] +
      ' · ' +
      (type[res.purpose] || res.purpose) +
      tr('　', ' ') +
      res.reason;
  }
  grid.addEventListener('input', update);
  details.append(
    node(
      'small',
      tr('12月6日 23:50 UTCに −100 USD で全決済。待機時間30分。時刻・明細・経路が揃った相殺方式のデモです。', 'Closed for −100 USD at 23:50 UTC on Dec 6. Cooldown is 30 minutes. This demo uses a net position with verified timestamps, trades and order routing.')
    ),
    grid,
    result
  );
  container.append(details);
  update();
}
