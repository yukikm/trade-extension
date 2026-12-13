// This module only runs on the administrator's machine or in the local load test.
import { randomBytes, randomUUID } from 'node:crypto';

import { closeSync, constants, fstatSync, linkSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { parseUniqueJson, uuid } from '../server/explanation-model.js';

export function loadWorkerInvite(path, news = false) {
  // Validate and read the same private file even if it is being rotated.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let value;
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.mode & 0o077 || info.size > 1024) throw Error('Expected a private 0600 invitation');
    try { value = parseUniqueJson(readFileSync(fd, 'utf8')); } catch { throw Error('Invalid invitation file'); }
  } finally { closeSync(fd); }
  if (typeof value?.user !== 'string' || !uuid.test(value.user) || typeof value.code !== 'string' ||
      !(news ? /^news_[a-zA-Z0-9_-]{43}$/ : /^[a-zA-Z0-9_-]{43}$/).test(value.code) || /^sk-/i.test(value.code) || Object.keys(value).length !== 2)
    throw Error('Invalid invitation');
  return value;
}

export function writeWorkerInvite(path, operation = 'invite', news = false, linkedUser) {
  if (!['invite','rotate','reissue'].includes(operation)) throw Error('Unknown invitation operation');
  const disabled = path + '.disabled';
  if (linkedUser !== undefined && (operation !== 'invite' || !uuid.test(linkedUser))) throw Error('Invalid linked user');
  const user = operation === 'invite' ? linkedUser ?? randomUUID() :
    loadWorkerInvite(operation === 'reissue' ? disabled : path, news).user;
  let code;
  do { code = randomBytes(32).toString('base64url'); } while (/^sk-/i.test(code));
  if (news) code = 'news_' + code;
  const temporary = path + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary, JSON.stringify({user,code}, null, 2) + '\n', {mode:0o600,flag:'wx'});
  try {
    if (operation === 'rotate') renameSync(temporary,path);
    else linkSync(temporary,path); // Atomically publish a finished file only if the active label is free.
    // The disabled copy stays excluded from deployment, including during an interrupted reissue.
  } finally { rmSync(temporary,{force:true}); }
}
