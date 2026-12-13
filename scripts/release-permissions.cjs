const assert = require('node:assert/strict');

// Independent inventory from the reviewed release scope in docs/detail/publication-audit.md.
const apiPermissions = ['activeTab', 'scripting', 'storage'];
const tradeHosts = ['app.bulk.trade', 'app.pacifica.fi', 'www.phoenix.trade', 'jup.ag', 'gmtrade.xyz'];
const apiHosts = ['mainnet-api1.bulk.trade', 'api.pacifica.fi', 'perp-api.phoenix.trade',
  'perps-api.jup.ag', 'gmtrade-web-backend.gmtrade.xyz', 'api.geckoterminal.com'];
const httpsOrigins = hosts => hosts.map(host => 'https://' + host + '/*');
const requiredOrigins = httpsOrigins([...tradeHosts, ...apiHosts]);
const scriptOrigins = httpsOrigins([...tradeHosts, 'trade.gmtrade.xyz', 'phoenix.trade', 'app.phoenix.trade']);
const commonOptional = ['http://127.0.0.1/*', ...httpsOrigins(['api.mainnet-beta.solana.com', 'gmx-solana-sqd.squids.live'])];
const betaOrigin = 'https://perp-atlas-explanations.perp-atlas.workers.dev/*';

function exact(actual, expected, label) {
  assert.deepEqual([...actual].sort(), [...expected].sort(), label);
}

function checkReleaseManifest(manifest, edition) {
  assert.ok(['standard', 'beta'].includes(edition));
  const required = edition === 'beta' ? [...requiredOrigins, betaOrigin] : requiredOrigins;
  exact(manifest.permissions, apiPermissions, 'required API permissions');
  exact(manifest.optional_permissions ?? [], [], 'optional API permissions');
  exact(manifest.host_permissions, required, 'required host permissions');
  exact(manifest.optional_host_permissions, commonOptional, 'optional host permissions');
  exact(new Set(manifest.content_scripts.flatMap(script => script.matches)), scriptOrigins, 'content script hosts');
  return { required:{permissions:apiPermissions, origins:required}, optional:commonOptional };
}

async function checkInstalledPermissions(worker, edition) {
  const manifest = await worker.evaluate(() => chrome.runtime.getManifest());
  const expected = checkReleaseManifest(manifest, edition);
  const effective = await worker.evaluate(async ({required, optional}) => {
    const granted = await chrome.permissions.getAll();
    const hasRequired = await chrome.permissions.contains(required);
    const activeOptional = [];
    for (const origin of optional) {
      if (await chrome.permissions.contains({origins:[origin]})) activeOptional.push(origin);
    }
    return {granted, hasRequired, activeOptional};
  }, expected);
  assert.equal(effective.hasRequired, true, 'required release permissions are active');
  assert.deepEqual(effective.activeOptional, [], 'fresh profile unexpectedly covers an optional host');
  exact(effective.granted.permissions, apiPermissions, 'effective API permissions');
  // getAll can also report injection rights from content_scripts.matches.
  const allowed = new Set([...expected.required.origins, ...scriptOrigins]);
  assert.deepEqual(effective.granted.origins.filter(origin => !allowed.has(origin)), [], 'unexpected effective host');
}

module.exports = { checkReleaseManifest, checkInstalledPermissions };
