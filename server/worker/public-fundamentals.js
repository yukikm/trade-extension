import { createHmac } from 'node:crypto';

// These are separate instances of the existing SQLite-backed classes. The
// instance identity also establishes the scope on eviction and alarm wakeup.
export const publicGate = 'public-fundamentals-v1';
export const publicFeed = 'public-feed';
export const publicRoute = /^\/v2\/public\/fundamentals\/(search|quota|analyze|trends)$/;

const nonempty = value => typeof value === 'string' && !!value.trim();

// Never inherit local or invitation permissions. The common license reader
// checks the public scope, provider, required rights and dates on every use.
export function publicFundamentalsEnv(env) {
  const budget = env.FUNDAMENTALS_PUBLIC_BUDGET_MICROS;
  if (env.FUNDAMENTALS_PUBLIC !== '1' || !nonempty(env.FUNDAMENTALS_PUBLIC_LICENSE) ||
      !nonempty(env.FUNDAMENTALS_PUBLIC_SALT) || env.FUNDAMENTALS_PUBLIC_SALT.trim().length < 32 ||
      typeof budget !== 'string' || !/^[1-9]\d*$/.test(budget) || !Number.isSafeInteger(Number(budget)) ||
      !nonempty(env.OPENAI_API_KEY) || !nonempty(env.CRYPTOBRIEFING_KEY) ||
      ![env.COINGECKO_PRO_API_KEY, env.COINGECKO_DEMO_API_KEY, env.COINGECKO_API_KEY].some(nonempty)) return {};
  return {
    FUNDAMENTALS_SEARCH: '1', FUNDAMENTALS_AI: '1', FUNDAMENTALS_LICENSE: env.FUNDAMENTALS_PUBLIC_LICENSE,
    FUNDAMENTALS_DELETIONS: env.FUNDAMENTALS_DELETIONS, budgetMicros: Number(budget),
    CRYPTOBRIEFING_KEY: env.CRYPTOBRIEFING_KEY, COINGECKO_API_KEY: env.COINGECKO_API_KEY,
    COINGECKO_PRO_API_KEY: env.COINGECKO_PRO_API_KEY, COINGECKO_DEMO_API_KEY: env.COINGECKO_DEMO_API_KEY,
  };
}

// The address never enters object storage, analytics or downstream requests.
// A fresh operation bearer must not reset the address's usage or search limit.
export function publicSource(env, address) {
  return createHmac('sha256', env.FUNDAMENTALS_PUBLIC_SALT)
    .update(Math.floor(Date.now() / 86_400_000) + ':' + address).digest('hex');
}
