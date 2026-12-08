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
export function renderControlLab(container, mode) {
  container.replaceChildren();
  if (mode !== 'demo') return;
  const details = node('details');
  details.className = 'panel';
  const description = node(
    'p',
    '架空口座の損失直後の注文を再生します。待機条件に達したとき、操作・方向・数量によって通過または休止になる理由を確認できます。'
  );
  details.append(node('summary', '休止ルールをリプレイで試す'), description);
  const grid = node('div');
  grid.className = 'lab-grid';
  const position = field(grid, '現在の建玉（SOL、ショートは負）', null, '2');
  const operation = field(
    grid,
    '操作',
    [
      ['order', '通常注文'],
      ['reduceOnly', '決済専用'],
      ['cancel', '単純取消'],
    ],
    'order'
  );
  const side = field(
    grid,
    '方向',
    [
      ['buy', '買い'],
      ['sell', '売り'],
    ],
    'sell'
  );
  const quantity = field(grid, '注文数量（SOL）', null, '3');
  const dailyLimit = field(grid, '日次損失上限（USD）', null, '100');
  const lossThreshold = field(grid, '待機を発動する損失（USD）', null, '50');
  const elapsed = field(grid, '最終決済からの経過（分）', null, '10');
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
      result.textContent = '有効な数量・損失額・経過時間を指定してください。';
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
      open: '新規',
      increase: '増玉',
      reduce: '縮小',
      close: '全決済',
      reverse: '反転',
      cancel: '取消',
      reduceOnly: '決済専用',
      unknown: '判定不能',
    };
    result.textContent =
      { pass: '通過', pause: '休止', unknown: '判定不能で通過' }[res.decision] +
      ' · ' +
      (type[res.purpose] || res.purpose) +
      '　' +
      res.reason;
  }
  grid.addEventListener('input', update);
  details.append(
    node(
      'small',
      '12月6日 23:50 UTCに −100 USD で全決済。待機時間30分。時刻・明細・経路が揃った相殺方式のデモです。'
    ),
    grid,
    result
  );
  container.append(details);
  update();
}
