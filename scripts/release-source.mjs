// Source identity is independent of the files in dist. A checkout reads Git
// objects; an extracted git archive uses the release approver's external pin.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
// Files needed alongside the extension directory to rebuild all three artifacts.
export const releaseBuildFiles = [
  'package.json', 'scripts/package.js', 'scripts/package-demo.mjs', 'scripts/beta-identity.js',
  'scripts/worker.mjs', 'scripts/beta-invite.mjs', 'server/explanation-model.js',
  'server/market-data.js', 'server/derivatives.js',
];
const files = [
  ...releaseBuildFiles, 'package-lock.json', 'scripts/check-release.mjs',
  'scripts/extension-browser.cjs', 'scripts/record-demo.mjs', 'scripts/release-media.mjs', 'scripts/release-source.mjs',
];
const archiveId = 'scripts/release-archive-id';
const sha = data => createHash('sha256').update(data).digest('hex');
const oid = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) && !/^0+$/.test(value);
const sourceError = message => { throw Error('Release source: '+message); };
const git = (root, args, options={}) => execFileSync('git',['-C',root,...args],{
  stdio:['pipe','pipe','pipe'],maxBuffer:128*1024*1024,...options,
});
function external(root,path) {
  const rel = relative(realpathSync(root),path);
  if (!isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+sep)) sourceError('keep the independently approved pin outside the source and release artifacts');
}
function pinValues(pin) {
  if (pin?.schema!==1 || !oid(pin.sourceCommit) || !oid(pin.sourceTree) ||
      pin.sourceCommit.length!==pin.sourceTree.length || !/^[a-f0-9]{64}$/.test(pin.sourceInputsSha256))
    sourceError('invalid source pin');
  return pin;
}
const sorted = rows => rows.sort((a,b)=>a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
const inputHash = rows => sha(JSON.stringify(sorted(rows)));
function sourceFiles(root) {
  const rows=[];
  function visit(path) {
    const full=join(root,path), info=lstatSync(full);
    if(info.isDirectory()) {
      for(const name of readdirSync(full)) visit(path+'/'+name);
    } else {
      if(!info.isFile())sourceError('input must be a regular file: '+path);
      rows.push([path,(info.mode & 0o111) ? '100755' : '100644',sha(readFileSync(full))]);
    }
  }
  for(const path of ['extension',...files])visit(path);
  return inputHash(rows);
}
export function gitSourcePin(root,commit) {
  if (!oid(commit) || git(root,['cat-file','-t',commit],{encoding:'utf8'}).trim()!=='commit')
    sourceError('provide the full approved Git commit ID');
  const sourceTree=git(root,['rev-parse',commit+'^{tree}'],{encoding:'utf8'}).trim();
  const entries=git(root,['ls-tree','-r','-z',commit,'--','extension',...files],{encoding:'utf8'}).split('\0').filter(Boolean).map(line=>{
    const match=/^(100644|100755) blob ([a-f0-9]+)\t(.+)$/.exec(line);
    if(!match)sourceError('unexpected Git build input');
    return {path:match[3],mode:match[1],blob:match[2]};
  });
  const names=new Set(entries.map(entry=>entry.path));
  if(!names.has('extension/manifest.json') || files.some(name=>!names.has(name)))sourceError('commit lacks required release inputs');
  const objects=git(root,['cat-file','--batch'],{input:entries.map(e=>e.blob+'\n').join('')});
  let offset=0;
  const rows=entries.map(({path,mode,blob})=>{
    const end=objects.indexOf(10,offset);
    const match=/^([a-f0-9]+) blob (\d+)$/.exec(objects.toString('ascii',offset,end));
    if(end<offset || !match || match[1]!==blob)sourceError('unexpected Git object');
    const start=end+1;
    offset=start+Number(match[2]);
    if(objects[offset++]!==10)sourceError('incomplete Git object');
    return [path,mode,sha(objects.subarray(start,offset-1))];
  });
  return pinValues({schema:1,sourceCommit:commit,sourceTree,sourceInputsSha256:inputHash(rows)});
}
export function releaseSource(root=sourceRoot,pinFile=process.env.PERP_ATLAS_RELEASE_SOURCE_PIN) {
  root=realpathSync(root);
  let approved;
  if(pinFile){
    if(!isAbsolute(pinFile))sourceError('use an absolute path for the external source pin');
    const path=realpathSync(pinFile);external(root,path);
    approved=pinValues(JSON.parse(readFileSync(path,'utf8')));
  }
  let checkout;
  try {checkout=realpathSync(git(root,['rev-parse','--show-toplevel'],{encoding:'utf8'}).trim())===root;}
  catch {checkout=false;}
  if(checkout) {
    const head=git(root,['rev-parse','--verify','HEAD^{commit}'],{encoding:'utf8'}).trim();
    const pin=gitSourcePin(root,head);
    if(approved && (pin.sourceCommit!==approved.sourceCommit || pin.sourceTree!==approved.sourceTree ||
        pin.sourceInputsSha256!==approved.sourceInputsSha256))sourceError('checkout differs from the approved source pin');
    approved=pin;
  } else {
    if(!approved)sourceError('an extracted git archive requires the independent source pin from the approved checkout');
    const identity=readFileSync(join(root,archiveId),'utf8').trim().split(/\r?\n/);
    if(identity.length!==2 || identity[0]!==approved.sourceCommit || identity[1]!==approved.sourceTree)
      sourceError('archive commit or tree differs from the approved source pin');
  }
  if(sourceFiles(root)!==approved.sourceInputsSha256)sourceError('working input bytes differ from the approved Git source');
  return approved;
}

if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  try {
    const [op,commit,file,...rest]=process.argv.slice(2);
    if(op!=='pin' || !file || rest.length)sourceError('use pin FULL_COMMIT OUTPUT.json');
    const target=join(realpathSync(dirname(resolve(file))),resolve(file).split(sep).at(-1));
    external(sourceRoot,target);
    writeFileSync(target,JSON.stringify(gitSourcePin(sourceRoot,commit),null,2)+'\n',{flag:'wx',mode:0o600});
  } catch(error) {console.error(error.message);process.exitCode=1;}
}
