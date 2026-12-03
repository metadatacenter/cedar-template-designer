import {acceptPayload} from './helpers/validation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {DesignerCoordinator} from '../app/scripts/host-state.mjs';
import {DesignerDraftStore, discardable, draftScope, readDraft} from '../app/scripts/host-draft.mjs';
import {BackendError, useDeploymentApi} from '../app/scripts/host-core.mjs';
const opened={'@id':'item','schema:name':'Opened'};
const designer={currentArtifact:{...opened,'schema:name':'Edited'},isDirty:true,validationReport:{valid:true,canSave:true,issues:[]},validate(){return this.validationReport}};
const fresh=()=>{const state=new DesignerCoordinator(acceptPayload);state.loaded({artifact:opened,etag:'"1"',writable:true});return state};
test('pre-dispatch journal restores a pending update without callbacks and checks its stored outcome',()=>{
  const state=fresh(),attempt=state.beginSave(designer);attempt.write={body:attempt.artifact,createsIdentity:false};
  const copy=JSON.parse(JSON.stringify(state.captureRecovery(attempt)));
  const restored=fresh();restored.restoreRecovery(copy);
  assert.equal(restored.report(designer).canSave,false);assert.equal(restored.canCheckSave,true);
  const check=restored.beginCheck();assert.equal(restored.checked(check,{data:opened,etag:'"1"'},true),'unchanged');
  restored.finishCheck(check);assert.equal(restored.report(designer).canSave,true);
});
test('a changed stored revision or current permission never becomes writable from a snapshot',()=>{
  for(const [etag,writable] of [['"2"',true],['"1"',false]]){
    const state=fresh(),copy=state.captureRecovery(),restored=fresh();
    restored.loaded({artifact:opened,etag,writable});restored.restoreRecovery(copy);
    assert.equal(restored.report(designer).canSave,false);assert.equal(restored.etag,'"1"');
  }
});
test('storage isolates deployment, account, collection, identity and create folder',()=>{
  const scope=draftScope('api','u',{collection:'templates',id:'item'},'home');
  for(const other of [draftScope('api2','u',{collection:'templates',id:'a'},'home'),draftScope('api','v',{collection:'templates',id:'a'},'home'),draftScope('api','u',{collection:'fields',id:'a'},'home'),draftScope('api','u',{collection:'templates',id:'b'},'home'),draftScope('api','u',{collection:'templates'},'home')])assert.notEqual(other,scope);
  const storage=new Map(),store=new DesignerDraftStore(scope,{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)});
  const value={format:'cedar-host-draft',version:1,scope,draft:{format:'cedar-designer-draft',version:1,state:'{}'},coordinator:fresh().captureRecovery()};
  store.write(value);assert.deepEqual(store.read(),JSON.parse(JSON.stringify(value)));assert.throws(()=>readDraft(JSON.stringify(value),'another'));
  assert.throws(()=>readDraft(JSON.stringify({...value,coordinator:{...value.coordinator,stored:{'@id':'other'}}}),scope));
  store.clear();assert.equal(store.read(),null);
});
for(const severity of ['errors','warnings'])test(`restored ${severity} stay bound to their rejected draft until it changes`,()=>{
  const component={...designer,currentArtifact:structuredClone(designer.currentArtifact)};
  const state=fresh(),attempt=state.beginSave(component);
  state.failed({status:400,data:{validationReport:{[severity]:[{location:'/schema:name',message:'Review the name'}]}}},attempt);state.finish(attempt);
  const restored=fresh();restored.restoreRecovery(JSON.parse(JSON.stringify(state.captureRecovery())));
  assert.equal(restored.report(component).server[0]?.message,'Review the name');
  assert.equal(restored.report(component).canSave,severity==='warnings');
  component.currentArtifact['schema:name']='Corrected';
  assert.equal(restored.report(component).server.length,0);assert.equal(restored.report(component).canSave,true);
});

// A create or new version is journaled with the identity it is sent under before it is sent, so a lost
// answer can be settled after a reload or a sign-in. Identities sit on https://repo.test/.
useDeploymentApi('https://resource.test');
const UUID='0f1e2d3c-4b5a-4968-8776-655443322110';
const SOURCE='https://repo.test/templates/'+UUID;
const MINTED='https://repo.test/templates/6a3d1f0e-2b4c-4d5e-8f60-718293a4b5c6';
const ELEMENT='https://repo.test/template-elements/6a3d1f0e-2b4c-4d5e-8f60-718293a4b5c6';
const memory=()=>{const storage=new Map();return {getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)};};
const component=()=>({currentArtifact:{'@id':SOURCE,'schema:name':'Submitted',properties:{}},validationReport:{valid:true,canSave:true,issues:[]},
  validate(){return this.validationReport},captureDraft:()=>({format:'cedar-designer-draft',version:1,state:'{}'})});
