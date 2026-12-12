// Run the publication step with local shell stubs. No repository, credentials,
// GitHub CLI or HTTP access is needed, including for the simulated uploads.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const workflow = readFileSync(join(__dirname,'../.github/workflows/release-browser.yml'),'utf8');
const step = workflow.split('      - name: Attach verified files to the existing release\n')[1]
  .split('        run: |\n')[1].match(/^(?: {10}[^\n]*\n|\n)+/)[0];
assert.match(step,/inspect_assets/);
const shell = `
gh() {
  case "$*" in
    "api repos/example/fixture/releases/tags/$TAG") echo '{"tag_name":"v1.2.3","draft":false,"id":42}' ;;
    "api repos/example/fixture/commits/refs/tags/$TAG --jq .sha") echo "$SOURCE_SHA" ;;
    "api --paginate repos/example/fixture/releases/42/assets?per_page=100")
      if [[ -f queried ]]; then cat after; else touch queried; cat before; fi ;;
    *) return 1 ;;
  esac
}
curl() { echo upload >&2; echo 201; }
` + step;
const base = 'perp-atlas-1.2.3', digest = s => createHash('sha256').update(s).digest('hex');
const dir = mkdtempSync(join(tmpdir(),'release-inventory-'));
try {
  const files = ['.zip','-demo.html','-demo-ja.mp4','-demo-en.mp4'].map(s=>base+s);
  const assets = files.map(name=>({name,state:'uploaded',digest:'sha256:'+digest(name)}));
  for (const name of files) writeFileSync(join(dir,name),name);
  const sums = files.map(name=>digest(name)+'  '+name+'\n').join('');
  const name = base+'-SHA256SUMS-public.txt';
  writeFileSync(join(dir,name),sums);
  assets.push({name,state:'uploaded',digest:'sha256:'+digest(sums)});
  const extra = {name:base+'-beta.zip',state:'uploaded',digest:'sha256:'+digest('private')};
  const pages = (...lists) => lists.map(list=>JSON.stringify(list)).join('\n');
  function verify(before,after,success,uploads) {
    rmSync(join(dir,'queried'),{force:true});
    writeFileSync(join(dir,'before'),before);
    writeFileSync(join(dir,'after'),after);
    const r = spawnSync('bash',['-c',shell],{cwd:dir,encoding:'utf8',env:{
      PATH:process.env.PATH,GH_TOKEN:'fixture',TAG:'v1.2.3',RELEASE_ID:'42',SOURCE_SHA:'a'.repeat(40),
      GITHUB_REPOSITORY:'example/fixture',RUNNER_TEMP:dir,
    }});
    assert.ifError(r.error);
    assert.equal(r.status,success ? 0 : 1,r.stdout+r.stderr);
    assert.equal(r.stderr.match(/^upload$/gm)?.length ?? 0,uploads,r.stdout+r.stderr);
  }
  const all = pages(assets), partial = pages(assets.slice(0,4));
  verify(pages([]),all,true,5);
  verify(partial,all,true,1);
  verify(all,all,true,0);
  verify(pages(assets.slice(0,4),[extra]),all,false,0);
  verify(partial,pages(assets,[extra]),false,1);
  verify(all,partial,false,0);
  verify(pages([assets[0],assets[0]]),all,false,0);
  verify(pages([{...assets[0],digest:extra.digest}]),all,false,0);
  verify(pages({error:'bad response'}),all,false,0);
  console.log('PASS release inventory, retry, unexpected assets before and after upload, duplicates and digests');
} finally {
  rmSync(dir,{recursive:true,force:true});
}
