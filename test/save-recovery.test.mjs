import {acceptPayload} from './helpers/validation.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DesignerCoordinator} from '../app/scripts/host-state.mjs';
import {updateOutcome, sameRevision, sameWritten, authoredKey, creationOutcome} from '../app/scripts/save-recovery.mjs';
const opened = {'@id':'urn:item','schema:name':'Opened','pav:lastUpdatedOn':'old',
  properties:{Term:{'@id':'urn:field',_valueConstraints:{classes:[{uri:'urn:term'}]}}}};
const submitted = {...opened, 'schema:name':'Submitted'};
const pending = {opened, submitted, etag:'"10--gzip"'};
const latest = () => ({data:{...structuredClone(submitted),'pav:lastUpdatedOn':'new','oslc:modifiedBy':'urn:user'},etag:'"11"'});
for (const change of ['name','annotation','child identity','term','unknown']) test(`a different ${change} cannot be mistaken for the submitted save`,()=>{
  const reply=latest();
  if(change==='name')reply.data['schema:name']='Other';
  if(change==='annotation')reply.data._annotations={'urn:note':{'@value':'Other'}};
  if(change==='child identity')reply.data.properties.Term['@id']='urn:other';
  if(change==='term')reply.data.properties.Term._valueConstraints.classes[0].uri='urn:other';
  if(change==='unknown')reply.data.extra='Other';
  assert.equal(updateOutcome(pending,reply),'changed');
});
// The server stamps a changed child with fresh modification provenance, gives a new child a creation
// record, and replaces a temporary child identifier with one of its own. A save that did only that is
// the submitted save; a child holding other content is not.
test('provenance and identifiers the server assigns to children still read as the submitted save',()=>{
  const sent={...structuredClone(submitted),properties:{...structuredClone(submitted.properties),
    Added:{'@id':'tmp-1760650000000-added','schema:name':'Added'}}};
  const reply={data:{...structuredClone(sent),'pav:lastUpdatedOn':'new','oslc:modifiedBy':'urn:user'},etag:'"11"'};
  reply.data.properties.Term={...reply.data.properties.Term,'pav:lastUpdatedOn':'new','oslc:modifiedBy':'urn:user'};
  reply.data.properties.Added={...reply.data.properties.Added,'@id':'https://repo.test/template-fields/9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a',
    'pav:createdOn':'new','pav:createdBy':'urn:user','pav:lastUpdatedOn':'new','oslc:modifiedBy':'urn:user'};
  assert.equal(updateOutcome({...pending,submitted:sent},reply),'saved');
  reply.data.properties.Added['schema:name']='Someone else';
  assert.equal(updateOutcome({...pending,submitted:sent},reply),'changed');
});
test('only root update provenance and object order may differ in a matching save',()=>{
  assert.equal(updateOutcome(pending,latest()),'saved');
  assert.equal(updateOutcome(pending,{data:structuredClone(opened),etag:'"10-resource-record--gzip"'}),'unchanged');
  assert.equal(updateOutcome(pending,{data:submitted,etag:'"10"'}),'unresolved');
  for(const reply of [{data:submitted,etag:null},{data:{...submitted,'@id':'urn:other'},etag:'"11"'},{data:null,etag:'"11"'}])
    assert.equal(updateOutcome(pending,reply),'unresolved');
  assert.equal(sameRevision('"10"','W/"10"'),false);
  assert.equal(sameRevision('"opaque"','"opaque--gzip"'),false);
});
function setup(createsIdentity=false){
  const state=new DesignerCoordinator(acceptPayload);
  const designer={currentArtifact:structuredClone(opened),isDirty:true,validationReport:{canSave:true,issues:[]},validate(){return this.validationReport;}};
  state.loaded({artifact:opened,etag:pending.etag,writable:true});
  designer.currentArtifact=structuredClone(submitted);
  const attempt=state.beginSave(designer);
  attempt.write={createsIdentity,body:structuredClone(submitted)};
  state.failed(new Error('Lost response'),attempt);state.finish(attempt);
  return{state,designer,attempt};
}
for(const outcome of ['saved','unchanged','changed','readonly','missing revision'])test(`recovery ${outcome} retains newer local input and releases only a reconciled write`,()=>{
  const{state,designer}=setup();
  const check=state.beginCheck();assert.ok(check);assert.equal(state.beginCheck(),null);
  designer.currentArtifact['schema:name']='Newer';
  const reply=outcome==='unchanged'?{data:opened,etag:'"10"'}:latest();
  if(outcome==='changed')reply.data['schema:name']='Other';
  if(outcome==='missing revision')reply.etag=null;
  assert.equal(state.checked(check,reply,outcome!=='readonly'),outcome==='missing revision'?'unresolved':outcome);
  state.finishCheck(check);
  assert.equal(designer.currentArtifact['schema:name'],'Newer');
  assert.equal(state.dirty(designer),true);
  assert.equal(state.report(designer).canSave,['saved','unchanged'].includes(outcome));
  assert.equal(state.etag,outcome==='saved'?'"11"':pending.etag);
  assert.equal(state.canCheckSave,!['saved','unchanged'].includes(outcome));
});
for(const transition of ['reload','failed load','dispose'])test(`late status check after ${transition} cannot change the document or revision`,()=>{
  const{state}=setup();const check=state.beginCheck();
  if(transition==='reload')state.loaded({artifact:{'@id':'urn:replacement'},etag:'"replacement"',writable:false});
  else if(transition==='failed load')state.failLoad();else state.dispose();
  assert.equal(state.checked(check,latest(),true),'obsolete');
  assert.notEqual(state.etag,'"11"');assert.equal(state.canCheckSave,false);
});
test('failed reads can be repeated, while creates never offer an update status check',()=>{
  const{state,designer}=setup();let check=state.beginCheck();state.finishCheck(check);
  assert.equal(state.report(designer).canSave,false);
  check=state.beginCheck();assert.equal(state.checked(check,latest(),true),'saved');state.finishCheck(check);
  assert.equal(state.dirty(designer),false);
  assert.equal(setup(true).state.beginCheck(),null);
});
// A revision is compared by its label. A missing label never matches, not even another missing one,
// and a label is a revision only when it is a whole quoted number with the server's own suffixes.
test('a missing or malformed revision label never reads as the same revision',()=>{
  for(const [expected,actual] of [[null,null],[undefined,undefined],['',''],[null,'"10"'],['"10"',null],['"10"','"10"x'],['x"10"','"10"']])
    assert.equal(sameRevision(expected,actual),false,`${expected} ${actual}`);
  assert.equal(sameRevision('"10"','"10--gzip"'),true);
});
test('the authored content of a document ignores only its root update provenance',()=>{
  assert.equal(authoredKey({...opened,'oslc:modifiedBy':'urn:other','pav:lastUpdatedOn':'new'}),authoredKey(opened));
  for(const value of [null,'text',[opened]])assert.equal(authoredKey(value),null);
  // An unchanged revision whose update provenance alone was restamped is still the revision that was opened.
  assert.equal(updateOutcome(pending,{data:{...structuredClone(opened),'oslc:modifiedBy':'urn:other'},etag:'"10"'}),'unchanged');
});
test('what a write stored is compared at every depth, including inside lists',()=>{
  for(const [stored,submitted] of [[null,null],['text','text'],[{},null],[null,{}]])assert.equal(sameWritten(stored,submitted),false);
  const sent={...structuredClone(submitted),notes:[{'@id':'urn:note','schema:name':'Note','pav:lastUpdatedOn':'then'}]};
  const written={...structuredClone(sent),notes:[{'@id':'urn:note','schema:name':'Note','pav:lastUpdatedOn':'now','pav:createdOn':'new','pav:createdBy':'urn:user'}]};
  assert.equal(sameWritten(written,sent),true);
  written.notes[0]['schema:name']='Other';
  assert.equal(sameWritten(written,sent),false);
  // A child whose stored identifier is not absolute was not given one by the server, so a different one is a different child.
  const temporary={...structuredClone(submitted),properties:{Term:{...submitted.properties.Term,'@id':'tmp-2'}}};
  assert.equal(sameWritten({...structuredClone(submitted),properties:{Term:{...submitted.properties.Term,'@id':'tmp-1'}}},temporary),false);
});
test('a lost create is settled by what its identity holds, an annotation other than a DOI included',()=>{
  const id='https://repo.test/templates/6a3d1f0e-2b4c-4d5e-8f60-718293a4b5c6';
  const sent={'@id':id,'schema:name':'Created',_annotations:{'urn:note':{'@value':'Kept'}}};
  const creation={operation:'create',id,submitted:sent};
  assert.equal(creationOutcome(creation,{data:{...sent,'pav:createdOn':'now'},etag:'"1"'}),'committed');
  // A stored artifact without an identity, or one under another identity, settles nothing.
  assert.equal(creationOutcome(creation,{data:{...sent,'@id':undefined},etag:'"1"'}),'unresolved');
  // A new version whose identity is absent, and whose source was not read, settles nothing either.
  assert.equal(creationOutcome({operation:'version',id,submitted:sent,source:'https://repo.test/templates/source',opened:sent},null,undefined),'unresolved');
});
test('a recheck of refused access never takes another revision for the save, even one holding the submitted content',()=>{
  const state=new DesignerCoordinator(acceptPayload);
  const designer={currentArtifact:structuredClone(submitted),validationReport:{canSave:true,issues:[]},validate(){return this.validationReport;}};
  state.loaded({artifact:opened,etag:pending.etag,writable:true});
  const attempt=state.beginSave(designer);state.failed({status:403},attempt);state.finish(attempt);
  assert.equal(state.canRecheckAccess,true);
  const check=state.beginCheck();
  assert.equal(state.checked(check,latest(),true),'changed');state.finishCheck(check);
  assert.equal(state.etag,pending.etag);assert.equal(state.report(designer).canSave,false);
});
test('a status check begun before a journal was restored settles nothing',()=>{
  const{state}=setup(),check=state.beginCheck(),journal=JSON.parse(JSON.stringify(state.captureRecovery()));
  state.restoreRecovery(journal);
  assert.equal(state.checked(check,latest(),true),'obsolete');
  assert.equal(state.etag,pending.etag);assert.equal(state.canCheckSave,true);
});
