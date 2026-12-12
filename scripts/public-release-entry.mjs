// Prepare a public README or verify an existing GitHub release without signing in.
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

function target(repository, tag, commit, branch) {
  if (typeof branch!=='string' || !/^[\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+)*$/u.test(branch) ||
      branch.startsWith('-') || branch.includes('..') || branch.endsWith('.') ||
      branch.split('/').some(part=>part.startsWith('.') || part.endsWith('.lock')))
    throw Error('Expected an owner-approved default branch name');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || repository.split('/').some(s=>s === '.' || s === '..') ||
      !/^v\d+\.\d+\.\d+$/.test(tag) || !/^[a-f0-9]{40}$/.test(commit)) throw Error('Expected OWNER/REPO vX.Y.Z and a full commit SHA');
  const repo='https://github.com/'+repository, base='perp-atlas-'+tag.slice(1);
  const release=repo+'/releases/tag/'+tag, assets=repo+'/releases/download/'+tag+'/';
  // Keep this order in sync with the public SHA file in release-browser.yml.
  const files=[base+'.zip',base+'-demo.html',base+'-demo-ja.mp4',base+'-demo-en.mp4'];
  const media=base+'-demo-media.json';
  const all=[...files,base+'-beta.zip',...['ja','en'].flatMap(lang=>['candle','plan'].map(view=>base+'-demo-'+lang+'-'+view+'.png')),media];
  return {repo,base,release,assets,files,all,media,source:repo+'/tree/'+commit,
    internalSums:base+'-SHA256SUMS-with-media.txt',sums:base+'-SHA256SUMS-public.txt'};
}

export function publicReadme(repository,tag,commit,branch) {
  const {release,assets,files,source,sums}=target(repository,tag,commit,branch);
  const link=(title,file)=>'['+title+']('+assets+file+')';
  return [
    '# Perp Atlas '+tag,'',
    'BULK・Pacifica・Phoenix・Jupiter・GMTradeの注文前試算と取引レビューを試せます。',
    'オフライン体験版には架空の相場・約定を使用します。ウォレット、APIキー、注文は不要です。','',
    '承認済みの既定ブランチは `'+branch+'` です。','',
    '[リリース]('+release+') · [対象ソース]('+source+') · '+link('SHA-256',sums),'',
    link('体験版HTML',files[1])+' · '+link('通常版ZIP',files[0]),'',
    link('操作動画（日本語）',files[2])+' · '+link('Video (English)',files[3]),'',
    '## 3分で試す','',
    '1. 体験版HTMLを保存し、デスクトップ版Chromeで開きます。「ローソク足を選ぶ」で直前の5分足を選びます。',
    '2. 「類似取引を見る」で、選んだ足の条件に合う合成例と約定明細を確認します。',
    '3. 「選択足に似た局面で元本を比較」で比較元本を400 USDに変更し、費用控除後の平均と下位10%を確認します。','',
    '取引所の画面で使う場合はZIPを展開し、Chromeの拡張機能ページでデベロッパーモードを有効にして「パッケージ化されていない拡張機能を読み込む」から選択します。','',
  ].join('\n');
}
const hash = bytes=>createHash('sha256').update(bytes).digest('hex');

// The approved directory is obtained independently of the publication being
// checked. Its checksum file and recording receipt are never fetched from GitHub.
async function approvedDigests(target,commit,dir) {
  if (!dir) throw Error('Supply the independently approved #57 distribution directory');
  const bytes=await readFile(join(dir,target.internalSums)), expected=new Map();
  for(const line of bytes.toString('utf8').trimEnd().split(/\r?\n/)) {
    const m=/^([a-f0-9]{64})  ([a-zA-Z0-9._-]+)$/.exec(line);
    if (!m || !target.all.includes(m[2]) || expected.has(m[2])) throw Error('Invalid approved checksum inventory');
    expected.set(m[2],m[1]);
  }
  if(expected.size!==target.all.length) throw Error('Incomplete approved checksum inventory');
  const receiptBytes=await readFile(join(dir,target.media));
  if(hash(receiptBytes)!==expected.get(target.media)) throw Error('Local #57 media receipt differs from approved checksum');
  const receipt=JSON.parse(receiptBytes);
  if(receipt.sourceCommit!==commit || receipt.html!==target.files[1] || receipt.sha256!==expected.get(receipt.html))
    throw Error('Approved recording does not match the requested source commit and HTML');
  const media=target.all.filter(n=>/\.(mp4|png)$/.test(n));
  if(Object.keys(receipt.media??{}).length!==media.length || media.some(n=>receipt.media[n]!==expected.get(n)))
    throw Error('Approved recording inventory mismatch');
  const downloads=new Map(target.files.map(name=>[name,expected.get(name)]));
  const publicSums=target.files.map(name=>expected.get(name)+'  '+name+'\n').join('');
  downloads.set(target.sums,hash(publicSums));
  return downloads;
}

