// Run positive guard scenarios in a disposable extension built from the tested
// files. Only this copy receives a clock from the simulated exchange feed.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { extension, launchInstalled } = require('./extension-browser.cjs');

module.exports = async function launchGuardBrowser(locale, calibratedVenue) {
  const args = ['--host-resolver-rules=MAP * ~NOTFOUND'];
  if (!calibratedVenue) return launchInstalled(locale, args);
  if (!['bulk', 'phoenix', 'gmtrade'].includes(calibratedVenue)) throw Error('Unknown guard fixture');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'perp-atlas-guard-fixture-'));
  const cleanup = () => fs.rm(root, { recursive: true, force: true });
  try {
    const copy = path.join(root, 'extension');
    await fs.cp(extension, copy, { recursive: true });
    // Expose the unmodified venue readers only inside this fixture. Keep the
    // real worker, receipts, rule engine and decision-time checks on both paths.
    await fs.rename(path.join(copy, 'guard-evidence.js'), path.join(copy, 'fixture-readers.js'));
    await fs.appendFile(path.join(copy, 'fixture-readers.js'), '\nexport {historyEvidence, netPosition};\n');
    await fs.copyFile(path.join(__dirname, 'installed-guard-source.mjs'), path.join(copy, 'guard-evidence.js'));
    await fs.writeFile(path.join(copy, 'fixture-venue.js'), `export default ${JSON.stringify(calibratedVenue)};\n`);
    const browser = await launchInstalled(locale, args, { extensionPath:copy });
    browser.once('close', () => { void cleanup(); });
    return browser;
  } catch (error) {
    await cleanup();
    throw error;
  }
};
