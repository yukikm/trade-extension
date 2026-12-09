import { numeric } from './decimal.js';

const form = document.querySelector('form');
const input = document.getElementById('baseline');
const submit = form.querySelector('[type=submit]');
const error = document.getElementById('error');
const context = document.getElementById('context');
const route = /^#(\d+)\/([a-f0-9-]{36})$/.exec(location.hash);

async function contact(type, token, baseline) {
  if (!route) return null;
  try {
    const response = await chrome.tabs.sendMessage(Number(route[1]),
      { type, token, baseline }, { frameId: 0 });
    return response?.ok ? response : null;
  } catch {
    return null; // Tab closed, navigated, or extension reloaded.
  }
}

function expired() {
  input.disabled = submit.disabled = true;
  context.textContent = 'この入力画面は無効です。';
  error.textContent = '日付と取引タブを確認し、注文パネルから開き直してください。';
}

document.getElementById('cancel').onclick = () => window.close();
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !event.isComposing) window.close();
});
form.onsubmit = async event => {
  event.preventDefault();
  if (submit.disabled) return;
  const raw = input.value.trim().replace(/^−/, '-');
  const value = Number(raw);
  if (!numeric(raw) || Math.abs(value) > 1e9) {
    input.setAttribute('aria-invalid', 'true');
    error.textContent = '±10億 USD以内の金額を半角数字で入力してください。';
    input.focus();
    return;
  }
  submit.disabled = true;
  if (await contact('daily-apply', state.token, value)) window.close();
  else expired();
};
input.oninput = () => {
  input.removeAttribute('aria-invalid');
  error.textContent = '';
};

const state = await contact('daily-read', route?.[2]);
if (!state) expired();
else {
  context.textContent = state.venue + ' · SOL　' + state.date + '（' + state.timeZone + '）';
  input.value = state.baseline ?? '';
  input.disabled = submit.disabled = false;
  input.focus();
  input.select();
}
