import {acceptPayload, saveArtifact} from './helpers/validation.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DesignerCoordinator, BackendError, childSource, createBackend, canCreate, canEdit, waitForDesigner, mintIdentity, useDeploymentApi } from '../app/scripts/host-core.mjs';
import { ownerOnlyRefusal, supersededShapes } from '../app/scripts/host-state.mjs';

function documentAt(depth) {
  let artifact = {'schema:name': 'Child', properties: {Link: {'schema:name': 'Link', _valueConstraints: {defaultValue: 'bad iri'}}}};
  for (let i = 0; i < depth; i++) artifact = {'schema:name': `Level ${i}`, properties: {Child: {type:'array',items:artifact}}};
  return artifact;
}
function setup(depth = 1, writable = true) {
  const state = new DesignerCoordinator(acceptPayload);
  const designer = { currentArtifact: documentAt(depth), validationReport: {canSave:true,issues:[]}, validate() {return this.validationReport;} };
  state.loaded({artifact:designer.currentArtifact,etag:'"one"',writable});
  return {state,designer};
}
test('forwarded host warnings remain advisory and host errors are not counted twice', () => {
  const {state, designer} = setup();
  const attempt = state.beginSave(designer);
  state.failed(new BackendError(400, {objects: {validationReport: {errors: [{location: '/schema:name', message: 'Rejected'}]}}}), attempt);
  state.finish(attempt);
  designer.validationReport = {valid: false, canSave: false, issues: [{source: 'host', severity: 'error', message: 'Rejected'}]};
  assert.equal(state.report(designer).issues.length, 1);
  designer.currentArtifact['schema:name'] = 'Corrected';
  designer.validationReport = {valid: true, canSave: true, issues: [{source: 'host', severity: 'warning', message: 'Advisory'}]};
  assert.ok(state.beginSave(designer));
});
for (const setting of ['name','default','occurrences']) for (const depth of [0,1,3,8]) for (const shown of [false,true]) {
  test(`${setting} depth ${depth}: invalid settings block save before and after disclosure=${shown}`, () => {
    const {state,designer} = setup(depth);
    designer.validationReport = {canSave:false,issues:[{setting,shown,severity:'error',path:Array(depth).fill(1)}]};
    assert.equal(state.beginSave(designer),null); assert.equal(state.saving,false);
    designer.validationReport = {canSave:true,issues:[]};
    const attempt = state.beginSave(designer); assert.ok(attempt); assert.equal(state.beginSave(designer),null);
    state.failed(new BackendError(500),attempt); state.finish(attempt);
    assert.equal(state.report(designer).canSave,true);
  });
}
// A 403 refusing a new version to anyone but the template's owner is a refusal of the save alone, as a
// 400 is. Every other 403 refuses access, so the page must be reloaded before another save.
for (const depth of [1,3,8]) for (const [status, errorKey] of [[400],[403],[403,'versioningOnlyByOwner'],[404],[412],[428],[500]]) for (const edit of ['before','after','none']) {
  test(`server report depth ${depth}, status ${status}${errorKey ? ` ${errorKey}` : ''}, edit ${edit} belongs to its submitted snapshot`, () => {
    const {state,designer} = setup(depth), original = structuredClone(designer.currentArtifact);
    const attempt = state.beginSave(designer);
    if (edit === 'before') designer.currentArtifact['schema:name'] = 'Newer';
    state.failed(new BackendError(status,{errorKey,objects:{validationReport:{errors:[{location:'/properties/'+'Child/items/properties/'.repeat(depth)+'Link',message:'Invalid default'}]}}}),attempt);
    state.finish(attempt);
    if (edit === 'after') designer.currentArtifact['schema:name'] = 'Corrected';
    const report = state.report(designer);
    assert.equal(report.server.length,edit==='none'?1:0);
    assert.equal(state.reloadRequired,[403,404,412,428].includes(status)&&errorKey!=='versioningOnlyByOwner');
    assert.equal(state.canRecheckAccess,status===403&&errorKey!=='versioningOnlyByOwner');
    assert.equal(report.canSave,edit!=='none'&&!state.reloadRequired);
    assert.deepEqual(state.stored,original);
    state.loaded({artifact:designer.currentArtifact,etag:'"two"',writable:true});
    assert.equal(state.report(designer).canSave,true); assert.equal(state.etag,'"two"');
  });
}
for (const transition of ['replacement','dispose','failed-load']) for (const outcome of ['success','failure']) {
  test(`old ${outcome} cannot own state after ${transition}`, () => {
    const {state,designer} = setup(); const attempt = state.beginSave(designer);
    if (transition==='replacement') state.loaded({artifact:{'schema:name':'New'},etag:'"new"',writable:false});
    else if (transition==='dispose') state.dispose(); else state.failLoad();
    if (outcome === 'failure') state.failed(new BackendError(412,{validationReport:{errors:[{message:'Obsolete'}]}}),attempt);
    else state.committed(attempt,'"obsolete"');
    state.finish(attempt);
    assert.equal(attempt.current(),false); assert.equal(state.reloadRequired,false); assert.equal(state.report(designer).server.length,0);
    assert.equal(state.beginSave(designer),null);
    assert.notEqual(state.etag,'"obsolete"');
  });
}
for (const report of [null, {}, {canSave:true}, {canSave:true,issues:null}, {canSave:true,issues:[null]}, {canSave:true,issues:[{shown:false}]}, {pendingValidation:true,canSave:true,issues:[]}, {canSave:true,issues:[{severity:'error'}]}]) {
  test(`incomplete or contradictory CED report cannot allow save: ${JSON.stringify(report)}`, () => {
    const {state,designer}=setup(); designer.validationReport=report;
    assert.equal(state.beginSave(designer),null);
    designer.validationReport={canSave:true,issues:[]}; assert.ok(state.beginSave(designer));
  });
}
test('settled semantic uncertainty follows CED canSave without becoming a successful verification', () => {
  const {state,designer}=setup();
  designer.validationReport={valid:false,canSave:true,issues:[{severity:'warning',code:'semanticUnavailable'}],semanticChecks:[{status:'unavailable'}]};
  assert.equal(state.report(designer).canSave,true);
  assert.ok(state.beginSave(designer));
  assert.equal(designer.validationReport.valid,false);
  assert.equal(designer.validationReport.semanticChecks[0].status,'unavailable');
});
for (const capabilities of [undefined,null,[],{},'createInFolder updateResource',['readResource'],['createInFolder'],['updateResource']]) {
  test(`permissions stay explicit: ${JSON.stringify(capabilities)}`, () => {
    const report={currentUserPermissions:{capabilities}};
    assert.equal(canCreate(report),Array.isArray(capabilities)&&capabilities.includes('createInFolder'));
    assert.equal(canEdit(report,{}),Array.isArray(capabilities)&&capabilities.includes('updateResource'));
    assert.equal(canEdit(report,{'bibo:status':'bibo:published'}),false);
  });
}
for (const impact of [null,{},[],{canBeUpdated:'false'},{canBeUpdated:1},{canBeUpdated:false,numberOfInstances:-1},{canBeUpdated:false,oldVersion:{}}]) {
  test(`malformed impact cannot authorize versioning: ${JSON.stringify(impact)}`,async()=>{
    const calls=[]; let confirmations=0;
    await assert.rejects(saveArtifact({request:async(url,options)=>{calls.push({url,options});return{data:impact};},base:'https://resource.test',route:{kind:'template',collection:'templates',id:'template'},artifact:{'schema:name':'Named'},etag:'"one"',confirmVersion:async()=>{confirmations++;return true;}}),/valid update assessment/);
    assert.equal(calls.length,1); assert.equal(confirmations,0);
  });
}
for (const when of ['impact','confirmation']) for (const change of ['document','validation','closed']) {
  test(`change to ${change} during ${when} prevents the eventual write`,async()=>{
    const {state,designer}=setup(); const attempt=state.beginSave(designer); const calls=[];
    const mutate=()=>{if(change==='document')designer.currentArtifact['schema:name']='New';else if(change==='validation')designer.validationReport={canSave:false,issues:[{shown:true}]};else state.dispose();};
    await assert.rejects(saveArtifact({request:async(url,options)=>{calls.push({url,options});if(when==='impact')mutate();return{data:{canBeUpdated:false}};},base:'https://resource.test',route:{kind:'template',collection:'templates',id:'template'},artifact:attempt.artifact,etag:'"one"',confirmVersion:async()=>{mutate();return true;},stillCurrent:()=>state.matches(attempt,designer)}),/document changed/);
    assert.equal(calls.length,1);
  });
}
for (const bad of [null,{}, {resources:null,totalCount:0},{resources:[null],totalCount:1},{resources:[{'@id':'a',resourceType:'template'}],totalCount:1},{resources:[{'@id':'a',resourceType:'field'},{'@id':'a',resourceType:'field'}],totalCount:2},{resources:[],totalCount:-1}]) {
  test(`invalid reusable-child search is recoverable: ${JSON.stringify(bad)}`,async()=>{
    let data=bad;const source=childSource(async()=>({data}),'https://resource.test');
    await assert.rejects(source.search('term',{}),/incomplete child list/);
    data={resources:[{'@id':'valid',resourceType:'field'}],totalCount:1}; assert.equal((await source.search('term',{})).results[0].id,'valid');
    data={resources:[],totalCount:0}; assert.deepEqual((await source.search('term',{cursor:'50'})).results,[]);
  });
}
test('a successful response cannot cause the transport to repeat a write',async()=>{
  let calls=0;const request=createBackend({refreshToken:(_n,ok)=>ok(),getToken:()=>''},'session',async()=>{calls++;return new Response(JSON.stringify({'@id':'saved',suggestedAction:'refreshToken'}));});
  await request('https://resource.test',{method:'POST',body:{}});assert.equal(calls,1);
});

