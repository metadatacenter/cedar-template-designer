import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createBackend} from '../app/scripts/host-core.mjs';
const auth={getToken:()=> 'test',refreshToken:(_validity,ok)=>ok(true)};
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};

test('page disposal cancels a pending read but lets a dispatched write finish',async()=>{
 const started=deferred(),writeStarted=deferred(),reply=deferred();let writeSignal;
 const request=createBackend(auth,'session',async (_url,{method,signal})=>{
  if(method==='PUT'){writeSignal=signal;writeStarted.resolve();return reply.promise;}
  started.resolve();return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
 });
 const reading=request('/versions');const rejected=assert.rejects(reading,e=>e.name==='AbortError');
 const writing=request('/artifact',{method:'PUT',body:{name:'Kept'}});
 await Promise.all([started.promise,writeStarted.promise]);request.dispose();
 await rejected;assert.equal(writeSignal?.aborted??false,false);
 reply.resolve(new Response('{}',{headers:{ETag:'"2"'}}));assert.equal((await writing).etag,'"2"');
 await assert.rejects(request('/later'),e=>e.name==='AbortError');
});

test('page disposal cancels response-body consumption as well as waiting for headers',async()=>{
 const started=deferred();
 const request=createBackend(auth,'session',async (_url,{signal})=>new Response(new ReadableStream({start(controller){
  controller.enqueue(new TextEncoder().encode('{'));started.resolve();
  signal.addEventListener('abort',()=>controller.error(signal.reason),{once:true});
 }})));
 const reading=request('/versions');const rejected=assert.rejects(reading,e=>e.name==='AbortError');
 await started.promise;request.dispose();await rejected;
});

test('a read cancelled during refresh never dispatches and caller cancellation still propagates',async()=>{
 const refresh=deferred();let dispatches=0;
 const request=createBackend({...auth,refreshToken:(_n,ok)=>refresh.resolve(ok)},'session',async()=>{dispatches++;return new Response('{}');});
 const reading=request('/versions');const rejected=assert.rejects(reading,e=>e.name==='AbortError');
 const complete=await refresh.promise;request.dispose();complete(true);await rejected;assert.equal(dispatches,0);
 const caller=new AbortController(),started=deferred();
 const active=createBackend(auth,'session',async(_url,{signal})=>{started.resolve();return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));});
 const cancelled=active('/versions',{signal:caller.signal});const rejectedCaller=assert.rejects(cancelled,e=>e.name==='AbortError');
 await started.promise;caller.abort();await rejectedCaller;
});
