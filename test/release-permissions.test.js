import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import permissions from '../scripts/release-permissions.cjs';

const base = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url)));
const betaOrigin = 'https://perp-atlas-explanations.perp-atlas.workers.dev/*';
for (const edition of ['standard', 'beta']) {
  test(edition + ' release rejects promoted, missing or broadened host grants', () => {
    const manifest = structuredClone(base);
    if (edition === 'beta') manifest.optional_host_permissions.push(betaOrigin);
    permissions.checkReleaseManifest(manifest, edition);
    const missing = structuredClone(manifest);
    missing.optional_host_permissions.pop();
    assert.throws(() => permissions.checkReleaseManifest(missing, edition), /optional host/);
    const promoted = structuredClone(manifest);
    promoted.host_permissions.push(promoted.optional_host_permissions.pop());
    assert.throws(() => permissions.checkReleaseManifest(promoted, edition), /required host/);
    const wildcard = structuredClone(manifest);
    wildcard.content_scripts[0].matches.push('https://*/*');
    assert.throws(() => permissions.checkReleaseManifest(wildcard, edition), /content script hosts/);
  });
}

test('fresh-install inspection detects an optional host covered by a wider runtime grant', async () => {
  // Chrome can report one wildcard in getAll while contains matches an
  // individual optional origin. Exercise the same calls as the MV3 worker.
  const previous = globalThis.chrome;
  globalThis.chrome = {
    runtime:{getManifest:() => base},
    permissions:{
      getAll:async () => ({permissions:base.permissions, origins:[...base.host_permissions, 'https://*.solana.com/*']}),
      contains:async query => query.origins.every(origin =>
        base.host_permissions.includes(origin) || new URL(origin).hostname.endsWith('.solana.com')),
    },
  };
  try {
    const worker = {evaluate:(read, arg) => read(arg)};
    await assert.rejects(permissions.checkInstalledPermissions(worker, 'standard'), /covers an optional host/);
  } finally {
    if (previous === undefined) delete globalThis.chrome;
    else globalThis.chrome = previous;
  }
});