for (const etag of ['"next"',null]) for (const newIdentity of [false,true]) for (const change of ['value','draft','unreadable']) {
  test(`acknowledged write retains ${change}, validator=${etag}, new identity=${newIdentity}`,()=>{
    const {state,designer}=setup(4);const attempt=state.beginSave(designer);
    if(change==='value')designer.currentArtifact.properties.Child.items['schema:name']='Newer';
    if(change==='draft')designer.validationReport={canSave:false,issues:[{source:'draft',setting:'default'}]};
    if(change==='unreadable')Object.defineProperty(designer,'currentArtifact',{configurable:true,get(){throw new Error('Unserializable draft');}});
    assert.equal(state.matches(attempt,designer),false);
    state.committed(attempt,etag,newIdentity);state.finish(attempt);
    assert.equal(state.dirty(designer),true);assert.equal(state.etag,etag);
    assert.equal(state.reloadRequired,newIdentity||!etag);
    assert.deepEqual(state.stored,attempt.artifact);
    Object.defineProperty(designer,'currentArtifact',{configurable:true,writable:true,value:structuredClone(attempt.artifact)});
    designer.validationReport={canSave:true,issues:[]};
    assert.equal(state.dirty(designer),false);
    assert.equal(state.report(designer).canSave,!newIdentity&&Boolean(etag));
  });
}

