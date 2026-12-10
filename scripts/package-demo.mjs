// One self-contained file, using the same HTML, calculations and UI as the ZIP.
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const source = new URL('extension/', root);
const read = name => readFile(new URL(name, source), 'utf8');
const { version } = JSON.parse(await readFile(new URL('package.json', root)));
if (version !== JSON.parse(await read('manifest.json')).version || !/^\d+\.\d+\.\d+$/.test(version))
  throw Error('Expected matching package and extension versions');

const bundle = await build({
  absWorkingDir: fileURLToPath(source),
  entryPoints: ['page-language.js'],
  bundle: true, write: false, metafile: true, format: 'esm', platform: 'browser',
  target: 'chrome120', minify: true, charset: 'utf8', legalComments: 'none',
  supported: { 'inline-script': false },
});
if (bundle.outputFiles.length !== 1 ||
    Object.keys(bundle.metafile.inputs).some(path => !/^[a-z0-9-]+\.js$/.test(path)) ||
    Object.values(bundle.metafile.outputs).some(output => output.imports.length))
  throw Error('Unexpected dependency in the offline replay');
const script = bundle.outputFiles[0].text;
const hash = createHash('sha256').update(script).digest('base64');
const policy = "default-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'; " +
  "style-src 'unsafe-inline'; script-src 'sha256-" + hash + "'";
let html = await read('dashboard.html');
const links = [...html.matchAll(/<link rel="stylesheet" href="([a-z-]+\.css)"\s*\/>/g)];
for (const [link, file] of links) {
  const css = await read(file);
  if (/<\/style|@import|url\(/i.test(css)) throw Error('Unexpected stylesheet dependency in ' + file);
  html = html.replace(link, () => '<style>' + css + '</style>');
}
const entry = '<script type="module" src="page-language.js"></script>';
if (!links.length || !html.includes(entry) || !html.includes('<html lang="ja">') ||
    !html.includes('<meta charset="utf-8" />') || /<\/script/i.test(script))
  throw Error('Unexpected dashboard markup');
html = html
  .replace('<html lang="ja">', '<html lang="ja" data-replay-only>')
  .replace('<meta charset="utf-8" />', match => match + '\n    <meta http-equiv="Content-Security-Policy" content="' + policy + '" />')
  .replace(entry, () => '<script type="module">' + script + '</script>');
await mkdir(new URL('dist/', root), { recursive: true });
const file = new URL('dist/perp-atlas-' + version + '-demo.html', root);
await writeFile(file, html);
console.log(fileURLToPath(file));
