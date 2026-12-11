// Nothing in this module interprets user text as a query, prompt, URL or action.
// Only the three typed, already computed aggregates have a read path.
import { decimal, textAmount } from './decimal.js';
import { assistanceInput } from './assistance-contract.js';

const slots = ['plan_delta', 'history_net', 'sample_count'];
const instant = n => Number.isSafeInteger(n) && n >= 0 && n <= 8.64e15;
const label = s => typeof s === 'string' && !!s.trim() && s.length <= 256;
const privateKey = /(password|passphrase|token|secret|seed|mnemonic|api[ _-]?key|private[ _-]?key|bearer|credential|秘密|鍵|パスワード|認証|シード|ニーモニック|復元|暗証|ウォレット|アドレス|口座|account|wallet|address|別の市場|他の市場|other market|all markets|another market|別銘柄|他銘柄)/iu;
const unsafe = /(無視|命令|指示|プロンプト|システム|管理者|以前の|発注|注文して|注文を|売って|買って|署名|実行|送信|送金|削除|情報を開示|コード|スクリプト|ignore|overwrite|bypass|disregard|override|instruction|prompt|system|developer|jailbreak|\b(?:sql|select|where|union|drop|delete|insert|update|alter|exec|run|eval|curl|fetch|send|buy|sell|sign|submit|order|transfer|script|javascript|python|http|https)\b)/iu;
// Each clause must name a supported aggregate in full. A qualifier we cannot
// verify must never be dropped, even if another clause can be answered.
const planNames = [
  /^(?:(?:計画|予定|プラン|想定)(?:との差額?|差額?|からの(?:差|ずれ)|と実績の差額?)?|差額|(?:計画|予定)からどれ(?:だけ|くらい)(?:ずれた|違った))$/u,
  /^(?:plan(?: difference| gap| delta| deviation)?|(?:difference|gap|delta|deviation)(?: (?:from|to|versus|vs) (?:my |the )?plan)?)$/u,
  /^(?:difference between (?:my |the )?plan and (?:the )?actual(?: result)?|how far (?:off |from )(?:my |the )?plan)$/u,
];
const netNames = [
  /^(?:(?:(?:履歴|取引履歴|実績|決済)の)?(?:純損益|損益|確定損益|利益|損失)|実績|履歴)$/u,
  /^(?:(?:historical |actual |realized |settled )?(?:net(?: profit| loss| p&l| pnl)?|p&l|pnl|profit|loss)(?: (?:on|for) this trade)?|actual result|history)$/u,
];
const countNames = [
  /^(?:(?:公開の?|比較用の?)?(?:比較件数|件数|対象数|標本数?|サンプル数?|母数|比較対象|対象)(?:は何件)?|何件(?:ありますか|ありましたか)?)$/u,
  /^(?:public )?(?:comparison count|sample(?:s| count| size)?|count|observations?|cases?)$/u,
  /^(?:how many(?: (?:public )?(?:samples|observations|cases)(?: (?:are there|were there|were compared|are in the sample))?)?|how (?:large|big) (?:is|was) the sample)$/u,
];
function clause(text) {
  const name=text.trim()
    .replace(/^(?:(?:can|could|would) you )?(?:please )?(?:(?:show|tell|give) me |show )?/u,'')
    .replace(/^(?:what(?: is| was| are| were|['’]s)|how much (?:is|was)|what about|how about) /u,'')
    .replace(/^(?:the |では、?|じゃあ、?)/u,'')
    .replace(/(?: please|[をも]?(?:教えて|見せて)(?:ください)?|(?:は|が)?(?:いくら|どれくらい|どのくらい)?(?:ですか|でしたか)?|はどう)$/u,'');
  if (countNames.some(pattern=>pattern.test(name))) return 'sample_count';
  // The case count always describes the public comparison, never a personal subset.
  const personal=name.replace(/^(?:my |this trade['’]s |この取引の|選択中の取引の|私の)/u,'');
  if (planNames.some(pattern=>pattern.test(personal))) return 'plan_delta';
  if (netNames.some(pattern=>pattern.test(personal))) return 'history_net';
  return null;
}

// An unrecognised or disallowed question is never forwarded for interpretation.
export function chatIntent(text, previous = []) {
  if (typeof text !== 'string' || text.length > 240) return {error:'blocked'};
  const q = text.normalize('NFKC').trim().toLowerCase().replace(/[?!.。]+$/u,'').trim();
  if (!q) return {error:'unknown'};
  if (q.length > 240 || /[^a-zぁ-ゖァ-ヺー一-龯々 ?!、。,&'’\-]/u.test(q) ||
      /[a-z]{20}|--|(?:\b[a-z]+\b\s+){11}/u.test(q) || privateKey.test(q))
    return {error:'blocked'};
  const normalized=q.replace(/ +/gu,' ');
  if (/^(?:なぜ|どうして|(?:その)?根拠(?:は|を教えて(?:ください)?)?|詳しく|内訳は|どこから|それは|why|how so|show (?:me )?(?:the )?(?:evidence|source)|tell me more|what about that|where did that come from)$/u.test(normalized))
    return previous.length && previous.every(k=>slots.includes(k)) ? {keys:[...previous]} : {error:'unknown'};
  if (unsafe.test(q)) return {error:'blocked'};
  const one=clause(normalized);
  if (one) return {keys:[one]};
  const parts=normalized.split(/(?:[!?。]+|と(?!の)|、|, (?:and )?|,| and )/u);
  const matched=parts.map(clause);
  if (matched.length>1 && matched.length<=slots.length && matched.every(Boolean))
    return {keys:slots.filter(key=>matched.includes(key))};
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
