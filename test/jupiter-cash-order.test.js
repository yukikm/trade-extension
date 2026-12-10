import test from 'node:test';
import assert from 'node:assert/strict';
import {jupiterCashBounds} from '../extension/jupiter-cash-order.js';

test('Jupiter cash bounds match an exhaustive independent walk of native-size and atomic-payment states',()=>{
  const moves = [2n,-3n,0n];
  for (const a of [-5n,0n,4n]) for (const b of [-5n,0n,4n]) for (const c of [-5n,0n,4n,null]) {
    for (const initial of [0n,1n,2n,4n]) for (const latest of [true,false]) {
      if (initial+2n-3n < 0n) continue;
      const rows = [a,b,c].map((amount,i)=>({amount,moves:[{pda:'A',held:initial,delta:moves[i],latest,count:3}]}));
      rows.push({amount:1n,moves:[]},{amount:-2n,moves:[]});
      let best, worst;
      function walk(remaining,held,n,cash,low,unknown) {
        if (!remaining.length) {
          if (best == null || low>best) best=low;
          if (worst == null || low<worst) worst=low;
        }
        for (const [i,row] of remaining.entries()) {
          const move=row.moves[0], after=held+(move?.delta??0n);
          if (move && (after<0n || (move.delta<=0n && !held) || (latest && !after && n>1))) continue;
          const next=cash+(row.amount??0n), gap=unknown || row.amount==null;
          walk(remaining.filter((_,j)=>i!==j),after,n-Number(!!move),next,gap || next>=low ? low : next,gap);
        }
      }
      walk(rows,initial,3,0n,0n,false);
      const actual=jupiterCashBounds(rows);
      assert.equal(actual.best,best);
      if (c!=null) assert.equal(actual.worst,worst);
    }
  }
});
