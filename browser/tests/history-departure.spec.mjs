import {test,expect} from '@playwright/test';
import {host,edit} from './host-fixture.mjs';

for(const departure of ['failure','pagehide','beforeunload','cancelled-beforeunload'])test(`history reads handle ${departure}`,async({page})=>{
 const errors=[];page.on('pageerror',error=>errors.push(error.message));
 await page.addInitScript(()=>{
  const fetch=window.fetch;
  window.fetch=(url,options)=>String(url).endsWith('/versions')?new Promise((_,reject)=>{
   window.historyReadStarted=true;window.failHistoryRead=()=>reject(new TypeError('Actual network failure'));
   options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true});
  }):fetch(url,options);
 });
 await host(page);
 if(departure==='cancelled-beforeunload')await edit(page);
 await page.evaluate(()=>{
  window.historyResult='pending';
  document.querySelector('#editor > *').childSource.versions({type:'element',id:'source'},{signal:new AbortController().signal})
   .then(()=>window.historyResult='unexpected success',error=>window.historyResult={name:error.name,status:error.status});
 });
 await expect.poll(()=>page.evaluate(()=>window.historyReadStarted)).toBe(true);
 await page.evaluate(departure=>departure==='failure'?window.failHistoryRead():dispatchEvent(new Event(departure==='cancelled-beforeunload'?'beforeunload':departure,{cancelable:true})),departure);
 if(departure==='cancelled-beforeunload'){
  expect(await page.evaluate(()=>window.historyResult)).toBe('pending');
  await page.evaluate(()=>window.failHistoryRead());
 }
 await expect.poll(()=>page.evaluate(()=>window.historyResult)).toEqual(['pagehide','beforeunload'].includes(departure)?{name:'AbortError',status:undefined}:{name:'Error',status:0});
 expect(errors).toEqual([]);
});