test('a replacement clears an uncertain creation and its dirty baseline',()=>{
  const {state,designer}=setup();const attempt=state.beginSave(designer);
  state.committed(attempt,null,true);state.uncertainCreation=true;
  state.loaded({artifact:designer.currentArtifact,etag:'"reloaded"',writable:true});
  assert.equal(state.uncertainCreation,false);assert.equal(state.reloadRequired,false);
  designer.isDirty=false;assert.equal(state.dirty(designer),false);
  assert.ok(state.beginSave(designer));
});

for(const kind of ['template','element','field'])test(`${kind} write uses the loaded identity and does not alter the draft`,async()=>{
  const calls=[];const artifact={'@id':'old','schema:name':'Named'};
  await saveArtifact({request:async(url,options)=>{calls.push({url,options});return{data:{canBeUpdated:true}};},base:'https://resource.test',route:{kind,collection:'artifacts',id:'current'},artifact,etag:'"one"'});
  assert.equal(calls.at(-1).options.body['@id'],'current');
  assert.equal(calls.at(-1).options.etag,'"one"');assert.equal(artifact['@id'],'old');
});

for(const outcome of ['registered','failed','never'])test(`component readiness settles when registration is ${outcome}`,async()=>{
  let register,reject;
  const pending=new Promise((ok,fail)=>{register=ok;reject=fail;});
  const ready=waitForDesigner({whenDefined:name=>{assert.equal(name,'cedar-embeddable-designer');return pending;}},20);
  if(outcome==='registered'){register();await ready;}
  else if(outcome==='failed'){reject(new Error('Registration failed'));await assert.rejects(ready,/Registration failed/);}
  else {await assert.rejects(ready,/out of date/);register();}
});

// A create or new version whose answer was lost is settled by reading the identity it was sent under.
// The source and draft identities sit on the base https://repo.test/, minted as the host mints them.
const SOURCE = 'https://repo.test/templates/0f1e2d3c-4b5a-4968-8776-655443322110';
const OPENED = {'@id': SOURCE, 'schema:name': 'Opened', 'pav:version': '0.0.1', 'bibo:status': 'bibo:draft', 'pav:createdOn': 'then', properties: {}};
function lost(operation, status = 0, submitted = body => body) {
  useDeploymentApi('https://resource.test');
  const state = new DesignerCoordinator(acceptPayload);
  const designer = {currentArtifact: {...structuredClone(OPENED), 'schema:name': 'Submitted'}, validationReport: {canSave: true, issues: []}, validate() {return this.validationReport;}};
  if (operation === 'create') { delete designer.currentArtifact['@id']; state.loaded({writable: true}); }
  else state.loaded({artifact: OPENED, etag: '"opened"', writable: true});
  const attempt = state.beginSave(designer);
  const id = state.identity(() => mintIdentity('templates'));
  const body = submitted({...structuredClone(attempt.artifact), '@id': operation === 'create' ? id : SOURCE});
  attempt.write = {createsIdentity: true, operation, identity: id, body};
  state.failed(new BackendError(status), attempt); state.finish(attempt);
  assert.equal(state.uncertainCreation, true); assert.equal(state.canCheckSave, true);
  return {state, designer, attempt, id, body};
}
const settle = (state, reads) => { const check = state.beginCheck(); const result = state.settleCreation(check, reads); state.finishCheck(check); return result; };
// A definition as the server stores it, with provenance stamped and a draft's own lifecycle fields.
const stored = (body, fields) => ({...structuredClone(body), 'pav:lastUpdatedOn': 'now', 'oslc:modifiedBy': 'author', ...fields});

for (const later of [false, true]) for (const etag of ['"1"', null])
  test(`a lost create that committed is adopted, later edits=${later}, validator=${etag}`, () => {
    const {state, designer, id, body} = lost('create');
    if (later) designer.currentArtifact = {...designer.currentArtifact, 'schema:name': 'Later'};
    const created = {data: stored(body, {'pav:createdOn': 'now', 'pav:createdBy': 'author'}), etag};
    assert.equal(settle(state, {created, writable: true}), 'committed');
    assert.equal(state.uncertainCreation, false); assert.equal(state.canCheckSave, false);
    assert.deepEqual(state.stored, created.data); assert.equal(state.etag, etag);
    assert.equal(state.reloadRequired, !etag);
    // Later edits stay unsaved changes against what was stored, and the next save updates it.
    assert.equal(state.dirty(designer), later);
    const next = state.beginSave(designer);
    assert.equal(next === null, !etag);
    if (next) {
      assert.equal(next.artifact['@id'], id); assert.equal(next.artifact['pav:createdOn'], 'now');
      assert.equal(next.artifact['schema:name'], later ? 'Later' : 'Submitted');
    }
    // A later create mints a new identity, since this one is settled.
    assert.notEqual(state.identity(() => 'https://repo.test/templates/another'), id);
  });

