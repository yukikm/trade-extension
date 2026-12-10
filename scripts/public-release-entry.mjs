// Prepare a public README or verify an existing GitHub release without signing in.
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

function target(repository, tag, commit) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || repository.split('/').some(s=>s === '.' || s === '..') ||
      !/^v\d+\.\d+\.\d+$/.test(tag) || !/^[a-f0-9]{40}$/.test(commit)) throw Error('Expected OWNER/REPO vX.Y.Z and a full commit SHA');
  const repo='https://github.com/'+repository, base='perp-atlas-'+tag.slice(1);
  const release=repo+'/releases/tag/'+tag, assets=repo+'/releases/download/'+tag+'/';
  const files=[base+'.zip',base+'-beta.zip',base+'-demo.html',base+'-demo-ja.mp4',base+'-demo-en.mp4'];
  return {repo,base,release,assets,files,source:repo+'/tree/'+commit,sums:base+'-SHA256SUMS.txt'};
}

export function publicReadme(repository,tag,commit) {
  const {release,assets,files,source,sums}=target(repository,tag,commit);
  const link=(title,file)=>'['+title+']('+assets+file+')';
  return [
    '# Perp Atlas '+tag,'',
    'BULK・Pacifica・Phoenix・Jupiter・GMTradeの注文前試算と取引レビューを試せます。',
    'オフライン体験版には架空の相場・約定を使用します。ウォレット、APIキー、注文は不要です。','',
    '[リリース]('+release+') · [対象ソース]('+source+') · '+link('SHA-256',sums),'',
    link('体験版HTML',files[2])+' · '+link('通常版ZIP',files[0])+' · '+link('招待版ZIP',files[1]),'',
    link('操作動画（日本語）',files[3])+' · '+link('Video (English)',files[4]),'',
    '## 3分で試す','',
    '1. 体験版HTMLを保存し、デスクトップ版Chromeで開きます。「ローソク足を選ぶ」で直前の5分足を選びます。',
    '2. 「類似取引を見る」で、選んだ足の条件に合う合成例と約定明細を確認します。',
    '3. 「選択足に似た局面で元本を比較」で比較元本を400 USDに変更し、費用控除後の平均と下位10%を確認します。','',
    '取引所の画面で使う場合はZIPを展開し、Chromeの拡張機能ページでデベロッパーモードを有効にして「パッケージ化されていない拡張機能を読み込む」から選択します。招待版の接続コードは個別の案内で受け取ります。','',
  ].join('\n');
}
export async function checkPublicEntry(repository,tag,commit,fetcher=fetch) {
  const {repo,release,source,assets,files,sums}=target(repository,tag,commit);
  const api='https://api.github.com/repos/'+repository;
  async function read(url) {
    const r=await fetcher(url,{credentials:'omit',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(60000)});
    if (!r.ok) throw Error('Anonymous read failed ('+r.status+'): '+url);
    return r;
  }
  const metadata=await (await read(api)).json();
  if (metadata.private !== false || metadata.full_name !== repository || !metadata.default_branch) throw Error('Public repository or default branch not confirmed');
  const info=await (await read(api+'/releases/tags/'+tag)).json();
  if (info.draft || info.tag_name!==tag || info.html_url!==release) throw Error('Release mismatch');
  const tagCommit=await (await read(api+'/commits/'+tag)).json();
  if (tagCommit.sha!==commit) throw Error('Tag resolves to a different commit');
  const landing=await read(repo), releasePage=await read(release), sourcePage=await read(source);
  for (const response of [landing,releasePage,sourcePage]) await response.body?.cancel();
  const readme=await (await read('https://raw.githubusercontent.com/'+repository+'/'+encodeURIComponent(metadata.default_branch)+'/README.md')).text();
  for (const url of [release,source,...[...files,sums].map(name=>assets+name)])
    if (!readme.includes(']('+url+')')) throw Error('Public README link missing: '+url);
  const expected=new Map();
  for (const name of [...files,sums]) {
    const entries=info.assets.filter(a=>a.name===name && a.state==='uploaded' && a.browser_download_url===assets+name);
    if (entries.length!==1 || !/^sha256:[0-9a-f]{64}$/.test(entries[0].digest)) throw Error('Published asset or digest missing: '+name);
    expected.set(name,entries[0].digest.slice(7));
  }
  const sumText=await (await read(assets+sums)).text();
  if (createHash('sha256').update(sumText).digest('hex')!==expected.get(sums)) throw Error('Checksum file differs from published digest');
  const lines=sumText.trimEnd().split(/\r?\n/);
  for (const name of files) {
    if (!name.endsWith('.mp4') && !lines.includes(expected.get(name)+'  '+name)) throw Error('Release checksum missing: '+name);
    const hash=createHash('sha256');
    for await (const bytes of (await read(assets+name)).body) hash.update(bytes);
    if (hash.digest('hex')!==expected.get(name)) throw Error('Downloaded bytes differ: '+name);
  }
  return {repository,branch:metadata.default_branch,tag,commit,checkedAt:new Date().toISOString(),assets:Object.fromEntries(expected)};
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [action,repository,tag,commit]=process.argv.slice(2);
  if (action==='readme') process.stdout.write(publicReadme(repository,tag,commit));
  else if (action==='check') console.log(JSON.stringify(await checkPublicEntry(repository,tag,commit),null,2));
  else throw Error('Use readme or check, followed by OWNER/REPO vX.Y.Z COMMIT');
}