// Inspect the logged-out default repository page as Chromium renders it.
// Markdown-looking text in comments, source listings and closed panels does
// not establish that an anonymous visitor can follow these links.
export async function renderedReadme(page,urls) {
  const candidates=page.locator('#repo-content-pjax-container article.markdown-body[itemprop=text], #readme article.markdown-body');
  const visible=candidates.filter({visible:true});
  if(await visible.count()!==1) throw Error('Visible GitHub repository README not found');
  const seen=await visible.evaluate(article=>{
    const showing=node=>node.checkVisibility({opacityProperty:true,visibilityProperty:true}) &&
      !node.closest('[hidden],[inert],[aria-hidden=true]') && !node.closest('details:not([open])') &&
      node.getClientRects().length>0;
    const text=node=>{
      const walk=document.createTreeWalker(node,NodeFilter.SHOW_TEXT);
      const values=[];
      while(walk.nextNode()) if(showing(walk.currentNode.parentElement)) values.push(walk.currentNode.textContent);
      return values.join(' ').replace(/\s+/g,' ').trim();
    };
    const links=[...article.querySelectorAll('a[href]')].filter(a=>showing(a) && text(a)).map(a=>a.href);
    const lists=[...article.querySelectorAll('ol')].filter(showing).map(list=>
      [...list.children].filter(x=>x.tagName==='LI' && showing(x)).map(text));
    return {links,lists};
  });
  for(const url of urls) if(!seen.links.includes(url)) throw Error('Visible public README link missing: '+url);
  const matches=(text,re)=>typeof text==='string' && re.test(text);
  if(!seen.lists.some(([one,two,three])=>matches(one,/ローソク足|candle/i) && matches(one,/5分|5.minute/i) &&
      matches(two,/類似取引|similar trades/i) && matches(three,/400\s*USD|\$400/i) &&
      matches(three,/元本|notional|position size/i))) throw Error('Visible three-step replay walkthrough missing');
}

async function inspectLanding(repo,urls) {
  const {chromium}=await import('playwright');
  const {launchOptions}=await import('./extension-browser.cjs');
  const browser=await chromium.launch(launchOptions(false));
  try {
    const context=await browser.newContext({serviceWorkers:'block'});
    const page=await context.newPage(), landing=await page.goto(repo,{waitUntil:'domcontentloaded'});
    if(!landing?.ok() || page.url().replace(/\/$/,'')!==repo) throw Error('Anonymous default repository page unavailable');
    await renderedReadme(page,urls);
  } finally {await browser.close();}
}

export async function checkPublicEntry(repository,tag,commit,branch,approvedDirectory,{fetcher=fetch,landing=inspectLanding}={}) {
  const t=target(repository,tag,commit,branch),{repo,release,source,assets,files,sums}=t;
  const expected=await approvedDigests(t,commit,approvedDirectory);
  const api='https://api.github.com/repos/'+repository;
  async function read(url) {
    const r=await fetcher(url,{credentials:'omit',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(60000)});
    if (!r.ok) throw Error('Anonymous read failed ('+r.status+'): '+url);
    return r;
  }
  const metadata=await (await read(api)).json();
  if (metadata.private !== false || metadata.full_name !== repository || !metadata.default_branch) throw Error('Public repository or default branch not confirmed');
  if (metadata.default_branch!==branch) throw Error('Public default branch differs from the owner-approved branch');
  const info=await (await read(api+'/releases/tags/'+tag)).json();
  if (info.draft || info.tag_name!==tag || info.html_url!==release) throw Error('Release mismatch');
  if (!Array.isArray(info.assets) || info.assets.length!==expected.size || info.assets.some(a=>!expected.has(a.name)))
    throw Error('Unexpected public release inventory');
  const tagCommit=await (await read(api+'/commits/'+tag)).json();
  if (tagCommit.sha!==commit) throw Error('Tag resolves to a different commit');
  for(const url of [release,source]) await (await read(url)).body?.cancel();
  await landing(repo,[release,source,...[...files,sums].map(n=>assets+n)]);
  for (const [name,digest] of expected) {
    const entries=info.assets.filter(a=>a.name===name && a.state==='uploaded' && a.browser_download_url===assets+name);
    if(entries.length!==1 || entries[0].digest!=='sha256:'+digest) throw Error('Published asset differs from approved build: '+name);
    const actual=createHash('sha256');
    for await(const bytes of (await read(assets+name)).body) actual.update(bytes);
    if(actual.digest('hex')!==digest) throw Error('Downloaded bytes differ from approved build: '+name);
  }
  return {repository,branch:metadata.default_branch,tag,commit,checkedAt:new Date().toISOString(),assets:Object.fromEntries(expected)};
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [action,repository,branch,tag,commit,approvedDirectory]=process.argv.slice(2);
  if (action==='readme') process.stdout.write(publicReadme(repository,tag,commit,branch));
  else if (action==='check') console.log(JSON.stringify(await checkPublicEntry(repository,tag,commit,branch,approvedDirectory),null,2));
  else throw Error('Use readme or check, followed by OWNER/REPO BRANCH vX.Y.Z COMMIT and the approved directory for check');
}