test('a lost create that is absent permits Save again under the same identity', () => {
  const {state, designer, id} = lost('create');
  assert.equal(settle(state, {created: null, writable: true}), 'absent');
  assert.equal(state.uncertainCreation, false); assert.equal(state.reloadRequired, false); assert.equal(state.canCheckSave, false);
  assert.equal(state.stored, undefined);
  assert.ok(state.beginSave(designer));
  assert.equal(state.identity(() => assert.fail('a second identity was minted')), id);
  assert.equal(JSON.parse(JSON.stringify(state.captureRecovery())).identity, id);
});

for (const [label, reads, result] of [
  ['another identity', ({body}) => ({created: {data: stored(body, {'@id': SOURCE}), etag: '"1"'}, writable: true}), 'unresolved'],
  ['no document', () => ({created: {data: null, etag: '"1"'}, writable: true}), 'unresolved'],
  ['no permission to update it', ({body}) => ({created: {data: stored(body, {}), etag: '"1"'}, writable: false}), 'readonly'],
  ['no permission to create here', () => ({created: null, writable: false}), 'readonly'],
]) test(`a lost create read as ${label} stays blocked and can be checked again`, () => {
  const fixture = lost('create'), {state, designer, id} = fixture;
  assert.equal(settle(state, reads(fixture)), result);
  assert.equal(state.uncertainCreation, true); assert.equal(state.reloadRequired, true); assert.equal(state.canCheckSave, true);
  assert.equal(state.beginSave(designer), null);
  assert.equal(state.creation.id, id);
});

// A create refused as occupied stored nothing itself, so what its identity holds is an earlier attempt's,
// whose content may differ from this one's. Its identity is adopted, but its content is not taken for the
// baseline of the designer's: the artifact must be reloaded before another save.
for (const status of [412, 428]) test(`a create refused as occupied (${status}) adopts its identity and needs a reload before another save`, () => {
  const {state, designer, body} = lost('create', status);
  // The refusal survives a reload in the journal.
  const journal = JSON.parse(JSON.stringify(state.captureRecovery()));
  assert.equal(journal.creation.occupied, true);
  const restored = new DesignerCoordinator(acceptPayload); restored.loaded({writable: true}); restored.restoreRecovery(journal);
  for (const coordinator of [state, restored]) {
    const created = {data: stored(body, {'schema:name': 'Stored by an earlier attempt'}), etag: '"1"'};
    assert.equal(settle(coordinator, {created, writable: true}), 'adopted');
    assert.equal(coordinator.uncertainCreation, false); assert.equal(coordinator.canCheckSave, false);
    assert.deepEqual(coordinator.stored, created.data); assert.equal(coordinator.etag, '"1"');
    assert.equal(coordinator.reloadRequired, true);
    assert.equal(coordinator.beginSave(designer), null);
    // The designer's content stays unsaved, and its journal restores without an access recheck that could re-enable Save.
    assert.equal(coordinator.dirty(designer), true);
    const again = new DesignerCoordinator(acceptPayload); again.loaded({artifact: created.data, etag: '"1"', writable: true});
    again.restoreRecovery(JSON.parse(JSON.stringify(coordinator.captureRecovery())));
    assert.equal(again.reloadRequired, true); assert.equal(again.canRecheckAccess, false); assert.equal(again.canCheckSave, false);
    assert.equal(again.beginSave(designer), null);
  }
});

test('only a create refused as occupied is journaled as occupied', () => {
  assert.equal(lost('create').state.captureRecovery().creation.occupied, undefined);
  const occupied = JSON.parse(JSON.stringify(lost('create', 428).state.captureRecovery()));
  const version = JSON.parse(JSON.stringify(lost('version').state.captureRecovery()));
  assert.equal(version.creation.occupied, undefined);
  // Each journal restores as written, so a refusal below is the altered field's.
  for (const journal of [occupied, version]) new DesignerCoordinator(acceptPayload).restoreRecovery(journal);
  for (const value of [false, 'yes', null]) assert.throws(() => new DesignerCoordinator(acceptPayload).restoreRecovery({...occupied, creation: {...occupied.creation, occupied: value}}));
  assert.throws(() => new DesignerCoordinator(acceptPayload).restoreRecovery({...version, creation: {...version.creation, occupied: true}}));
});

const draftOf = (body, id, extra = {}) => stored(body, {'@id': id, 'pav:version': '0.0.2', 'bibo:status': 'bibo:draft',
  'pav:previousVersion': SOURCE, 'pav:createdOn': 'now', 'pav:createdBy': 'author', ...extra});
