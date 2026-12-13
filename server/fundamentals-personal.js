import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFundamentalsLicense } from './fundamentals-collection.js';

// Chromium derives the ID of an unpacked extension without a manifest key
// from the canonical directory name. An installed build can pin its own ID.
function unpackedOrigin() {
  const path = realpathSync(new URL('../extension/', import.meta.url));
  const id = createHash('sha256').update(path, process.platform === 'win32' ? 'utf16le' : 'utf8')
    .digest('hex').slice(0, 32).replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));
  return 'chrome-extension://' + id;
}

// Explicit personal CLI opt-in only. This local policy never applies to
// invitations or Workers and does not replace an operator's existing limits.
export function personalFundamentalsEnv(env, now = Date.now()) {
  if (env.EXPLANATIONS_INVITES_FILE || env.EXPLANATIONS_EXTENSION_ORIGIN)
    throw Error('Personal analysis requires a local server without invites.');
  for (const name of ['CRYPTOBRIEFING_KEY', 'OPENAI_API_KEY'])
    if (!env[name]?.trim()) throw Error('Set ' + name + ' in .env');
  if (![env.COINGECKO_PRO_API_KEY, env.COINGECKO_DEMO_API_KEY, env.COINGECKO_API_KEY].some(key => key?.trim()))
    throw Error('Set a CoinGecko API key in .env');
  const origin = env.FUNDAMENTALS_EXTENSION_ORIGIN || unpackedOrigin();
  if (!/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) throw Error('Invalid FUNDAMENTALS_EXTENSION_ORIGIN');
  const config = {
    ...env, FUNDAMENTALS_EXTENSION_ORIGIN: origin, FUNDAMENTALS_SEARCH: '1', FUNDAMENTALS_AI: '1',
    FUNDAMENTALS_LICENSE: env.FUNDAMENTALS_LICENSE || JSON.stringify({
      scope: 'local', provider: 'cryptobriefing', id: 'personal-local', holder: 'Crypto Briefing',
      verifiedAt: now, expiresAt: now + 30 * 86_400_000, historyDays: 30, symbols: '*',
      rights: ['fetch', 'process', 'store', 'display', 'translate', 'derivatives', 'externalAI', 'retention'],
      delayMs: 0, retentionMs: 300_000, requestsPerDay: 200, requestMicros: 0, dailyMicros: 0, searchLimit: 12,
    }),
  };
  const license = readFundamentalsLicense(config, 'local', now);
  if (!license?.ai || license.provider !== 'cryptobriefing')
    throw Error('Personal analysis requires local Crypto Briefing settings with external analysis enabled.');
  return config;
}
