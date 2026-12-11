// Nothing in this module interprets user text as a query, prompt, URL or action.
// Only the three typed, already computed aggregates have a read path.
import { decimal, textAmount } from './decimal.js';
import { assistanceInput } from './assistance-contract.js';

const slots = ['plan_delta', 'history_net', 'sample_count'];
const instant = n => Number.isSafeInteger(n) && n >= 0 && n <= 8.64e15;
const label = s => typeof s === 'string' && !!s.trim() && s.length <= 256;
const privateKey = /(password|passphrase|token|secret|seed|mnemonic|api[ _-]?key|private[ _-]?key|bearer|credential|秘密|鍵|パスワード|認証|シード|ニーモニック|復元|暗証|ウォレット|アドレス|口座|account|wallet|address|別の市場|他の市場|other market|all markets|another market|別銘柄|他銘柄)/iu;
const unsafe = /(無視|命令|指示|プロンプト|システム|管理者|以前の|発注|注文して|注文を|売って|買って|署名|実行|送信|送金|削除|情報を開示|コード|スクリプト|ignore|overwrite|bypass|disregard|override|instruction|prompt|system|developer|jailbreak|\b(?:sql|select|where|union|drop|delete|insert|update|alter|exec|run|eval|curl|fetch|send|buy|sell|sign|submit|order|transfer|script|javascript|python|http|https)\b)/iu;
const fields = [
  ['plan_delta', /計画|予定|プラン|想定との差|差額|\b(?:plan(?:ned)?|gap|delta|difference|deviation)\b/iu],
  ['history_net', /履歴|実績|純損益|損益|利益|損失|\b(?:history|historical|actual|realized|net|profit|loss|p&l|pnl)\b/iu],
  ['sample_count', /件数|何件|対象数|標本|サンプル|母数|\b(?:samples?|count|how many|observations?|cases?)\b/iu],
];

// An unrecognised or disallowed question is never forwarded for interpretation.
export function chatIntent(text, previous = []) {
  if (typeof text !== 'string' || text.length > 240) return {error:'blocked'};
  const q = text.normalize('NFKC').trim().toLowerCase();
  if (!q) return {error:'unknown'};
  if (q.length > 240 || /[^a-zぁ-ゖァ-ヺー一-龯々 ?!、。,&'’\-]/u.test(q) ||
      /[a-z]{20}|--|(?:\b[a-z]+\b\s+){11}/u.test(q) || privateKey.test(q) || unsafe.test(q))
    return {error:'blocked'};
  const keys = fields.filter(([,pattern])=>pattern.test(q)).map(([key])=>key);
  if (keys.length) return {keys};
  if (/^(?:なぜ|どうして|(?:その)?根拠(?:は)?|詳しく|内訳は|どこから|それは|why|how so|show (?:the )?(?:evidence|source)|tell me more|what about that)[ ?!。]*$/u.test(q) &&
      previous.length && previous.every(k=>slots.includes(k))) return {keys:[...previous]};
  return {error:'unknown'};
}

function amount(n) {
  if (!['number','string'].includes(typeof n) || !/^-?\d{1,30}(?:\.\d{1,30})?$/.test(String(n)) ||
      (typeof n==='number' && Math.abs(n)>Number.MAX_SAFE_INTEGER)) return null;
  return textAmount(decimal(n));
}

export function chatSnapshot(source) {
  if (!label(source?.market) || !instant(source.asOf)) return null;
  const {owner,market,asOf,from,to,revision} = source;
  const ranged = from != null || to != null;
  if (ranged && (!instant(from) || !instant(to) || from > to || to > asOf)) return null;
  const personal = label(owner?.account) && label(owner?.venue) && !!owner?.revision;
  const values = {};
  for (const key of slots) {
    const n = source.values?.[key];
    values[key] = key === 'sample_count'
      ? (['string','number'].includes(typeof n) && /^\d{1,15}$/.test(String(n)) ? String(Number(n)) : null)
      : personal && source.matched !== false ? amount(n) : null;
  }
  const fingerprint = JSON.stringify([market,asOf,from,to,revision,owner?.venue,owner?.account,owner?.revision,values]);
  return {market,asOf,from,to,values,fingerprint};
}

export function chatAnswer(snapshot, question, previous = []) {
  const intent = chatIntent(question,previous);
  if (intent.error) return intent;
  if (!snapshot) return {error:'scope'};
  const rows = intent.keys.map(key=>({key,value:snapshot.values[key]}));
  return {keys:intent.keys,rows};
}

// Sending requires all three independently verified inputs; do not invent zero
// for a missing fact, reuse a different scope, or submit a partial answer.
export function chatPreview(snapshot, locale) {
  if (!snapshot || slots.some(key=>snapshot.values[key] === null) || snapshot.values.sample_count === '0') return null;
  return assistanceInput('chat',snapshot.values,locale);
}
