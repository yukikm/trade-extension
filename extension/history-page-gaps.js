// Observed row dates describe the incomplete page. Only an attested query
// range in the same stream or the exact missing RPC signature can resolve it.
export function scanGaps(scan) {
  if (!scan) return [];
  if (scan.gaps) return scan.gaps;
  const ranges=scan.affectedRanges??[], dated=scan.datedMissingPages??0;
  const items=ranges.map(([from,to],i)=>({from,to,count:i===0?Math.max(1,dated-ranges.length+1):1}));
  const other=(scan.missing??0)-items.reduce((n,g)=>n+g.count,0);
  if (other>0) items.push({count:other});
  return items;
}

export function summarizeGaps(gaps) {
  let missing=0,datedMissingPages=0;
  const ranges=[];
  for (const gap of gaps) {
    missing+=gap.count??1;
    if (Number.isSafeInteger(gap.from) && Number.isSafeInteger(gap.to)) {
      datedMissingPages+=gap.count??1;
      ranges.push([gap.from,gap.to]);
    }
  }
  const affectedRanges=[];
  for (const [from,to] of ranges.sort((a,b)=>a[0]-b[0])) {
    const last=affectedRanges.at(-1);
    if (last && from<=last[1]) last[1]=Math.max(last[1],to);
    else affectedRanges.push([from,to]);
  }
  return {gaps,missing,datedMissingPages,affectedRanges};
}

function subtract(prior,verified) {
  if (prior.unit!==verified?.unit) return [prior];
  const a=BigInt(prior.from), b=BigInt(prior.to), c=BigInt(verified.from), d=BigInt(verified.to);
  if (b<c || d<a) return [prior];
  return [...(a<c?[{...prior,to:String(c-1n)}]:[]),...(d<b?[{...prior,from:String(d+1n)}]:[])];
}
export function reconcilePageGaps(gaps,stream,verified,verifiedRefs) {
  const ids=new Set(verifiedRefs);
  return gaps.flatMap(g=>{
    if (g.stream!==stream) return [g];
    if (g.refs?.length) {
      const refs=g.refs.filter(id=>!ids.has(id));
      return refs.length?[{...g,refs}]:[];
    }
    if (!g.remaining || !verified) return [g];
    const remaining=g.remaining.flatMap(r=>subtract(r,verified));
    return remaining.length?[{...g,remaining}]:[];
  });
}
