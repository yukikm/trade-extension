const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const state = globalThis.erasureFixture = {id,delivery:'ack'};
globalThis.chrome = {
  runtime:{id,getURL:path=>new URL(path,location.href).href,onMessage:{addListener:fn=>{state.handler=fn;}}},
  action:{onClicked:{addListener(){}}},
  tabs:{
    query:async()=>[{id:2,url:'https://app.bulk.trade/trade/SOL-USD'}],
    sendMessage:async(_id,notice)=>{
      state.lastNotice=notice;
      if (state.delivery==='frozen') return new Promise(()=>{});
      if (state.delivery==='missing') throw Error('No receiver');
      return {invalidated:true};
    },
  },
};
