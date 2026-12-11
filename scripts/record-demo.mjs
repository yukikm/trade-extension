// Capture the actual release HTML in an isolated browser. The outer frame
// supplies chapter captions and a pointer, never changes the app's numbers.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { releaseSource } from './release-source.mjs';
import { writeMediaReceipt } from './release-media.mjs';
import { launchOptions } from './extension-browser.cjs';

const recordingSource = releaseSource();
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url)));
const base = 'perp-atlas-' + version + '-demo';
const html = await readFile(join(dist, base + '.html'));
const size = { width: 1600, height: 900 };
const stage = `<!doctype html><meta charset="utf-8"><style>
  body{background:radial-gradient(ellipse at top right,#245447,#0e2923 80%);color:#fffefa;
    margin:0 80px;font:500 22px system-ui,sans-serif}
  header,footer{display:flex;align-items:center;justify-content:space-between}
  header{height:94px} b{font:700 33px Georgia,serif} b span,small{color:#dded9c}
  h1{font:600 31px system-ui,sans-serif;margin:0;letter-spacing:-.4px}
  iframe{display:block;background:#f4f5ed;border:0;width:1440px;height:748px;border-radius:13px;
    box-shadow:0 12px 36px #071a164d}
  footer{height:58px;font-size:17px;color:#c2dacf}small{font:600 18px ui-monospace,monospace}
  #pointer{position:fixed;pointer-events:none;opacity:0;left:0;top:0;width:22px;height:22px;
    border-radius:50%;border:3px solid #fff;box-shadow:0 0 0 2px #173d33,0 2px 12px #173d3388;
    background:#176450c9;transition:transform .48s ease-in-out,opacity .15s}
  #pointer.press{background:#dded9c;box-shadow:0 0 0 9px #17645050}
</style>
<header><b><span>◩</span> Perp Atlas</b><h1></h1><small>01 / 09</small></header>
<iframe src="/demo.html"></iframe>
<footer><span id="source"></span><span>BULK &nbsp; · &nbsp; Pacifica &nbsp; · &nbsp; Phoenix &nbsp; · &nbsp; Jupiter &nbsp; · &nbsp; GMTrade</span></footer>
<div id="pointer"></div>`;

