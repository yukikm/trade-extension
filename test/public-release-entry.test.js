import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { publicReadme, checkPublicEntry } from '../scripts/public-release-entry.mjs';

const repository = 'example-org/perp-atlas';
const tag = 'v0.24.0';
const commit = 'a'.repeat(40);
const repo = 'https://github.com/' + repository;
const release = repo + '/releases/tag/' + tag;
const downloads = repo + '/releases/download/' + tag + '/';
const api = 'https://api.github.com/repos/' + repository;
const raw = 'https://raw.githubusercontent.com/' + repository + '/main/README.md';
const prefix = 'perp-atlas-0.24.0';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function sample() {
  const files = new Map(['.zip','-beta.zip','-demo.html','-demo-ja.mp4','-demo-en.mp4'].map(suffix => [
    prefix + suffix, Buffer.from('release bytes for ' + suffix),
  ]));
  const sums = Array.from(files).filter(([name]) => !name.endsWith('.mp4')).map(([name,bytes]) => hash(bytes) + '  ' + name).join('\n') + '\n';
  files.set(prefix + '-SHA256SUMS.txt',Buffer.from(sums));
  const assets = Array.from(files, ([name,bytes]) => ({name,state:'uploaded',browser_download_url:downloads+name,digest:'sha256:'+hash(bytes)}));
  const pages = new Map([
    [api, JSON.stringify({private:false,full_name:repository,default_branch:'main'})],
    [api+'/releases/tags/'+tag,JSON.stringify({draft:false,tag_name:tag,html_url:release,assets})],
    [api+'/commits/'+tag,JSON.stringify({sha:commit})],
    [repo,'public repository'],[release,'public release'],[repo+'/tree/'+commit,'source'],
    [raw,publicReadme(repository,tag,commit)],
    ...Array.from(files,([name,bytes])=>[downloads+name,bytes]),
  ]);
  const fetcher = async (url,options) => {
    assert.equal(options.credentials,'omit');
    return pages.has(url) ? new Response(pages.get(url)) : new Response('',{status:404});
  };
  return {pages,check:()=>checkPublicEntry(repository,tag,commit,fetcher)};
}

test('reads the public default entry, pinned tag and each anonymously downloadable asset',async()=>{
  const result = await sample().check();
  assert.equal(result.commit,commit);
  assert.equal(result.branch,'main');
  assert.equal(Object.keys(result.assets).length,6);
  assert.match(publicReadme(repository,tag,commit),/ウォレット、APIキー、注文は不要/);
});
test('stops if the repository is private, the tag moved or a landing link is missing',async()=>{
  for(const [url, replacement, message] of [
    [api,JSON.stringify({private:true,full_name:repository,default_branch:'main'}),/Public repository/],
    [api+'/commits/'+tag,JSON.stringify({sha:'b'.repeat(40)}),/different commit/],
    [raw,publicReadme(repository,tag,commit).replace('-beta.zip','-other.zip'),/link missing/],
  ]) {
    const {pages,check} = sample();
    pages.set(url,replacement);
    await assert.rejects(check,message);
  }
});
test('detects substituted video and checksum downloads',async()=>{
  for(const [file, message] of [['-demo-en.mp4',/Downloaded bytes differ/],['-SHA256SUMS.txt',/Checksum file differs/]]) {
    const {pages,check} = sample();
    pages.set(downloads+prefix+file,'different bytes');
    await assert.rejects(check,message);
  }
});
