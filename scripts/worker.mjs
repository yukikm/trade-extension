// Only deployment reads the local API key. No invite or token is a command-line argument.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { spawnSync } from 'node:child_process';
import { betaExtensionOrigin } from './beta-identity.js';
import { loadWorkerInvite, writeWorkerInvite } from './beta-invite.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = join(homedir(), '.perp-atlas', 'worker-invites');
const fundamentalsDirectory = join(homedir(), '.perp-atlas', 'fundamentals-invites');
const newsDirectory = join(homedir(), '.perp-atlas', 'news-invites');
const config = 'server/worker/wrangler.jsonc';
const origin = 'https://perp-atlas-explanations.perp-atlas.workers.dev';
const [command, label, ...other] = process.argv.slice(2);

function run(script, args, env = {}) {
  const childEnv = { ...process.env, ...env };
  for (const key of Object.keys(childEnv))
    if (/^(FUNDAMENTALS_|APCA_)/.test(key)) delete childEnv[key];
  for (const key of ['OPENAI_API_KEY', 'CRYPTOBRIEFING_KEY', 'COINGECKO_API_KEY', 'COINGECKO_PRO_API_KEY', 'COINGECKO_DEMO_API_KEY',
    'NEWS_INVITE_HASHES', 'NEWS_COINGECKO_PRO_API_KEY', 'NEWS_COINGECKO_DEMO_API_KEY',
    'EXPLANATIONS_PAIRING_CODE', 'PERP_ATLAS_TEST_INVITE'])
    if (!(key in env)) delete childEnv[key];
  const p = spawnSync(process.execPath, [script, ...args], { cwd: root, stdio: 'inherit', env: childEnv });
  if (p.status !== 0) throw Error('Failed to run ' + script);
}

function file(name, dir = directory) {
  if (!name || !/^[a-z0-9_-]{1,48}$/.test(name)) throw Error('Use a lowercase local invite label');
  return join(dir, name + '.json');
}

function inviteHashes(directory) {
  const invites = readdirSync(directory).filter(name => name.endsWith('.json')).map(name => {
    const { user, code } = loadWorkerInvite(join(directory, name));
    return { user: user.toLowerCase(), hash: createHash('sha256').update(code).digest('hex') };
  });
  if (['user', 'hash'].some(k => new Set(invites.map(row => row[k])).size !== invites.length))
    throw Error('Duplicate invitation');
  const hashes = JSON.stringify(invites);
  if (hashes.length > 5000) throw Error('Invitation set exceeds one secret');
  return { hashes, count: invites.length };
}