async function record(browser, lang, dir) {
  const t = (ja, en) => lang === 'ja' ? ja : en;
  const context = await browser.newContext({ locale: t('ja-JP', 'en-US'), viewport: size,
    recordVideo: { dir, size }, serviceWorkers: 'block' });
  const errors = [];
  context.on('weberror', event => errors.push(event.error().message));
  await context.route('**/*', route => {
    const url = route.request().url();
    if (url === 'https://replay.invalid/') return route.fulfill({ contentType:'text/html', body:stage });
    if (url === 'https://replay.invalid/demo.html') return route.fulfill({ contentType:'text/html', body:html });
    errors.push(url);
    return route.abort();
  });
  const page = await context.newPage();
  const wait = ms => page.waitForTimeout(ms);
  page.setDefaultTimeout(7000);
  await page.goto('https://replay.invalid/');
  const app = page.frameLocator('iframe');
  const get = selector => app.locator(selector).first();
  await get('html[lang=' + lang + '] #save:enabled').waitFor();
  await page.locator('#source').evaluate((node, text) => node.textContent = text,
    'v' + version + '    /    ' + t('架空の相場と約定を使ったリプレイ', 'Replay with synthetic prices and fills'));
  let step = 0;
  async function chapter(ja, en) {
    await page.evaluate(({ title, index }) => {
      document.querySelector('h1').textContent = title;
      document.querySelector('small').textContent = '0' + index + ' / 09';
      document.querySelector('#pointer').style.opacity = '0';
    }, { title: t(ja, en), index: ++step });
  }
  async function center(selector) {
    await get(selector).evaluate(node => node.scrollIntoView({ block:'center', behavior:'smooth' }));
    await wait(900);
  }
  async function point(selector, click = false) {
    const node = get(selector);
    await node.scrollIntoViewIfNeeded();
    const box = await node.boundingBox();
    assert.ok(box && box.y >= 90 && box.y < 845, selector);
    await page.locator('#pointer').evaluate((pointer, box) => {
      pointer.style.transform = 'translate(' + (box.x + box.width - 24) + 'px,' +
        (box.y + box.height / 2 - 14) + 'px)';
      pointer.style.opacity = '1';
    }, box);
    await wait(775);
    if (click) {
      await page.locator('#pointer').evaluate(pointer => pointer.classList.add('press'));
      await wait(190);
      await node.click();
      await page.locator('#pointer').evaluate(pointer => { pointer.classList.remove('press'); pointer.style.opacity = '0'; });
    }
  }

  await chapter('SOLの注文サイズを決める前に', 'How much does order size change the downside?');
  await wait(3400);
  await point('#replay-candle', true);
  await get('#chart [role=slider]').press('ArrowLeft');
  await center('#selected');
  await chapter('確定した5分足で現物と先物を比較', 'Compare spot and perp moves on one closed candle');
  assert.match(await get('#selected').innerText(), /23:50 UTC/);
  await page.screenshot({path:join(dist,base+'-'+lang+'-candle.png')});
  await wait(4400);
  await point('#similar', true);
  await chapter('48件中、方向と出来高が似た取引は9件', 'Nine of 48 trades matched the spot move and volume');
  await get('.review-similar').waitFor();
  assert.equal(await get('.review-table tbody td').innerText(), t('9件', '9'));
  await wait(5700);
  await point('#replay-compare', true);
  await chapter('同じ条件で、比較する元本を400ドルに変更', 'Keep the setup and change the second size to $400');
  await wait(1300);
  await get('#compareNotional').fill('400');
  await center('#replay-result');
  assert.match(await get('#replay-result').innerText(), /2,150/);
  await wait(3800);
  await point('#replay-table', true);
  await center('#metrics');
  await chapter('下位10%の平均損益は −9.43ドルと −3.77ドル', 'Worst 10% of outcomes averaged −$9.43 and −$3.77');
  assert.match(await get('#metrics').innerText(), /9\.43.*3\.77/);
  await wait(5500);
  await point('#explain-size .ai-question', true);
  await get('#explain-size .ai-result').waitFor();
  await center('#explain-size');
  await chapter('解説例で重複期間と固定の滑りを確認', 'The offline explanation flags overlap and fixed slippage');
  await wait(5900);
  await point('[data-page=journal]', true);
  await point('details.guard-replay > summary', true);
  await get('[data-guard-stats]').waitFor();
  await center('[data-guard-stats]');
  await chapter('12件を見送ると、損失も利益も減った', 'Skipping 12 trades avoided losses and missed gains');
  assert.match(await get('[data-guard-stats]').innerText(), /18\.89.*19\.71/);
  await wait(6300);
  const sample = app.locator('tr').filter({ hasText:t('計画例付き', 'Sample plan') }).getByRole('button');
  await sample.click();
  await get('.review-comparison').waitFor();
  await center('.review-comparison');
  await chapter('保存済みの計画例と分割約定を照合', 'Compare a sample plan with its simulated fills');
  await page.screenshot({path:join(dist,base+'-'+lang+'-plan.png')});
  await wait(6200);
  await point('[data-page=analysis]', true);
  await get('#replay-guide').evaluate(node => node.ownerDocument.defaultView.scrollTo(0, 0));
  await chapter('取引所と銘柄を選んで、リプレイを試す', 'Choose a market and try the replay');
  await point('#venue');
  await wait(3800);
  assert.deepEqual(errors, []);
  const video = page.video();
  await context.close();
  const output = join(dist, base + '-' + lang + '.mp4');
  execFileSync('ffmpeg', ['-loglevel','error','-y','-i',await video.path(),'-an','-c:v','libx264',
    '-crf','17','-preset','veryfast','-pix_fmt','yuv420p','-movflags','+faststart',output]);
  console.log(output);
}

const directory = await mkdtemp(join(dist, '.record-'));
const browser = await chromium.launch(launchOptions(false));
try {
  await Promise.all(['en', 'ja'].map(lang => record(browser, lang, directory)));
  writeMediaReceipt(dist,base,html,recordingSource);
} finally {
  await browser.close();
  await rm(directory, { recursive:true, force:true });
}
