// Only deployment reads the local API key. No invite or token is a command-line argument.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { spawnSync } from 'node:child_process';
import { betaExtensionOrigin } from './beta-identity.js';
import { parseUniqueJson, uuid } from '../server/explanation-model.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = join(homedir(), '.perp-atlas', 'worker-invites');
const config = 'server/worker/wrangler.jsonc';
const origin = 'https://perp-atlas-explanations.perp-atlas.workers.dev';
const [command, label, ...other] = process.argv.slice(2);

function run(script, args, env = {}) {
  const childEnv = { ...process.env, ...env };
  for (const key of ['OPENAI_API_KEY', 'COINGECKO_API_KEY', 'COINGECKO_PRO_API_KEY', 'COINGECKO_DEMO_API_KEY',
    'EXPLANATIONS_PAIRING_CODE', 'PERP_ATLAS_TEST_INVITE'])
    if (!(key in env)) delete childEnv[key];
  const p = spawnSync(process.execPath, [script, ...args], { cwd: root, stdio: 'inherit', env: childEnv });
  if (p.status !== 0) throw Error('Failed to run ' + script);
}

function file(name) {
  if (!name || !/^[a-z0-9_-]{1,48}$/.test(name)) throw Error('Use a lowercase local invite label');
  return join(directory, name + '.json');
}

function load(path) {
  // Validate and read the same private file even if it is being rotated.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let value;
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.mode & 0o077 || info.size > 1024) throw Error('Expected a private 0600 invitation');
    try { value = parseUniqueJson(readFileSync(fd, 'utf8')); } catch { throw Error('Invalid invitation file'); }
  } finally { closeSync(fd); }
  if (typeof value?.user !== 'string' || !uuid.test(value.user) || typeof value.code !== 'string' ||
      !/^[a-zA-Z0-9_-]{43}$/.test(value.code) || /^sk-/i.test(value.code) || Object.keys(value).length !== 2)
    throw Error('Invalid invitation');
  return value;
}

function deploy() {
  const invites = readdirSync(directory).filter(name => name.endsWith('.json')).map(name => {
    const { user, code } = load(join(directory, name));
    return { user: user.toLowerCase(), hash: createHash('sha256').update(code).digest('hex') };
  });
  if (['user', 'hash'].some(k => new Set(invites.map(row => row[k])).size !== invites.length))
    throw Error('Duplicate invitation');
  const key = process.env.OPENAI_API_KEY || parseEnv(readFileSync(join(root, '.env'), 'utf8')).OPENAI_API_KEY;
  if (!key?.trim()) throw Error('Missing OPENAI_API_KEY');
  const hashes = JSON.stringify(invites);
  if (hashes.length > 5000) throw Error('Invitation set exceeds one secret');
  const dir = mkdtempSync(join(tmpdir(), 'perp-atlas-deploy-'));
  try {
    const secrets = join(dir, 'bindings.json');
    writeFileSync(secrets, JSON.stringify({ OPENAI_API_KEY: key, INVITE_HASHES: hashes }),
      { mode: 0o600, flag: 'wx' });
    console.log('Publishing with ' + invites.length + ' invite(s).');
    run('node_modules/wrangler/bin/wrangler.js', ['deploy', '--config', config, '--secrets-file', secrets], {
      WRANGLER_LOG_PATH: join(dir, 'wrangler.log'), WRANGLER_LOG_SANITIZE: 'true', WRANGLER_SEND_METRICS: 'false',
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

if (other.length) throw Error('Unexpected arguments');
if (command === 'invite') {
  const path = file(label);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  let code;
  do { code = randomBytes(32).toString('base64url'); } while (/^sk-/i.test(code));
  writeFileSync(path, JSON.stringify({ user: randomUUID(), code }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log('Created a private invitation at ' + path + '. Deploy to activate it.');
} else if (command === 'deploy' && !label) {
  deploy();
} else if (command === 'deploy-code' && !label) {
  // A code update must not replace remote invitations with the local subset.
  run('node_modules/wrangler/bin/wrangler.js', ['deploy', '--config', config, '--keep-vars'], {
    WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_SANITIZE: 'true',
  });
} else if (command === 'package' && !label) {
  run('scripts/package.js', ['--explanation-origin=' + origin]);
} else if (['check', 'live', 'preview', 'browser'].includes(command)) {
  run(['preview', 'browser'].includes(command) ? 'scripts/check-beta-explanations.mjs' : 'scripts/check-worker.mjs',
    command === 'check' ? [] : [command === 'preview' ? '--preview' : '--live'], {
      PERP_ATLAS_TEST_ORIGIN: origin, PERP_ATLAS_TEST_EXTENSION: betaExtensionOrigin,
      PERP_ATLAS_TEST_INVITE: load(file(label)).code,
    });
} else throw Error('Usage: node scripts/worker.mjs invite|check|preview|live|browser LABEL or deploy|deploy-code|package');
