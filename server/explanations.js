import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { explain, parseUniqueJson, uuid } from './explanation-model.js';
import { ApiError } from './market-data.js';
import { createUsage } from './explanation-usage.js';

const digest = value => createHash('sha256').update(value).digest();

// Read from one private, bounded regular file. Replacing it atomically rotates
// invitations without restarting the server or resetting anyone's allowance.
function readInvites(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 65536 || info.mode & 0o077) throw Error();
    const rows = parseUniqueJson(readFileSync(fd, 'utf8'));
    if (!Array.isArray(rows)) throw Error();
    const users = new Map(), seen = new Set();
    for (const row of rows) {
      if (typeof row?.user !== 'string' || !uuid.test(row.user) || typeof row.code !== 'string' ||
          !/^[A-Za-z0-9_-]{32,128}$/.test(row.code) || Object.keys(row).length !== 2 ||
          users.has(row.user.toLowerCase()) || seen.has(row.code)) throw Error();
      seen.add(row.code);
      users.set(row.user.toLowerCase(), digest(row.code));
    }
    return users;
  } finally {
    closeSync(fd);
  }
}

export function createExplanations(config) {
  const { now, pairingCode, modelKey, explanationsEnabled, invitesFile } = config;
  const enabled = explanationsEnabled && typeof modelKey === 'string' && modelKey.trim() &&
    (invitesFile || typeof pairingCode === 'string' && /^[!-~]{16,128}$/.test(pairingCode));
  if (!enabled) return async () => { throw new ApiError(503, 'explanations_disabled'); };
  const usage = createUsage(config);
  const local = !invitesFile && new Map([['local', digest(pairingCode)]]);
  const sessions = new Map();
  let failures = [];

  function refresh() {
    let users;
    try {
      users = local || readInvites(invitesFile);
    } catch {
      // Missing, unreadable or ambiguous invite files invalidate all sessions.
    }
    for (const [token, session] of sessions) {
      if (session.expiresAt <= now() || !users?.get(session.user)?.equals(session.code)) {
        sessions.delete(token);
        session.controller.abort();
      }
    }
    if (!users) throw new ApiError(503, 'explanations_disabled');
    return users;
  }

  function pair(input, origin) {
    const at = now();
    failures = failures.filter(time => time > at - 60_000);
    if (failures.length >= 8) throw new ApiError(429, 'rate_limited');
    if (typeof input?.code !== 'string' || Object.keys(input).length !== 1)
      throw new ApiError(400, 'invalid_request');
    const submitted = digest(input.code);
    const users = refresh();
    const user = [...users.keys()].find(id => timingSafeEqual(users.get(id), submitted));
    if (!user) {
      failures.push(at);
      throw new ApiError(401, 'unauthorized');
    }
    if ([...sessions.values()].filter(session => session.user === user).length >= 32)
      throw new ApiError(429, 'rate_limited');
    const token = randomBytes(32).toString('base64url');
    const expiresAt = at + 3_600_000;
    sessions.set(digest(token).toString('hex'), { expiresAt, user, code: submitted, origin, controller: new AbortController() });
    return { token, expiresAt, remaining: usage.remaining(user) };
  }

  function authenticate(id, origin, allowOmittedOrigin = false) {
    if (!sessions.has(id)) throw new ApiError(401, 'unauthorized');
    refresh();
    const session = sessions.get(id);
    if (!session || now() >= session.expiresAt ||
        (origin !== session.origin && (origin || !allowOmittedOrigin))) throw new ApiError(401, 'unauthorized');
    return session;
  }

  async function handle(req, path, readBody, signal) {
    const { origin, authorization } = req.headers;
    if (!['/v2/pair', '/v2/quota', '/v2/explanations', '/v2/assistance', '/v2/unpair'].includes(path))
      throw new ApiError(404, 'not_found');
    if (req.method !== (path === '/v2/quota' ? 'GET' : 'POST')) throw new ApiError(405, 'method_not_allowed');
    if (path === '/v2/pair') return pair(await readBody(req, parseUniqueJson), origin);
    if (path === '/v2/unpair') {
      const body = await readBody(req, parseUniqueJson, true);
      if (!body || Array.isArray(body) || typeof body !== 'object' || Object.keys(body).length)
        throw new ApiError(400, 'invalid_request');
    }
    const assistance = path === '/v2/assistance';
    const input = assistance || path === '/v2/explanations' ? await readBody(req, parseUniqueJson) : null;
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization)?.[1];
    const id = token && digest(token).toString('hex');
    // Chrome may omit Origin on an authenticated GET.
    const session = authenticate(id, origin, req.method === 'GET');
    if (path === '/v2/unpair') {
      sessions.delete(id);
      session.controller.abort();
      return { revoked: true };
    }
    if (path === '/v2/quota') return { remaining: usage.remaining(session.user) };
    const explanation = await explain(config, usage, session, req.headers['x-request-id'], input, signal, assistance);
    refresh();
    if (!sessions.has(id)) throw new ApiError(401, 'unauthorized');
    return { explanation, remaining: usage.remaining(session.user) };
  }

  return Object.assign(handle, { usage, authenticate(id, origin) {
    const session = authenticate(id, origin);
    return { user: session.user, signal: session.controller.signal };
  } });
}