for (const later of [false, true]) test(`a lost new version that committed adopts its draft, later edits=${later}`, () => {
  // The server drops a DOI the definition carried. The draft has none of its own.
  const doi = {'https://datacite.com/doi': {'@value': 'doi:10.1/x'}};
  const {state, designer, id, body} = lost('version', 0, body => ({...body, _annotations: doi}));
  if (later) designer.currentArtifact = {...designer.currentArtifact, 'schema:name': 'Later'};
  const created = {data: draftOf(body, id), etag: '"draft"'};
  delete created.data._annotations;
  assert.equal(settle(state, {created, writable: true}), 'committed');
  assert.equal(state.stored['@id'], id); assert.equal(state.etag, '"draft"'); assert.equal(state.reloadRequired, false);
  assert.equal(state.dirty(designer), later);
  assert.equal(state.beginSave(designer)?.artifact['pav:previousVersion'], SOURCE);
});

for (const [label, change] of [
  ['another predecessor', {'pav:previousVersion': 'https://repo.test/templates/other'}],
  ['another definition', {'schema:name': 'Someone else'}],
]) test(`a lost new version whose draft holds ${label} stays unresolved`, () => {
  const {state, id, body} = lost('version');
  assert.equal(settle(state, {created: {data: draftOf(body, id, change), etag: '"draft"'}, writable: true}), 'unresolved');
  assert.equal(state.uncertainCreation, true); assert.equal(state.canCheckSave, true);
});

for (const revision of ['"opened"', '"restored"']) test(`a lost new version absent while its source is unchanged permits Save again (${revision})`, () => {
  const {state, designer, id} = lost('version');
  // A source restored after a failed step reads under a new revision with the same authored content.
  const source = {data: {...structuredClone(OPENED), 'pav:lastUpdatedOn': 'later'}, etag: revision};
  assert.equal(settle(state, {created: null, source, writable: true}), 'absent');
  assert.equal(state.reloadRequired, false); assert.equal(state.etag, revision);
  assert.ok(state.beginSave(designer));
  assert.equal(state.identity(() => assert.fail('a second identity was minted')), id);
});

for (const [label, source] of [
  ['published', {data: {...OPENED, 'bibo:status': 'bibo:published'}, etag: '"2"'}],
  ['changed', {data: {...OPENED, 'schema:name': 'Edited elsewhere'}, etag: '"2"'}],
  ['another template', {data: {...OPENED, '@id': 'https://repo.test/templates/other'}, etag: '"2"'}],
  ['without a validator', {data: OPENED, etag: null}],
]) test(`a lost new version absent while its source is ${label} stays unresolved`, () => {
  const {state, designer} = lost('version');
  assert.equal(settle(state, {created: null, source, writable: true}), 'unresolved');
  assert.equal(state.etag, '"opened"'); assert.equal(state.beginSave(designer), null); assert.equal(state.canCheckSave, true);
});

test('an outcome read after the page was replaced changes nothing', () => {
  const {state, body} = lost('create');
  const check = state.beginCheck();
  state.loaded({writable: true});
  assert.equal(state.settleCreation(check, {created: {data: stored(body, {}), etag: '"1"'}, writable: true}), 'obsolete');
  assert.equal(state.etag, undefined);
});

// The server assigns provenance to every child it writes, a creation record to a new one and a fresh
// modification stamp to a changed one, and gives an identifier to a child sent with a temporary one.
// None of that is a difference in what was submitted; any other difference in a child is.
const FIELD = 'https://repo.test/template-fields/1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const field = (name, extra = {}) => ({'@id': FIELD, '@type': 'https://schema.metadatacenter.org/core/TemplateField',
  'schema:name': name, 'pav:createdOn': 'then', 'pav:createdBy': 'creator', 'pav:lastUpdatedOn': 'then', 'oslc:modifiedBy': 'creator', ...extra});
const WITH_CHILD = {...OPENED, properties: {Keep: field('Keep')}};
function lostWithChildren(submitted) {
  useDeploymentApi('https://resource.test');
  const state = new DesignerCoordinator(acceptPayload);
  const designer = {currentArtifact: submitted(structuredClone(WITH_CHILD)), validationReport: {canSave: true, issues: []}, validate() {return this.validationReport;}};
  state.loaded({artifact: WITH_CHILD, etag: '"opened"', writable: true});
  const attempt = state.beginSave(designer);
  const id = state.identity(() => mintIdentity('templates'));
  const body = {...structuredClone(attempt.artifact), '@id': SOURCE};
  attempt.write = {createsIdentity: true, operation: 'version', identity: id, body};
  state.failed(new BackendError(0), attempt); state.finish(attempt);
  return {state, designer, id, body};
}
const changedAndAdded = body => ({...body, properties: {Keep: field('Keep', {'schema:description': 'Changed'}),
  Added: {...field('Added'), '@id': 'tmp-1760650000000-added', 'pav:createdOn': undefined}}});
const asWritten = (body, id) => {
  const data = draftOf(body, id);
  data.properties.Keep = {...data.properties.Keep, 'pav:lastUpdatedOn': 'now', 'oslc:modifiedBy': 'author'};
  data.properties.Added = {...data.properties.Added, '@id': 'https://repo.test/template-fields/9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a',
    'pav:createdOn': 'now', 'pav:createdBy': 'author', 'pav:lastUpdatedOn': 'now', 'oslc:modifiedBy': 'author'};
  return data;
};

test('a lost new version whose children the server stamped and identified is committed', () => {
  const {state, id, body} = lostWithChildren(changedAndAdded);
  assert.equal(settle(state, {created: {data: asWritten(body, id), etag: '"draft"'}, writable: true}), 'committed');
  assert.equal(state.stored.properties.Added['@id'].startsWith('https://repo.test/template-fields/'), true);
});

