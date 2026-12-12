import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync,writeFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publicReadme,checkPublicEntry } from '../scripts/public-release-entry.mjs';

const repository='example-org/perp-atlas',tag='v0.24.0',commit='a'.repeat(40),prefix='perp-atlas-0.24.0';
const repo='https://github.com/'+repository,release=repo+'/releases/tag/'+tag,downloads=repo+'/releases/download/'+tag+'/';
const api='https://api.github.com/repos/'+repository, hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const media=prefix+'-demo-media.json', sums=prefix+'-SHA256SUMS-with-media.txt', html=prefix+'-demo.html';
const publicSums=prefix+'-SHA256SUMS-public.txt';
const publicNames=[prefix+'.zip',html,prefix+'-demo-ja.mp4',prefix+'-demo-en.mp4'];

function build(origin) {
  const suffixes=['.zip','-beta.zip','-demo.html',...['ja','en'].flatMap(lang=>['.mp4','-candle.png','-plan.png'].map(s=>'-demo-'+lang+s))];
  const files=new Map(suffixes.map(s=>[prefix+s,Buffer.from(origin+s)]));
  files.set(media,Buffer.from(JSON.stringify({sourceCommit:commit,html,sha256:hash(files.get(html)),
    media:Object.fromEntries([...files].filter(([n])=>/\.(mp4|png)$/.test(n)).map(([n,b])=>[n,hash(b)]))})));
  files.set(sums,Buffer.from([...files].map(([n,b])=>hash(b)+'  '+n+'\n').join('')));
  return files;
}
function publicFiles(build) {
  const files=new Map(publicNames.map(n=>[n,build.get(n)]));
  files.set(publicSums,Buffer.from([...files].map(([n,b])=>hash(b)+'  '+n+'\n').join('')));
  return files;
}
function sample(t) {
  const dir=mkdtempSync(join(tmpdir(),'approved-release-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const approved=build('approved');
  for(const n of [sums,media]) writeFileSync(join(dir,n),approved.get(n));
  const pages=new Map([[api,JSON.stringify({private:false,full_name:repository,default_branch:'main'})],
    [api+'/commits/'+tag,JSON.stringify({sha:commit})],[release,'public release'],[repo+'/tree/'+commit,'source']]);
  function publish(files) {
    const assets=[...files].map(([name,b])=>({name,state:'uploaded',browser_download_url:downloads+name,digest:'sha256:'+hash(b)}));
    pages.set(api+'/releases/tags/'+tag,JSON.stringify({draft:false,tag_name:tag,html_url:release,assets}));
    for(const [n,b] of files) pages.set(downloads+n,b);
  }
  publish(publicFiles(approved));
  const fetcher=async(url,options)=>{
    assert.equal(options.credentials,'omit');
    return pages.has(url)?new Response(pages.get(url)):new Response('',{status:404});
  };
  async function landing(url,links) {
    assert.equal(url,repo);assert.ok(links.includes(downloads+publicSums));
    assert.ok(!links.some(link=>link.includes('-beta.zip')||link.includes('with-media')));
    assert.ok(links.includes(downloads+prefix+'-demo-en.mp4'));
  }
  return {dir,pages,publish,check:()=>checkPublicEntry(repository,tag,commit,'main',dir,{fetcher,landing})};
}
test('checks the four public files and their checksum download against the internal ten-file approval',async t=>{
  const result=await sample(t).check();
  assert.equal(result.commit,commit);assert.equal(result.branch,'main');
  assert.deepEqual(Object.keys(result.assets),[...publicNames,publicSums]);
  const readme=publicReadme(repository,tag,commit,'main');
  for(const n of [...publicNames,publicSums]) assert.ok(readme.includes(downloads+n));
  assert.doesNotMatch(readme,/beta\.zip|招待版|with-media/);
});
test('rejects internal assets, incomplete approval, missing downloads and reformatted public checksums',async t=>{
  const {publish,check,dir}=sample(t), approved=build('approved');
  for(const name of [prefix+'-beta.zip',media,sums]) {
    publish(publicFiles(approved).set(name,approved.get(name)));
    await assert.rejects(check,/Unexpected public release inventory/);
  }
  const files=publicFiles(approved);
  files.delete(html);
  publish(files);
  await assert.rejects(check,/Unexpected public release inventory/);
  const altered=publicFiles(approved);
  altered.set(publicSums,altered.get(publicSums).subarray(0,-1));
  publish(altered);
  await assert.rejects(check,/differs from approved build/);
  publish(publicFiles(approved));
  writeFileSync(join(dir,sums),approved.get(sums).toString().replace(/^.*-beta\.zip\n/m,''));
  await assert.rejects(check,/Incomplete approved checksum inventory/);
});
test('refuses private repositories, moved tags, wrong recording source and replaced downloads',async t=>{
  for(const [url,text,message] of [[api,'{"private":true}',/Public repository/],[api,JSON.stringify({private:false,full_name:repository,default_branch:'unapproved'}),/owner-approved branch/],[api+'/commits/'+tag,'{"sha":"x"}',/different commit/],
    [downloads+publicSums,'edited',/Downloaded bytes differ/],[downloads+prefix+'-demo-ja.mp4','edited',/Downloaded bytes differ/]]) {
    const {pages,check}=sample(t);pages.set(url,text);await assert.rejects(check,message);
  }
  const {dir,check}=sample(t);
  const files=build('approved'),receipt=JSON.parse(files.get(media));receipt.sourceCommit='b'.repeat(40);
  const replacement=JSON.stringify(receipt);
  writeFileSync(join(dir,media),replacement);
  writeFileSync(join(dir,sums),files.get(sums).toString().replace(hash(files.get(media)),hash(replacement)));
  await assert.rejects(check,/requested source commit/);
});
test('coherent replacement release with new GitHub digests and recomputed public checksums still fails',async t=>{
  const {publish,check}=sample(t);
  publish(publicFiles(build('replaced')));await assert.rejects(check,/differs from approved build/);
});
