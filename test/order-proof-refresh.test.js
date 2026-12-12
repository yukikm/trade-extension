import test from 'node:test';
import assert from 'node:assert/strict';
import { advancesPacificaOrder } from '../extension/pacifica-order-ui.js';
import { advancesPhoenixOrder } from '../extension/phoenix-order-ui.js';

const order={unit:'SOL',createdAt:12,state:'accepted',filled:'0',cancelled:'0',remaining:'3'};
const pacifica={...order,updatedAt:12,association:'registered',orderId:'120000',limitPrice:'110',initial:'3'};
const split={...pacifica,state:'partial',filled:'1',remaining:'2',updatedAt:13};
const cancelled={...split,state:'partialCancel',cancelled:'2',remaining:'0',updatedAt:14};

test('Pacifica accepts subsequent partial fills, completion and cancellation without unlinking',()=>{
  assert.ok(advancesPacificaOrder(pacifica,split));
  assert.ok(advancesPacificaOrder(split,cancelled));
  assert.ok(advancesPacificaOrder(cancelled,{...cancelled,journal:'checked'}));
  assert.ok(advancesPacificaOrder(split,{...split,state:'filled',filled:'3',remaining:'0',updatedAt:14}));
});

test('Pacifica withholds older, ambiguous or terminal revisions and changed order terms',()=>{
  for (const change of [{state:'unknown'},{updatedAt:12},{updatedAt:13},{createdAt:11},{orderId:'123'},
      {unit:'BTC'},{initial:'4'},{limitPrice:'111'},{filled:'0.999999999999999999',cancelled:'2.000000000000000001'}])
    assert.equal(advancesPacificaOrder(split,{...cancelled,...change}),false,JSON.stringify(change));
  assert.equal(advancesPacificaOrder(cancelled,{...split,updatedAt:15}),false);
  assert.equal(advancesPacificaOrder(split,{...pacifica,updatedAt:15}),false);
});

const phoenix={...order,packet:'order:41/1/0/7',orderType:'limit',submitted:'3',fills:[]};
const fill={id:'41/2/0',quantity:'1',price:'110',fee:'0.2',signature:'1'.repeat(88),time:13,subMs:'001'};
const maker={...phoenix,state:'partial',filled:'1',remaining:'2',fills:[fill]};
const filled={...maker,state:'filled',filled:'3',remaining:'0',fills:[fill,{...fill,id:'41/2/1',quantity:'2'}]};

test('Phoenix keeps the full set of earlier fills across maker updates',()=>{
  assert.ok(advancesPhoenixOrder(phoenix,maker));
  assert.ok(advancesPhoenixOrder(maker,filled));
  assert.ok(advancesPhoenixOrder(filled,{...filled,fills:[...filled.fills].reverse()}));
  assert.equal(advancesPhoenixOrder(filled,maker),false);
  assert.equal(advancesPhoenixOrder(maker,{state:'unknown',fills:[]}),false);
  for (const change of [{packet:'order:42/1/0/7'},{orderType:'market'},{submitted:'4'},{createdAt:13}])
    assert.equal(advancesPhoenixOrder(maker,{...filled,...change}),false);
  for (const change of [{id:'41/2/2'},{quantity:'2'},{time:14},{subMs:'002'},{fee:'0.3'},{price:'109'},{signature:null}])
    assert.equal(advancesPhoenixOrder(maker,{...filled,fills:[{...fill,...change},filled.fills[1]]}),false);
});