for (const [label, alter] of [
  ['a child holding other content', data => { data.properties.Keep['schema:description'] = 'Someone else'; }],
  ['a child under another identity', data => { data.properties.Keep['@id'] = 'https://repo.test/template-fields/other'; }],
  ['a missing child', data => { delete data.properties.Added; }],
]) test(`a lost new version whose draft holds ${label} stays unresolved`, () => {
  const {state, id, body} = lostWithChildren(changedAndAdded);
  const data = asWritten(body, id); alter(data);
  assert.equal(settle(state, {created: {data, etag: '"draft"'}, writable: true}), 'unresolved');
  assert.equal(state.uncertainCreation, true);
});

test('a lost new version absent after the server restored its source with fresh child stamps permits Save again', () => {
  const {state, designer} = lostWithChildren(changedAndAdded);
  const restored = structuredClone(WITH_CHILD);
  restored.properties.Keep = {...restored.properties.Keep, 'pav:lastUpdatedOn': 'restored', 'oslc:modifiedBy': 'author'};
  assert.equal(settle(state, {created: null, source: {data: restored, etag: '"restored"'}, writable: true}), 'absent');
  assert.equal(state.etag, '"restored"');
  assert.ok(state.beginSave(designer));
});

test('a lost new version absent while a child of its source changed stays unresolved', () => {
  const {state} = lostWithChildren(changedAndAdded);
  const changed = structuredClone(WITH_CHILD);
  changed.properties.Keep['schema:description'] = 'Edited elsewhere';
  assert.equal(settle(state, {created: null, source: {data: changed, etag: '"2"'}, writable: true}), 'unresolved');
  assert.equal(state.etag, '"opened"');
});

// Before anything has loaded, the page is loading. Nothing is writable, saving or unsettled.
test('a coordinator starts with nothing loaded, writable, pending or unsettled', () => {
  const state = new DesignerCoordinator(acceptPayload);
  assert.deepEqual([state.ready, state.writable, state.saving, state.checking, state.reloadRequired, state.uncertainCreation, state.loadFailed],
    [false, false, false, false, false, false, false]);
  assert.equal(state.canCheckSave, false); assert.equal(state.canRecheckAccess, false);
  assert.equal(state.report({validationReport: {canSave: true, issues: []}}).phase, 'loading');
  // Until a save is confirmed, whether the page holds changes is the designer's to say, and without a designer it holds none.
  assert.equal(state.dirty({isDirty: false, currentArtifact: {}}), false);
  assert.equal(state.dirty(null), false);
  // A failed opening leaves a failed page with nothing unsettled to check.
  state.failLoad();
  assert.deepEqual([state.ready, state.writable, state.saving, state.checking, state.loadFailed, state.uncertainCreation, state.canCheckSave],
    [false, false, false, false, true, false, false]);
  assert.equal(state.report({validationReport: {canSave: true, issues: []}}).phase, 'failed');
});
test('a coordinator given no payload validator lets nothing be saved', () => {
  const state = new DesignerCoordinator(), designer = {currentArtifact: {'schema:name': 'Study'}, validationReport: {canSave: true, issues: []}, validate() {return this.validationReport;}};
  state.loaded({artifact: designer.currentArtifact, etag: '"one"', writable: true});
  assert.equal(state.report(designer).canSave, false); assert.equal(state.beginSave(designer), null);
});
test('the report names the phase the page is in, and only a loaded, writable, active page can save', () => {
  const {state, designer} = setup(1, false);
  assert.equal(state.report(designer).canSave, false); assert.equal(state.report(designer).phase, 'ready');
  state.loaded({artifact: designer.currentArtifact, etag: '"one"', writable: true});
  const attempt = state.beginSave(designer);
  assert.equal(state.report(designer).phase, 'saving');
  state.finish(attempt);
  assert.equal(state.report(designer).canSave, true);
  state.dispose();
  assert.equal(state.report(designer).phase, 'closed'); assert.equal(state.report(designer).canSave, false);
  // A page that has closed takes no later opening.
  state.loaded({artifact: designer.currentArtifact, etag: '"two"', writable: true});
  assert.equal(state.etag, '"one"'); assert.equal(state.report(designer).phase, 'closed');
});
test('a save or check that is no longer current does not end the one that replaced it', () => {
  const {state, designer} = setup();
  const old = state.beginSave(designer);
  state.loaded({artifact: designer.currentArtifact, etag: '"two"', writable: true});
  const current = state.beginSave(designer);
  state.finish(old); assert.equal(state.saving, true);
  current.write = {createsIdentity: false, body: current.artifact};
  state.failed(new BackendError(0), current); state.finish(current); assert.equal(state.saving, false);
  const first = state.beginCheck();
  state.loaded({artifact: designer.currentArtifact, etag: '"three"', writable: true});
  const again = state.beginSave(designer);
  again.write = {createsIdentity: false, body: again.artifact};
  state.failed(new BackendError(0), again); state.finish(again);
  const second = state.beginCheck();
  assert.ok(second);
  state.finishCheck(first); assert.equal(state.checking, true);
  state.finishCheck(second); assert.equal(state.checking, false);
  // A failure reported without the save it belongs to changes nothing.
  assert.equal(state.failed(new BackendError(403)), undefined); assert.equal(state.canRecheckAccess, false);
});
// A write whose answer is a success status the page could not read may have been stored, as a lost answer may.
for (const [status, unconfirmed] of [[199, false], [200, true], [204, true], [299, true], [300, false]])
  test(`a write that failed with status ${status} is ${unconfirmed ? '' : 'not '}taken as possibly stored`, () => {
    const {state, designer} = setup(), attempt = state.beginSave(designer);
    attempt.write = {createsIdentity: false, body: attempt.artifact};
    assert.equal(state.failed({status}, attempt), unconfirmed);
    assert.equal(state.canCheckSave, unconfirmed);
  });
