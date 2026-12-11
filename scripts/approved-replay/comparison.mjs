// Compare closed positions using only candles available before their entry.
// The selected candle is closed. A position closing during or after it is
// excluded so within-bucket ordering cannot introduce future information.
export function compareReplay(data, selected, principalCents) {
  if (!Number.isSafeInteger(selected) || !data.bars[selected] || !Number.isSafeInteger(principalCents) || principalCents<1 || principalCents>100000000)
    throw Error('Invalid replay inputs');
  const direction=bar=>Math.sign(bar[3]-bar[0]);
  const matches=data.positions.filter(p=>{
    const before=p.fills[0].bar-1, exit=p.fills.at(-1).bar;
    return before>=0 && exit<selected && direction(data.bars[before])===direction(data.bars[selected]);
  });
  const totalBps=matches.reduce((n,p)=>n+BigInt(p.cashBps.net),0n);
  let meanCents=null;
  if(matches.length) {
    const n=BigInt(principalCents)*totalBps, d=10000n*BigInt(matches.length);
    meanCents=Number(n<0n?-((-n+d/2n)/d):(n+d/2n)/d);
    if(!Number.isSafeInteger(meanCents))throw Error('Replay value outside supported range');
  }
  return {ids:matches.map(p=>p.id),meanCents};
}