/** A page that sent a create or new version under MINTED, journaled before dispatch, whose answer was lost. */
function journaled(operation,{lose=true}={}){
  const scope=draftScope('api','u',{collection:'templates',id:operation==='create'?'':UUID},'home');
  const store=new DesignerDraftStore(scope,memory()),designer=component(),state=new DesignerCoordinator(acceptPayload);
  if(operation==='create')state.loaded({writable:true});
  else state.loaded({artifact:{'@id':SOURCE,'schema:name':'Opened','bibo:status':'bibo:draft'},etag:'"opened"',writable:true});
  const attempt=state.beginSave(designer);
  attempt.write={createsIdentity:true,operation,identity:state.identity(()=>MINTED),body:{...attempt.artifact,'@id':operation==='create'?MINTED:SOURCE}};
  store.write(store.capture(designer,state,attempt));
  const beforeDispatch=store.read();
  if(lose){state.failed(new BackendError(0),attempt);state.finish(attempt);store.write(store.capture(designer,state));}
  return {scope,store,state,beforeDispatch,raw:()=>store.backend.getItem(store.key)};
}
for(const operation of ['create','version'])test(`a ${operation} identity round-trips through capture, readDraft and restore`,()=>{
  const {scope,store,beforeDispatch}=journaled(operation);
  for(const value of [beforeDispatch,store.read()]){
    assert.equal(value.coordinator.identity,MINTED);assert.equal(value.coordinator.creation.id,MINTED);
    assert.equal(value.coordinator.uncertainCreation,true);assert.equal(discardable(value),false);
    if(operation==='version')assert.deepEqual([value.coordinator.creation.source,value.coordinator.creation.etag],[SOURCE,'"opened"']);
  }
  const restored=new DesignerCoordinator(acceptPayload);
  if(operation==='create')restored.loaded({writable:true});
  else restored.loaded({artifact:{'@id':SOURCE,'schema:name':'Opened','bibo:status':'bibo:draft'},etag:'"opened"',writable:true});
  restored.restoreRecovery(readDraft(JSON.stringify(store.read()),scope).coordinator);
  assert.equal(restored.uncertainCreation,true);assert.equal(restored.reloadRequired,true);
  assert.equal(restored.canCheckSave,true);assert.equal(restored.creation.id,MINTED);
  assert.equal(restored.identity(()=>assert.fail('a second identity was minted')),MINTED);
});
for(const operation of ['create','version'])test(`a ${operation} identity is refused in another scope or form`,()=>{
  const {store,raw}=journaled(operation);
  const value=JSON.parse(raw());
  const id=operation==='create'?'':UUID;
  const elsewhere=[draftScope('api','u',{collection:'template-elements',id},'home'),draftScope('api','u',{collection:'templates',id:operation==='create'?UUID:''},'home')];
  for(const other of [draftScope('api2','u',{collection:'templates',id},'home'),draftScope('api','v',{collection:'templates',id},'home'),...elsewhere])
    assert.throws(()=>readDraft(raw(),other));
  // Relabelled for another collection or route, the identity no longer belongs there.
  for(const other of elsewhere)assert.throws(()=>readDraft(JSON.stringify({...value,scope:other}),other));
  const altered=change=>JSON.stringify({...value,coordinator:{...value.coordinator,...change(value.coordinator)}});
  for(const change of [
    ()=>({identity:ELEMENT,creation:{...value.coordinator.creation,id:ELEMENT}}),
    ()=>({identity:'templates/'+UUID,creation:{...value.coordinator.creation,id:'templates/'+UUID}}),
    ()=>({identity:'https://repo.other/templates/'+UUID,creation:{...value.coordinator.creation,id:'https://repo.other/templates/'+UUID}}),
    ()=>({identity:MINTED.replace(/c6$/,'c7')}),
    ()=>({creation:{...value.coordinator.creation,operation:operation==='create'?'version':'create'}}),
    ()=>({creation:null}),
    ...(operation==='version'?[()=>({creation:{...value.coordinator.creation,source:'https://repo.test/templates/'+MINTED.slice(-36)}})]:[]),
  ])assert.throws(()=>readDraft(altered(change),store.scope));
  // The coordinator refuses what the scope cannot judge: a creation that is not unsettled, or that disagrees with what was opened.
  const coordinator=readDraft(raw(),store.scope).coordinator;
  for(const change of [{uncertainCreation:false},{creation:{...coordinator.creation,submitted:null}},{creation:{...coordinator.creation,projection:[]}},
    ...(operation==='version'?[{creation:{...coordinator.creation,etag:'"other"'}},{creation:{...coordinator.creation,submitted:{...coordinator.creation.submitted,'@id':MINTED}}}]
      :[{creation:{...coordinator.creation,submitted:{...coordinator.creation.submitted,'@id':SOURCE}}},{creation:{...coordinator.creation,source:SOURCE}},
        {creation:{...coordinator.creation,etag:'"opened"'}},{stored:{'@id':SOURCE}}]),
    {identity:operation==='create'?SOURCE:MINTED.replace(/c6$/,'c7')},
    ...(operation==='version'?[{creation:{...coordinator.creation,source:1}},{stored:{...coordinator.stored,'@id':MINTED}},{creation:{...coordinator.creation,etag:1}}]:[])])
    assert.throws(()=>new DesignerCoordinator(acceptPayload).restoreRecovery({...coordinator,...change}));
});
test('a journal written before identities were sent keeps its guard and cannot be checked',()=>{
  const {store,raw}=journaled('create');
  const legacy=JSON.parse(raw());delete legacy.coordinator.identity;delete legacy.coordinator.creation;
  store.write(legacy);const value=store.read();
  assert.equal(discardable(value),false);
  const restored=new DesignerCoordinator(acceptPayload);restored.loaded({writable:true});restored.restoreRecovery(value.coordinator);
  assert.equal(restored.reloadRequired,true);assert.equal(restored.canCheckSave,false);assert.equal(restored.beginCheck(),null);
  assert.equal(restored.report(component()).canSave,false);
});
test('Discard is refused until a create or new version is settled, and allowed once it is',()=>{
  const {store,state}=journaled('create');
  assert.equal(discardable(store.read()),false);
  const check=state.beginCheck();assert.equal(state.settleCreation(check,{created:null,writable:true}),'absent');state.finishCheck(check);
  store.write(store.capture(component(),state));
  const settled=store.read();
  assert.equal(discardable(settled),true);
  // The identity outlives the settlement, so a Save after a reload cannot mint a second one.
  assert.equal(settled.coordinator.identity,MINTED);assert.equal(settled.coordinator.creation,undefined);
  const restored=new DesignerCoordinator(acceptPayload);restored.loaded({writable:true});restored.restoreRecovery(settled.coordinator);
  assert.equal(restored.reloadRequired,false);assert.equal(restored.canCheckSave,false);
  assert.equal(restored.identity(()=>assert.fail('a second identity was minted')),MINTED);
  // Until its answer arrives, a write journaled before dispatch is unsettled too.
  assert.equal(discardable(journaled('version',{lose:false}).store.read()),false);
});