test('only a 409 naming the identity as present refuses a new version as occupied', () => {
  const state = new DesignerCoordinator(acceptPayload), designer = {currentArtifact: {...OPENED, 'schema:name': 'Submitted'}, validationReport: {canSave: true, issues: []}, validate() {return this.validationReport;}};
  state.loaded({artifact: OPENED, etag: '"opened"', writable: true});
  const attempt = state.beginSave(designer);
  attempt.write = {createsIdentity: true, operation: 'version', identity: 'https://repo.test/templates/draft', body: attempt.artifact};
  assert.equal(state.failed(new BackendError(412, {errorKey: 'nodeAlreadyPresent'}), attempt), false);
  assert.equal(state.uncertainCreation, false); assert.equal(state.canCheckSave, false);
});
test('server findings keep each row with a message, with its location or none, shown in the summary', () => {
  const {state, designer} = setup(), attempt = state.beginSave(designer);
  state.failed(new BackendError(400, {validationReport: {errors: [null, {location: '/schema:name'}, {message: 'No location'}],
    warnings: [{message: 'Advisory', location: '/x'}]}}), attempt);
  state.finish(attempt);
  assert.deepEqual(state.report(designer).server, [
    {message: 'No location', location: '', severity: 'error', source: 'server', shown: true},
    {message: 'Advisory', location: '/x', severity: 'warning', source: 'server', shown: true},
  ]);
});
test('a confirmed create or new version ends its identity, so the next one mints another', () => {
  const {state, designer, attempt, id} = lost('version');
  const fresh = new DesignerCoordinator(acceptPayload);
  fresh.loaded({artifact: OPENED, etag: '"opened"', writable: true});
  const next = fresh.beginSave(designer);
  assert.equal(fresh.identity(() => id), id);
  next.write = {createsIdentity: true, operation: 'version', identity: id, body: attempt.write.body};
  fresh.committed(next, '"draft"', true);
  assert.equal(fresh.identity(() => 'https://repo.test/templates/another'), 'https://repo.test/templates/another');
  assert.equal(state.uncertainCreation, true);
});
// A create refused as occupied may find its identity holding exactly what it sent, which an earlier
// attempt stored. The identity is adopted, but the designer's content is still not its baseline.
test('a create refused as occupied whose identity holds what it sent is adopted, not committed', () => {
  const {state, designer, body} = lost('create', 428);
  const created = {data: stored(body, {'pav:createdOn': 'now', 'pav:createdBy': 'author'}), etag: '"1"'};
  assert.equal(settle(state, {created, writable: true}), 'adopted');
  assert.equal(state.reloadRequired, true); assert.equal(state.beginSave(designer), null);
});
test('an outcome read on a check that is no longer current settles nothing', () => {
  const {state, body} = lost('create');
  const check = state.beginCheck();
  state.restoreRecovery(JSON.parse(JSON.stringify(state.captureRecovery())));
  assert.equal(state.settleCreation(check, {created: {data: stored(body, {}), etag: '"1"'}, writable: true}), 'obsolete');
  assert.equal(state.uncertainCreation, true); assert.equal(state.stored, undefined);
});
test('after a confirmed save, only the designer content and its draft findings make the page dirty', () => {
  const {state, designer} = setup(), attempt = state.beginSave(designer);
  state.committed(attempt, '"two"'); state.finish(attempt);
  designer.validationReport = {canSave: true, issues: [{source: 'designer', severity: 'warning', message: 'Advisory'}]};
  assert.equal(state.dirty(designer), false);
  designer.validationReport = {canSave: true, issues: [{source: 'draft', severity: 'warning', message: 'Restored'}]};
  assert.equal(state.dirty(designer), true);
});

