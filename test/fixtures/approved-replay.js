// Fixed synthetic receipts and independently worked, rounded expectations.
// Never use this fixture as evidence of a real execution or publication consent.
export const start=Date.UTC(2025,6,1), bucket=1800000;
export function syntheticReplay() {
  return {kind:'synthetic-test',version:'v1',venue:'bulk',marketSource:'venue-candles',symbol:'SOL',basis:'linear-usd',
    bars:[100,102,99,103,104,106].map((close,i)=>({time:start+i*bucket,open:'100',high:String(Math.max(100,close)+1),low:'97',close:String(close)})),
    positions:[{id:'private-order-key',side:'long',fundingUsd:'1',borrowUsd:'0',netUsd:'17',
      fills:[{id:'private-entry-key',time:start+2*bucket+10,phase:'entry',quantity:'2',price:'100',feeUsd:'1'},
        {id:'private-exit-key',time:start+3*bucket+20,phase:'exit',quantity:'2',price:'110',feeUsd:'1'}]}]};
}
export const expectedPositions=[{id:'P1',gross:1000,fees:100,funding:50,borrow:0,net:850,rounding:0}];
export const journey={bar:5,principalCents:[10000,20000],results:[{ids:['P1'],meanCents:850},{ids:['P1'],meanCents:1700}]};
