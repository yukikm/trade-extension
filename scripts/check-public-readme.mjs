import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {launchOptions} from './extension-browser.cjs';
import {renderedReadme} from './public-release-entry.mjs';

const browser=await chromium.launch(launchOptions(false));
try {
  const page=await browser.newPage();
  const url='https://github.com/example/repo/releases/tag/v1.0.0';
  const steps='<ol><li>5分のローソク足を選ぶ</li><li>類似取引を見る</li><li>比較元本を400 USDにする</li></ol>';
  const link='<a href="'+url+'">Release</a>';
  const shell=body=>'<main id="repo-content-pjax-container"><article class="markdown-body" itemprop="text">'+body+'</article></main>';
  await page.setContent(shell(link+steps));await renderedReadme(page,[url]);
  for(const body of ['<!--'+link+'-->'+steps,'<pre>'+url+'</pre>'+steps,'<div hidden>'+link+'</div>'+steps,
    '<details><summary>Details</summary>'+link+'</details>'+steps,'<span style="opacity:0">'+link+'</span>'+steps,
    '<a href="'+url+'"><span hidden>Release</span></a>'+steps,link+'<!--'+steps+'-->',link+'<div hidden>'+steps+'</div>',
    link+steps.replace('類似取引を見る','<span hidden>類似取引を見る</span>')]) {
    await page.setContent(shell(body));await assert.rejects(renderedReadme(page,[url]),/Visible/);
  }
  await page.setContent(shell(steps)+link);await assert.rejects(renderedReadme(page,[url]),/link missing/);
  console.log('PASS rendered README links and three visible steps in Chromium');
} finally {await browser.close();}
