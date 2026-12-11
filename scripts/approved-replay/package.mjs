import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import path from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {build} from 'esbuild';
import {prepareReplay,requireData} from './data.mjs';
import {compareReplay} from './comparison.mjs';

const digest=text=>createHash('sha256').update(text).digest('hex');
export const candidateHash=data=>digest(JSON.stringify(data));
const privateName=value=>typeof value==='string' && value.trim().length>0 && value.length<=200;
const mark = {
  participant:'public-anonymized-executions', market:'public-transformed-market-data',
  privacy:'residual-reidentification-reviewed', independent:'independent-recalculation'
};

export async function verifyApprovals(data,sourceHash,receipt,directory) {
  requireData(data.kind==='actual','No real executions approved for distribution');
  const hash=candidateHash(data);
  requireData(receipt?.schema===1 && /^[a-f0-9]{64}$/.test(sourceHash) && receipt.sourceSha256===sourceHash && receipt.candidateSha256===hash && receipt.distribution==='public-offline-html','Review applies to a different dataset or distribution');
  requireData(privateName(receipt.preparedBy),'Missing private preparer record');
  for(const [role,scope] of Object.entries(mark)) {
    const record=receipt.approvals?.[role];
    requireData(record?.scope===scope && privateName(record.approvedBy) && record.sourceSha256===sourceHash && record.candidateSha256===hash && typeof record.evidenceFile==='string' &&
      /^[a-f0-9]{64}$/.test(record.evidenceSha256),'Missing scoped publication evidence');
    const bytes=await readFile(path.resolve(directory,record.evidenceFile));
    requireData(bytes.length>0 && digest(bytes)===record.evidenceSha256,'Publication evidence does not match its recorded digest');
    if (role==='independent') {
      requireData(record.approvedBy.trim()!==receipt.preparedBy.trim(),'Independent recalculation needs a different reviewer');
      let expected;
      try { expected=JSON.parse(bytes.toString('utf8')); } catch { throw Error('Unreadable independent checks'); }
      requireData(expected?.candidateSha256===hash && same(expected.positions,data.positions.map(p=>({id:p.id,...p.cashBps}))),
        'Independent position and fee totals do not match');
      const trial=expected.journey;
      requireData(trial && trial.bar===data.checkInputs.bar && same(trial.principalCents,data.checkInputs.principalCents) &&
        Array.isArray(trial.principalCents) && trial.principalCents.length===2 &&
        trial.principalCents[0]!==trial.principalCents[1] && Array.isArray(trial.results) && trial.results.length===2,'Independent candle or comparison sizes differ from the approved candidate');
      const results=trial.principalCents.map(size=>compareReplay(data,trial.bar,size));
      requireData(results[0].ids.length>0 && same(trial.results,results),'Independent selected candle or size comparison does not match');
      return {hash,bar:trial.bar,principalCents:[...trial.principalCents],results};
    }
  }
}

// No private source, consent documents, reviewer names, original timestamps or
// account identifiers are provided to the bundler or interpolated into HTML.
async function renderReplay(data,checked) {
  requireData(checked.hash===candidateHash(data) && checked.bar===data.checkInputs.bar &&
    same(checked.principalCents,data.checkInputs.principalCents),'Changed replay candidate');
  const bundle=await build({entryPoints:[fileURLToPath(new URL('viewer.mjs',import.meta.url))],bundle:true,write:false,
    target:'chrome120',format:'esm',minify:true,legalComments:'none',supported:{'inline-script':false}});
  const script='const data='+JSON.stringify(data)+';const checks='+JSON.stringify(checked)+';\n'+bundle.outputFiles[0].text;
  requireData(!/<\/script/i.test(script),'Unexpected embedded script boundary');
  const integrity=createHash('sha256').update(script).digest('base64');
  const template=await readFile(new URL('viewer.html',import.meta.url),'utf8');
  return template.replace('SCRIPT_HASH',integrity).replace('/* BUNDLE */',()=>script);
}
export function renderTestReplay(data,checked) {
  requireData(data.kind==='synthetic-test','Browser fixtures must be synthetic');
  return renderReplay(data,checked);
}
async function main(args) {
  const [op,file,review,output]=args;
  requireData((op==='prepare' && args.length===3)||(op==='package'&&args.length===4),'Use prepare SOURCE.json CANDIDATE.json or package SOURCE.json APPROVALS.json OUTPUT.html');
  const bytes=await readFile(file);
  const sourceHash=digest(bytes),data=prepareReplay(JSON.parse(bytes.toString('utf8')));
  if(op==='prepare') {
    await writeFile(review,JSON.stringify(data,null,2)+'\n',{flag:'wx',mode:0o600});
    console.log('Private source SHA-256',sourceHash);
    console.log('Private review candidate SHA-256',candidateHash(data));
  } else {
    const checked=await verifyApprovals(data,sourceHash,JSON.parse(await readFile(review,'utf8')),path.dirname(review));
    await writeFile(output,await renderReplay(data,checked),{flag:'wx',mode:0o600});
    console.log('Prepared approved offline HTML',checked.hash);
  }
}
if(process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url)
  main(process.argv.slice(2)).catch(e=>{console.error(e.message);process.exitCode=1;});
