import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { verifyMedia } from '../scripts/release-media.mjs';
import { gitSourcePin, releaseSource } from '../scripts/release-source.mjs';

test('media provenance verifies the selected Git commit, tree and bytes in a checkout and its source archive', t=>{
  const temp=mkdtempSync(join(tmpdir(),'rehearsal-source-'));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const repo=join(temp,'repo'), archive=join(temp,'unpacked'), pinFile=join(temp,'approved.json');
  mkdirSync(repo);mkdirSync(archive);
  const source=fileURLToPath(new URL('../',import.meta.url));
  for(const name of ['extension','scripts','package.json','package-lock.json','.gitattributes',
    'server/explanation-model.js','server/market-data.js','server/derivatives.js'])
    cpSync(join(source,name),join(repo,name),{recursive:true});
  const git=(...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8'});
  git('init','-q');git('add','.');
  const commit=()=>git('-c','user.name=Recorder','-c','user.email=recorder@example.invalid','commit','-qm','Pin fixture');
  commit();
  const head=git('rev-parse','HEAD').trim();
  const pin=gitSourcePin(repo,head);writeFileSync(pinFile,JSON.stringify(pin));
  assert.deepEqual(releaseSource(repo,pinFile),pin);
  git('archive','--format=tar','--output='+join(temp,'src.tar'),head);
  execFileSync('tar',['-xf',join(temp,'src.tar'),'-C',archive]);
  assert.deepEqual(releaseSource(archive,pinFile),pin);
  assert.throws(()=>releaseSource(archive,''),/independent source pin/);
  const dist=join(archive,'dist'), receipt=join(dist,'demo-media.json');
  mkdirSync(dist);
  for(const patch of [{sourceCommit:null},{sourceCommit:'0'.repeat(40)},{sourceCommit:'a'.repeat(40)},
    {sourceTree:'b'.repeat(40)},{sourceInputsSha256:'0'.repeat(64)}]){
    writeFileSync(receipt,JSON.stringify({...pin,...patch}));
    for(const dir of [repo,archive])assert.throws(()=>verifyMedia(dist,'demo',dir,pinFile),/approved commit/);
  }
  for(const dir of [repo,archive]){
    for(const name of ['scripts/record-demo.mjs','server/derivatives.js']){
      const file=join(dir,name),original=readFileSync(file);
      writeFileSync(file,'different source');assert.throws(()=>releaseSource(dir,pinFile),/working input/);writeFileSync(file,original);
    }
    const extra=join(dir,'extension/extra.js');
    writeFileSync(extra,'different packaged input');assert.throws(()=>releaseSource(dir,pinFile),/working input/);rmSync(extra);
  }
  // A different commit with identical build inputs is still a different release.
  writeFileSync(join(repo,'README.md'),'Docs only');git('add','README.md');commit();
  const other=gitSourcePin(repo,git('rev-parse','HEAD').trim());
  assert.equal(other.sourceInputsSha256,pin.sourceInputsSha256);
  assert.throws(()=>releaseSource(repo,pinFile),/checkout differs/);
  writeFileSync(pinFile,JSON.stringify(other));
  assert.throws(()=>releaseSource(archive,pinFile),/archive commit or tree/);
});