// A retained journal is read back after a reload, so every part of it is checked before the page adopts any.
const RELEASE={'@id':'https://repo.test/template-elements/release','schema:name':'Release','bibo:status':'bibo:published'};
/** A journal holding every optional part: a refused access to recheck, a server finding, a superseded shape and an assessed release. */
function everyPart(){
  const state=new DesignerCoordinator(acceptPayload),document={...opened,properties:{Part:{...RELEASE}}};
  state.loaded({artifact:opened,etag:'"1"',writable:true,superseded:[{location:'/properties/Old',code:'legacy'}]});
  state.rememberReplacement(RELEASE,document);
  const attempt=state.beginSave({...designer,currentArtifact:structuredClone(document)});
  state.failed(new BackendError(403,{validationReport:{errors:[{location:'/schema:name',message:'Refused'}]}}),attempt);state.finish(attempt);
  return JSON.parse(JSON.stringify(state.captureRecovery()));
}
test('a journal holding every part restores, and a malformed part is refused before the page adopts anything',()=>{
  const journal=everyPart();
  assert.deepEqual([journal.pending.purpose,journal.server.issues.length,journal.superseded.length,journal.replacements.length],['access',1,1,1]);
  const restored=fresh();restored.restoreRecovery(journal);assert.equal(restored.canRecheckAccess,true);
  const issue=journal.server.issues[0],entry=journal.replacements[0];
  for(const [label,change] of [
    ['a journal that is not an object',()=>null],['a list',()=>[]],
    ['committed that is not a boolean',j=>({...j,committed:'yes'})],['reloadRequired that is not a boolean',j=>({...j,reloadRequired:1})],
    ['uncertainCreation that is not a boolean',j=>({...j,uncertainCreation:'no'})],
    ['a stored artifact that is a list',j=>({...j,stored:[]})],['a projection that is text',j=>({...j,projection:'text'})],['an ETag that is a number',j=>({...j,etag:1})],
    ['a pending update opened on a list',j=>({...j,pending:{...j.pending,opened:[]}})],['a pending update that submitted nothing',j=>({...j,pending:{...j.pending,submitted:null}})],
    ['a pending update without its projection',j=>({...j,pending:{...j.pending,projection:[]}})],['a pending update without an ETag',j=>({...j,pending:{...j.pending,etag:1}})],
    ['a pending update of another purpose',j=>({...j,pending:{...j.pending,purpose:'publish'}})],
    ['superseded shapes that are not a list',j=>({...j,superseded:{}})],['a superseded shape at a relative location',j=>({...j,superseded:[{location:'properties/Old',code:'legacy'}]})],
    ['replacements that are not a list',j=>({...j,replacements:{}})],['a replacement without its release',j=>({...j,replacements:[{...entry,artifact:null}]})],
    ['a replacement without its projection',j=>({...j,replacements:[{...entry,projection:'text'}]})],
    ['a replacement whose identity is not text',j=>({...j,replacements:[{artifact:{...entry.artifact,'@id':1},projection:{...entry.projection,'@id':1}}]})],
    ['a replacement projected from another release',j=>({...j,replacements:[{...entry,projection:{...entry.projection,'@id':'https://repo.test/template-elements/other'}}]})],
    ['a replacement that is not a release',j=>({...j,replacements:[{...entry,artifact:{...entry.artifact,'bibo:status':'bibo:draft'}}]})],
    ['server findings without their key',j=>({...j,server:{...j.server,key:1}})],['server findings with a payload key that is not text',j=>({...j,server:{...j.server,payloadKey:1}})],
    ['server findings that are not a list',j=>({...j,server:{...j.server,issues:null}})],['a server finding that is not an object',j=>({...j,server:{...j.server,issues:[null]}})],
    ['a server finding without a message',j=>({...j,server:{...j.server,issues:[{...issue,message:1}]}})],
    ['a server finding without a location',j=>({...j,server:{...j.server,issues:[{...issue,location:null}]}})],
    ['a server finding of another severity',j=>({...j,server:{...j.server,issues:[{...issue,severity:'info'}]}})],
    ['a server finding from another source',j=>({...j,server:{...j.server,issues:[{...issue,source:'payload'}]}})],
    ['an identity that is not text',j=>({...j,identity:1})],
  ]){
    const state=fresh();
    assert.throws(()=>state.restoreRecovery(change(structuredClone(journal))),Error,label);
    assert.equal(state.etag,'"1"',label);assert.equal(state.reloadRequired,false,label);assert.equal(state.canRecheckAccess,false,label);
    assert.equal(state.report(designer).canSave,true,label);
  }
});
test('a journal written before superseded shapes, replacements, identities and payload keys restores and can be retained again',()=>{
  const legacy=everyPart();
  for(const key of ['superseded','replacements','identity','creation'])delete legacy[key];
  delete legacy.server.payloadKey;
  const restored=fresh();restored.restoreRecovery(legacy);
  // The finding stays bound to the document it was reported for.
  const submitted={...designer,currentArtifact:{...opened,properties:{Part:{...RELEASE}}}};
  assert.equal(restored.canRecheckAccess,true);assert.equal(restored.report(submitted).server[0].message,'Refused');
  // What the page captures after restoring it is a journal the next reload restores too.
  const again=fresh();again.restoreRecovery(JSON.parse(JSON.stringify(restored.captureRecovery())));
  assert.equal(again.canRecheckAccess,true);
  const check=again.beginCheck();assert.equal(again.checked(check,{data:opened,etag:'"1"'},true),'unchanged');again.finishCheck(check);
  assert.equal(again.report(designer).canSave,true);
});
// A refused update leaves nothing pending, but its journal still asks for a reload. Restored over the
// revision it was written from, the page can lift that block with Recheck access rather than a reload.
test('a journal asking for a reload with nothing pending restores with Recheck access, which survives being retained again',()=>{
  const state=fresh(),attempt=state.beginSave(designer);
  state.failed(new BackendError(412),attempt);state.finish(attempt);
  const journal=JSON.parse(JSON.stringify(state.captureRecovery()));
  assert.deepEqual([journal.reloadRequired,journal.pending],[true,undefined]);
  const restored=fresh();restored.restoreRecovery(journal);
  assert.equal(restored.canRecheckAccess,true);assert.equal(restored.canCheckSave,false);assert.equal(restored.report(designer).canSave,false);
  const again=fresh();again.restoreRecovery(JSON.parse(JSON.stringify(restored.captureRecovery())));
  assert.equal(again.canRecheckAccess,true);
  const check=again.beginCheck();assert.equal(again.checked(check,{data:opened,etag:'"1"'},true),'unchanged');again.finishCheck(check);
  assert.equal(again.report(designer).canSave,true);
});
// Sign in again, after a create refused for the session, reloads the page, and the restored draft may then be saved.
test('a journal of a create refused for the session restores with Save allowed',()=>{
  const state=new DesignerCoordinator(acceptPayload),component={...designer,currentArtifact:{'schema:name':'New'}};
  state.loaded({writable:true});
  const attempt=state.beginSave(component);state.failed(new BackendError(401),attempt);state.finish(attempt);
  assert.equal(state.reloadRequired,true);
  const restored=new DesignerCoordinator(acceptPayload);restored.loaded({writable:true});
  restored.restoreRecovery(JSON.parse(JSON.stringify(state.captureRecovery())));
  assert.equal(restored.reloadRequired,false);assert.equal(restored.report(component).canSave,true);
});
test('a journal restored over a different opening keeps saving blocked',()=>{
  const journal=JSON.parse(JSON.stringify(fresh().captureRecovery()));
  // The same revision label holding other content is a different opening.
  const renamed=new DesignerCoordinator(acceptPayload);renamed.loaded({artifact:{...opened,'schema:name':'Renamed elsewhere'},etag:'"1"',writable:true});
  renamed.restoreRecovery(journal);assert.equal(renamed.reloadRequired,true);assert.equal(renamed.report(designer).canSave,false);
  // A create's journal restored over an artifact that has been opened is too.
  const create=new DesignerCoordinator(acceptPayload);create.loaded({writable:true});
  const existing=fresh();existing.restoreRecovery(JSON.parse(JSON.stringify(create.captureRecovery())));
  assert.equal(existing.reloadRequired,true);assert.equal(existing.report(designer).canSave,false);
});
test('a journal restored after the opening read failed leaves the page ready, not failed',()=>{
  const journal=JSON.parse(JSON.stringify(fresh().captureRecovery()));
  const state=new DesignerCoordinator(acceptPayload);state.failLoad();assert.equal(state.loadFailed,true);
  state.restoreRecovery(journal);
  assert.equal(state.loadFailed,false);assert.equal(state.ready,true);assert.equal(state.report(designer).phase,'reload');
});
// A server may answer without an ETag. The page then holds none, and must still be able to restore what it retains.
test('a journal retained while the page holds no ETag restores with saving blocked',()=>{
  const state=fresh(),attempt=state.beginSave(designer);
  attempt.write={createsIdentity:false,body:attempt.artifact};
  state.committed(attempt,null);
  assert.equal(state.canCheckSave,true);
  const acknowledgement=JSON.parse(JSON.stringify(state.captureRecovery()));
  assert.equal(acknowledgement.pending.purpose,'acknowledgement');
  const restored=new DesignerCoordinator(acceptPayload);restored.loaded({artifact:attempt.artifact,etag:'"2"',writable:true});
  restored.restoreRecovery(acknowledgement);
  assert.equal(restored.canCheckSave,true);assert.equal(restored.report(designer).canSave,false);
  const opening=new DesignerCoordinator(acceptPayload);opening.loaded({artifact:opened,etag:null,writable:true});opening.reloadRequired=true;
  const reopened=new DesignerCoordinator(acceptPayload);reopened.loaded({artifact:opened,etag:null,writable:true});
  reopened.restoreRecovery(JSON.parse(JSON.stringify(opening.captureRecovery())));
  assert.equal(reopened.reloadRequired,true);assert.equal(reopened.canRecheckAccess,false);assert.equal(reopened.report(designer).canSave,false);
});