function publishAccess(bindings) {
  const dir = mkdtempSync(join(tmpdir(), 'perp-atlas-access-'));
  try {
    const path = join(dir, 'bindings.json');
    writeFileSync(path, JSON.stringify(bindings), { mode: 0o600, flag: 'wx' });
    run('node_modules/wrangler/bin/wrangler.js', ['secret', 'bulk', path, '--config', config], {
      WRANGLER_LOG_PATH: join(dir, 'wrangler.log'), WRANGLER_LOG_SANITIZE: 'true', WRANGLER_SEND_METRICS: 'false',
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function deploy() {
  const { hashes, count } = inviteHashes(directory);
  const key = process.env.OPENAI_API_KEY || parseEnv(readFileSync(join(root, '.env'), 'utf8')).OPENAI_API_KEY;
  if (!key?.trim()) throw Error('Missing OPENAI_API_KEY');
  const dir = mkdtempSync(join(tmpdir(), 'perp-atlas-deploy-'));
  try {
    const secrets = join(dir, 'bindings.json');
    writeFileSync(secrets, JSON.stringify({ OPENAI_API_KEY: key, INVITE_HASHES: hashes }),
      { mode: 0o600, flag: 'wx' });
    console.log('Publishing with ' + count + ' invite(s).');
    run('node_modules/wrangler/bin/wrangler.js', ['deploy', '--config', config, '--secrets-file', secrets], {
      WRANGLER_LOG_PATH: join(dir, 'wrangler.log'), WRANGLER_LOG_SANITIZE: 'true', WRANGLER_SEND_METRICS: 'false',
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

if (other.length) throw Error('Unexpected arguments');
if (['fundamentals-invite','fundamentals-reader','fundamentals-rotate','fundamentals-reissue'].includes(command)) {
  const linkedUser = command === 'fundamentals-invite' ? loadWorkerInvite(file(label)).user : undefined;
  mkdirSync(fundamentalsDirectory, { recursive: true, mode: 0o700 });
  const path = file(label, fundamentalsDirectory);
  writeWorkerInvite(path, command === 'fundamentals-reader' ? 'invite' : command.slice('fundamentals-'.length),
    false, linkedUser);
  console.log('Updated a private fundamentals invitation at ' + path + '. Deploy to activate it.');
} else if (['news-invite','news-rotate','news-reissue'].includes(command)) {
  mkdirSync(newsDirectory, { recursive: true, mode: 0o700 });
  const path = file(label, newsDirectory);
  writeWorkerInvite(path, command.slice(5), true);
  console.log('Updated a private candle-news invitation at ' + path + '. Deploy to activate it.');
} else if (command === 'invite') {
  const path = file(label);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeWorkerInvite(path);
  console.log('Created a private invitation at ' + path + '. Deploy to activate it.');
} else if (command === 'rotate' || command === 'reissue') {
  writeWorkerInvite(file(label), command);
  console.log('Updated the private invitation. Deploy to revoke the previous code and sessions.');
} else if (command === 'deploy' && !label) {
  deploy();
} else if (command === 'deploy-fundamentals-access' && !label) {
  const { hashes } = inviteHashes(fundamentalsDirectory);
  publishAccess({ FUNDAMENTALS_INVITE_HASHES: hashes });
} else if (command === 'deploy-news-access' && !label) {
  const hashes = readdirSync(newsDirectory).filter(name => name.endsWith('.json')).map(name =>
    createHash('sha256').update(loadWorkerInvite(join(newsDirectory, name), true).code).digest('hex'));
  if (new Set(hashes).size !== hashes.length || JSON.stringify(hashes).length > 5000)
    throw Error('Invalid news invitation set');
  publishAccess({ NEWS_INVITE_HASHES: JSON.stringify(hashes),
    NEWS_COINGECKO_PRO_API_KEY: process.env.NEWS_COINGECKO_PRO_API_KEY,
    NEWS_COINGECKO_DEMO_API_KEY: process.env.NEWS_COINGECKO_DEMO_API_KEY });
} else if (command === 'deploy-code' && !label) {
  // A code update must not replace remote invitations with the local subset.
  run('node_modules/wrangler/bin/wrangler.js', ['deploy', '--config', config, '--keep-vars'], {
    WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_SANITIZE: 'true',
  });
} else if (command === 'package' && !label) {
  run('scripts/package.js', ['--explanation-origin=' + origin]);
} else if (['preview', 'browser'].includes(command) && !label) {
  run('scripts/check-beta-explanations.mjs', [command === 'preview' ? '--preview' : '--live'],
    { PERP_ATLAS_TEST_ORIGIN: origin });
} else if (['check', 'live'].includes(command)) {
  run('scripts/check-worker.mjs', command === 'check' ? [] : ['--live'], {
    PERP_ATLAS_TEST_ORIGIN: origin, PERP_ATLAS_TEST_EXTENSION: betaExtensionOrigin,
    PERP_ATLAS_TEST_INVITE: loadWorkerInvite(file(label)).code,
  });
} else throw Error('Usage: node scripts/worker.mjs invite|rotate|reissue|news-invite|news-rotate|news-reissue|fundamentals-invite|fundamentals-reader|fundamentals-rotate|fundamentals-reissue|check|live LABEL or preview|browser|deploy|deploy-code|deploy-news-access|deploy-fundamentals-access|package');
