// A recording is not byte-reproducible. Bind the captured media to the exact
// portable HTML and check its bytes again before assembling a release.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { releaseSource } from './release-source.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const mediaNames = base => ['ja','en'].flatMap(lang =>
  ['.mp4','-candle.png','-plan.png'].map(suffix => base+'-'+lang+suffix));

export function writeMediaReceipt(dist, base, html, recordingSource) {
  const items = {};
  for (const name of mediaNames(base)) items[name] = sha(readFileSync(join(dist,name)));
  const { sourceCommit, sourceTree, sourceInputsSha256 } = releaseSource();
  if (recordingSource && (recordingSource.sourceCommit!==sourceCommit || recordingSource.sourceTree!==sourceTree ||
      recordingSource.sourceInputsSha256!==sourceInputsSha256)) throw Error('Release source changed while recording');
  const receipt = {sourceCommit, sourceTree, sourceInputsSha256, html:base+'.html', sha256:sha(html), media:items};
  const target = join(dist,base+'-media.json');
  writeFileSync(target+'.tmp', JSON.stringify(receipt,null,2)+'\n');
  renameSync(target+'.tmp',target);
}

export function verifyMedia(dist, base, sourceRoot, pinFile) {
  const receipt = JSON.parse(readFileSync(join(dist,base+'-media.json'),'utf8'));
  const expected = releaseSource(sourceRoot,pinFile);
  if (receipt.sourceCommit!==expected.sourceCommit || receipt.sourceTree!==expected.sourceTree ||
      receipt.sourceInputsSha256!==expected.sourceInputsSha256)
    throw Error('Recording source does not match the approved commit, tree and build inputs.');
  const html = base+'.html';
  if (receipt.html!==html || receipt.sha256!==sha(readFileSync(join(dist,html))))
    throw Error('The walkthrough used a different portable HTML; record this release again.');
  const names=mediaNames(base), lines=[];
  if (Object.keys(receipt.media).length!==names.length) throw Error('Incomplete recording inventory');
  for (const name of names) {
    const path=join(dist,name);
    if (!lstatSync(path).isFile()) throw Error('Missing regular media file: '+name);
    const digest=sha(readFileSync(path));
    if (receipt.media[name]!==digest) throw Error('Media differs from the recording: '+name);
    const {streams,format}=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries',
      'stream=codec_name,codec_type,width,height:format=duration','-of','json',path],{encoding:'utf8'}));
    const stream=streams[0], video=name.endsWith('.mp4');
    if (streams.length!==1 || stream.codec_type!=='video' || stream.codec_name!==(video?'h264':'png') ||
        stream.width!==1600 || stream.height!==900 || (video && !(Number(format.duration)>0 && Number(format.duration)<=180)))
      throw Error('Unexpected media dimensions, codec, audio track or duration: '+name);
    lines.push(digest+'  '+name+'\n');
  }
  const receiptName=base+'-media.json';
  lines.push(sha(readFileSync(join(dist,receiptName)))+'  '+receiptName+'\n');
  return lines;
}