// The payload Save would send is checked by the meta-schema validator whenever the designer reports
// nothing that blocks it. Its verdict must be well formed, and only the findings that block a template save are listed.
const verdictOf = verdict => {
  const state = new DesignerCoordinator(() => verdict);
  const designer = {currentArtifact: {'schema:name': 'Study'}, validationReport: {canSave: true, issues: [{source: 'designer', severity: 'warning', message: 'Advisory'}]}, validate() {return this.validationReport;}};
  state.loaded({artifact: designer.currentArtifact, etag: '"one"', writable: true});
  return state.report(designer);
};
for (const [label, verdict] of [
  ['no verdict', null], ['a verdict without a decision', {findings: []}], ['a decision that is not a boolean', {canSave: 'yes', findings: []}],
  ['no list of findings', {canSave: true}], ['a finding that is not an object', {canSave: false, findings: [null]}],
  ['a finding without a path', {canSave: false, findings: [{message: 'Bad', code: 'required'}]}],
  ['a finding without a message', {canSave: false, findings: [{path: '/x', code: 'required'}]}],
  ['a finding without a code', {canSave: false, findings: [{path: '/x', message: 'Bad'}]}],
  ['a refusal that names no finding', {canSave: false, findings: []}],
  ['an acceptance beside a blocking finding', {canSave: true, findings: [{path: '/x', message: 'Bad', code: 'required'}]}],
]) test(`a payload verdict with ${label} blocks saving`, () => {
  const report = verdictOf(verdict);
  assert.equal(report.canSave, false); assert.deepEqual(report.server, []);
});
test('a payload refusal lists its blocking findings beside the designer warnings, and a finding that does not block is not listed', () => {
  const refused = verdictOf({canSave: false, findings: [{path: '/properties/A', message: 'Too long', code: 'maxLength'},
    {path: '/properties/B', message: 'Not checked', code: 'semanticNotChecked'}]});
  assert.equal(refused.canSave, false);
  assert.deepEqual(refused.server, [{location: '/properties/A', message: 'Too long', severity: 'error', source: 'payload', shown: true}]);
  const accepted = verdictOf({canSave: true, findings: [{path: '/properties/B', message: 'Not checked', code: 'semanticNotChecked'}]});
  assert.equal(accepted.canSave, true); assert.deepEqual(accepted.server, []);
});
test('designer issues that are not objects are left out of the report', () => {
  const {state, designer} = setup();
  designer.validationReport = {canSave: true, issues: ['text', {severity: 'warning', message: 'Advisory'}]};
  assert.deepEqual(state.report(designer).issues, []); assert.equal(state.report(designer).canSave, false);
  designer.validationReport = {canSave: true, issues: [null, {severity: 'warning', message: 'Advisory'}]};
  assert.deepEqual(state.report(designer).issues, []);
});
test('only a 403 under its own key is the owner-only refusal', () => {
  assert.equal(ownerOnlyRefusal({status: 403, data: {errorKey: 'versioningOnlyByOwner'}}), true);
  assert.equal(ownerOnlyRefusal({status: 400, data: {errorKey: 'versioningOnlyByOwner'}}), false);
});
test('a designer report lists only well-formed superseded shapes', () => {
  const shape = {location: '/properties/Old', code: 'legacy'};
  assert.deepEqual(supersededShapes({superseded: [null, 'text', ['/x'], {location: '/a', code: 1}, shape]}), [shape]);
});
// An assessed release is retained for Save and recovery exactly once, with the projection the designer holds of it.
test('an assessed release is retained once, beside its projection, and nothing else is retained', () => {
  const release = id => ({'@id': `https://repo.test/template-elements/${id}`, 'schema:name': id, 'bibo:status': 'bibo:published'});
  const document = {'@id': 'urn:t', properties: {First: {type: 'array', items: {...release('first')}}, Second: {...release('second')},
    Draft: {...release('draft'), 'bibo:status': 'bibo:draft'}}};
  const {state} = setup();
  const retained = () => state.captureRecovery().replacements;
  state.rememberReplacement({...release('draft'), 'bibo:status': 'bibo:draft'}, document);
  state.rememberReplacement(release('absent'), document);
  assert.deepEqual(retained(), []);
  state.rememberReplacement(release('second'), document);
  state.rememberReplacement(release('first'), document);
  state.rememberReplacement(release('second'), document);
  assert.deepEqual(retained(), [{artifact: release('second'), projection: release('second')}, {artifact: release('first'), projection: release('first')}]);
  assert.throws(() => state.rememberReplacement({...release('first'), 'schema:name': 'Changed'}, document));
});

test('a create refused as occupied whose identity then reads as absent may be saved again', () => {
  const {state, designer, id} = lost('create', 428);
  assert.equal(settle(state, {created: null, writable: true}), 'absent');
  assert.equal(state.reloadRequired, false); assert.ok(state.beginSave(designer));
  assert.equal(state.identity(() => assert.fail('a second identity was minted')), id);
});
test('a new version refused as occupied is journaled as the version it was, and restores', () => {
  const state = new DesignerCoordinator(acceptPayload), designer = {currentArtifact: {...OPENED, 'schema:name': 'Submitted'}, validationReport: {canSave: true, issues: []}, validate() {return this.validationReport;}};
  state.loaded({artifact: OPENED, etag: '"opened"', writable: true});
  const attempt = state.beginSave(designer), id = state.identity(() => mintIdentity('templates'));
  attempt.write = {createsIdentity: true, operation: 'version', identity: id, body: {...attempt.artifact, '@id': SOURCE}};
  assert.equal(state.failed(new BackendError(409, {errorKey: 'nodeAlreadyPresent'}), attempt), true); state.finish(attempt);
  const journal = JSON.parse(JSON.stringify(state.captureRecovery()));
  assert.equal(journal.creation.occupied, undefined);
  const restored = new DesignerCoordinator(acceptPayload); restored.loaded({artifact: OPENED, etag: '"opened"', writable: true});
  restored.restoreRecovery(journal);
  assert.equal(restored.canCheckSave, true); assert.equal(restored.creation.operation, 'version');
});