// readDraft refuses a draft that is not one this host wrote for this scope, before anything is restored from it.
test('readDraft refuses a draft of another format, or one whose content belongs to another route',()=>{
  const scope=draftScope('api','u',{collection:'templates',id:'item'},'home');
  const createScope=draftScope('api','u',{collection:'templates',id:''},'home');
  const state=fresh(),attempt=state.beginSave(designer);
  state.failed(new BackendError(403),attempt);state.finish(attempt);
  const value={format:'cedar-host-draft',version:1,scope,draft:{format:'cedar-designer-draft',version:1,state:'{}'},coordinator:JSON.parse(JSON.stringify(state.captureRecovery()))};
  assert.deepEqual(readDraft(JSON.stringify(value),scope),value);
  const fresher={...value,scope:createScope,coordinator:JSON.parse(JSON.stringify(new DesignerCoordinator(acceptPayload).captureRecovery()))};
  assert.deepEqual(readDraft(JSON.stringify(fresher),createScope),fresher);
  const pending=value.coordinator.pending;
  for(const [label,altered,within] of [
    ['another host format',{...value,format:'cedar-designer-draft'}],['another host version',{...value,version:2}],
    ['another designer format',{...value,draft:{...value.draft,format:'cedar-host-draft'}}],['another designer version',{...value,draft:{...value.draft,version:2}}],
    ['designer state that is not text',{...value,draft:{...value.draft,state:{}}}],
    ['a stored artifact without an identity',{...value,coordinator:{...value.coordinator,stored:{'schema:name':'Opened'}}}],
    ['a pending update opened on another artifact',{...value,coordinator:{...value.coordinator,pending:{...pending,opened:{...pending.opened,'@id':'other'}}}}],
    ['a pending update submitted for another artifact',{...value,coordinator:{...value.coordinator,pending:{...pending,submitted:{...pending.submitted,'@id':'other'}}}}],
    ['a create holding a stored artifact',{...fresher,coordinator:{...fresher.coordinator,stored:opened}},createScope],
  ])assert.throws(()=>readDraft(JSON.stringify(altered),within??scope),Error,label);
});
test('readDraft refuses a new version journaled anywhere but an opened template',()=>{
  const id='6a3d1f0e-2b4c-4d5e-8f60-718293a4b5c6',identity=`https://repo.test/template-elements/${id}`,source=`https://repo.test/template-elements/${UUID}`;
  const scope=draftScope('api','u',{collection:'template-elements',id:UUID},'home');
  const value=operation=>({format:'cedar-host-draft',version:1,scope,draft:{format:'cedar-designer-draft',version:1,state:'{}'},
    coordinator:{stored:{'@id':source},identity,creation:{operation,id:identity,source}}});
  // An element is created under an identity of its own collection, and is never versioned.
  assert.throws(()=>readDraft(JSON.stringify(value('version')),scope));
  assert.throws(()=>readDraft(JSON.stringify(value('publish')),scope));
  // A template's journal names only a create or a new version.
  const template=`https://repo.test/templates/${UUID}`,minted=`https://repo.test/templates/${id}`,templates=draftScope('api','u',{collection:'templates',id:UUID},'home');
  assert.throws(()=>readDraft(JSON.stringify({...value('publish'),scope:templates,coordinator:{stored:{'@id':template},identity:minted,creation:{operation:'publish',id:minted,source:template}}}),templates));
});
test('a draft store keeps its draft under the scope it was made for, in the storage it was given',()=>{
  const scope=draftScope('api','u',{collection:'templates',id:'item'},'home'),storage=memory(),store=new DesignerDraftStore(scope,storage);
  assert.equal(store.key,`cedar.designer.draft:${scope}`);assert.equal(store.backend,storage);
  const value={format:'cedar-host-draft',version:1,scope,draft:{format:'cedar-designer-draft',version:1,state:'{}'},coordinator:fresh().captureRecovery()};
  store.write(value);assert.deepEqual(JSON.parse(storage.getItem(`cedar.designer.draft:${scope}`)),JSON.parse(JSON.stringify(value)));
});
