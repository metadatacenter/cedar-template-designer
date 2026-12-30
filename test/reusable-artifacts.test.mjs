import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reusableSource, ReusableJournal, validationShape } from '../app/scripts/reusable-artifacts.mjs';
import { useDeploymentApi, BackendError } from '../app/scripts/host-core.mjs';
const base = 'https://resource.example';
useDeploymentApi(base);
const signal = () => new AbortController().signal;
const field = () => ({ '@id': 'https://example.org/inline', '@type': 'https://schema.metadatacenter.org/core/TemplateField',
  'schema:name': 'Field', 'schema:description': '', 'pav:version': '0.0.1', 'bibo:status': 'bibo:draft',
  type: 'object', properties: { '@value': { type: 'string' } }, _ui: {inputType: 'textfield'},
  'pav:createdOn': null, 'pav:createdBy': null, 'pav:lastUpdatedOn': null, 'oslc:modifiedBy': null });
function harness({ fault, count = 0 } = {}) {
  const calls = [], stored = new Map(), memory = new Map(), faults = {};
  const journal = new ReusableJournal('test', { getItem: key => memory.get(key), setItem: (key, value) => memory.set(key, value) });
  const context = () => ({ route: {kind: 'template', id: 'parent'}, project: value => structuredClone(value), writable: true, etag: '"parent"' });
  const request = async (url, options = {}) => {
    calls.push({url, ...structuredClone({...options, signal: undefined})});
    if (url.includes('/folders/')) return {data: {currentUserPermissions: {capabilities: ['createInFolder']}}};
    if (url.includes('/template-update-checks/')) return {data: {canBeUpdated: count === 0, numberOfInstances: count}};
    if (url.endsWith('/publication')) {
      assert.equal(options.method, 'PATCH');
      assert.deepEqual(options.body, {newVersion: '0.0.1'});
      const id = [...stored.keys()].find(id => url.includes(id.split('/').at(-1)));
      const entry = stored.get(id);
      entry.data['bibo:status'] = 'bibo:published'; entry.etag = '"2"';
      if (fault === 'publish') { fault = undefined; throw new BackendError(0); }
      return structuredClone(entry);
    }
    const id = options.body?.['@id'] || [...stored.keys()].find(id => url.includes(id.split('/').at(-1)));
    if (faults.read && options.method !== 'PUT') throw new BackendError(503);
    if (options.method === 'PUT' && faults.unsent) { faults.unsent = false; throw new BackendError(0); }
    if (options.method === 'PUT' && options.etag) {
      const entry = stored.get(id);
      if (entry.etag !== options.etag) throw new BackendError(412);
      assert.equal(entry.data['bibo:status'], 'bibo:draft', 'a published release is never overwritten');
      entry.data = {...structuredClone(options.body), 'pav:lastUpdatedOn': 'updated'};
      entry.etag = `"${Number(entry.etag.slice(1, -1)) + 1}"`;
      if (faults.update) { faults.update = false; faults.read = true; throw new BackendError(0); }
      // The server answers an update with a resource record and that record's own validator.
      return {data: {'@id': id, resourceType: 'field', 'schema:name': entry.data['schema:name']},
        etag: entry.etag.replace(/"$/, '-resource-record"')};
    } else if (options.method === 'PUT') {
      assert.equal(stored.has(id), false, 'retry must not create or overwrite a second artifact');
      stored.set(id, {data: {...structuredClone(options.body), 'pav:createdOn': 'created'}, etag: '"1"'});
      if (faults.lost) { faults.lost = false; faults.read = true; throw new BackendError(0); }
      if (fault === 'create') { fault = undefined; throw new BackendError(0); }
    }
    if (!stored.has(id)) throw new BackendError(404);
    return structuredClone(stored.get(id));
  };
  const options = {context, journal, folder: () => 'home', open: () => {}};
  return {calls, stored, faults, journal, request, options, source: reusableSource(request, base, options)};
}
test('equivalence ignores only artifact metadata and presentation, retaining constraints and metadata-named properties', () => {
  const before = field(), after = structuredClone(before);
  after['@id'] = 'https://example.org/release'; after['schema:description'] = 'Help';
  assert.equal(validationShape(before), validationShape(after));
  after.properties['@value'].minLength = 2;
  assert.notEqual(validationShape(before), validationShape(after));
  const template = {'@type': 'https://schema.metadatacenter.org/core/Template', properties: {title: before}};
  assert.notEqual(validationShape(template), validationShape({...template, properties: {}}));
});
for (const count of [0, 3, undefined, -1, 0.5]) test(`real impact count ${count} never claims schema compatibility`, async () => {
  const h = harness();
  const request = async () => ({data: {canBeUpdated: true, numberOfInstances: count}});
  const source = reusableSource(request, base, h.options);
  const document = field(), replacement = field(); replacement.properties['@value'].minLength = 3;
  if (count === 0 || count === 3) assert.deepEqual(await source.compatibility(document, replacement, {document, replacement, signal: signal()}),
    count === 0 ? {compatible: null, invalidatedInstances: 0} : {compatible: null});
  else await assert.rejects(source.compatibility(document, replacement, {document, replacement, signal: signal()}));
});
for (const type of ['field', 'element']) for (const publish of [false, true]) for (const fault of [undefined, 'create', 'publish'])
test(`${type} ${publish ? 'publication' : 'draft'} survives ${fault || 'normal'} acknowledgement and a recreated host`, async () => {
  const h = harness({fault}); const input = field();
  if (type === 'element') input['@type'] = 'https://schema.metadatacenter.org/core/TemplateElement';
  const result = await h.source.save(input, {type, publish, signal: signal()});
  assert.equal(result['bibo:status'], publish ? 'bibo:published' : 'bibo:draft');
  assert.equal(result['pav:version'], '0.0.1'); assert.notEqual(result['@id'], input['@id']);
  const reopened = reusableSource(h.request, base, h.options);
  assert.deepEqual(await reopened.save(input, {type, publish, signal: signal()}), result);
  assert.equal(h.stored.size, 1);
  assert.equal(h.calls.filter(call => call.method === 'PUT').length, 1);
  assert.equal(h.calls.filter(call => call.url.endsWith('/publication')).length, publish ? 1 : 0);
});
test('journal failure stops dispatch and cancellation before dispatch writes nothing', async () => {
  const h = harness(); h.options.journal = {read: () => ({}), write: () => { throw new Error('storage full'); }};
  await assert.rejects(reusableSource(h.request, base, h.options).save(field(), {type: 'field', publish: true, signal: signal()}), /storage full/);
  assert.equal(h.stored.size, 0);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(h.source.save(field(), {type: 'field', publish: true, signal: controller.signal}));
  assert.equal(h.stored.size, 0);
});
test('version lookup forwards cancellation and unreadable origins offer no history', async () => {
  const h = harness(); const abort = signal();
  const source = reusableSource(async (url, options) => {
    assert.ok(url.endsWith('/versions')); assert.equal(options.signal, abort); throw new BackendError(403);
  }, base, h.options);
  assert.equal(await source.versions({type: 'field', id: 'source'}, {signal: abort}), null);
});

test('a reusable save submits the server-derived schema labels and retains generator attribution', async () => {
  const h = harness();
  const input = {...field(), title: 'Old field schema', description: 'Old field schema generated by CEDAR test 1'};
  const result = await h.source.save(input, {type: 'field', publish: false, signal: signal()});
  assert.equal(result.title, 'Field field schema');
  assert.equal(result.description, 'Field field schema generated by CEDAR test 1');
  assert.equal(result['schema:description'], '');
});

/** Saves a child whose first create is unconfirmed, as the given fault leaves it, and returns the child. */
async function unconfirmed(h, fault, { publish = false, type = 'field' } = {}) {
  const input = field();
  if (type === 'element') input['@type'] = 'https://schema.metadatacenter.org/core/TemplateElement';
  h.faults[fault] = true;
  await assert.rejects(h.source.save(input, {type, publish, signal: signal()}));
  h.faults.read = false;
  return input;
}
const puts = h => h.calls.filter(call => call.method === 'PUT');
const edited = (input, name = 'Edited') => ({...structuredClone(input), 'schema:name': name});

for (const type of ['field', 'element']) for (const fault of ['lost', 'unsent'])
test(`${type}: a retry after an edit settles the identity first sent when the create was ${fault}`, async () => {
  const h = harness(); const input = await unconfirmed(h, fault, {type});
  const identity = puts(h)[0].body['@id'];
  // The host may have been recreated since, so only the journal connects the retry to the first attempt.
  const result = await reusableSource(h.request, base, h.options).save(edited(input), {type, publish: false, signal: signal()});
  assert.equal(result['@id'], identity);
  assert.equal(result['schema:name'], 'Edited');
  assert.equal(result.title, `Edited ${type} schema`);
  assert.equal(h.stored.size, 1, 'one artifact is stored');
  assert.equal(h.stored.get(identity).data['schema:name'], 'Edited');
  assert.deepEqual(puts(h).map(call => [call.body['@id'], call.etag]),
    [[identity, undefined], [identity, fault === 'lost' ? '"1"' : undefined]]);
  if (fault === 'lost') assert.equal(puts(h)[1].body['pav:createdOn'], 'created', 'an update keeps the creation record');
  // Settled, the same content reads back without another write.
  assert.deepEqual(await h.source.save(edited(input), {type, publish: false, signal: signal()}), result);
  assert.equal(puts(h).length, 2);
});

test('repeated edits and lost replies all settle on the identity first sent', async () => {
  const h = harness(); const input = await unconfirmed(h, 'lost');
  h.faults.update = true;
  await assert.rejects(h.source.save(edited(input, 'Second'), {type: 'field', publish: false, signal: signal()}));
  h.faults.read = false;
  const result = await h.source.save(edited(input, 'Third'), {type: 'field', publish: false, signal: signal()});
  assert.equal(result['schema:name'], 'Third');
  assert.equal(new Set(puts(h).map(call => call.body['@id'])).size, 1);
  assert.deepEqual(puts(h).map(call => call.etag), [undefined, '"1"', '"2"']);
  assert.equal(h.stored.size, 1);
});

test('an edit undone before the retry finds the first save without writing again', async () => {
  const h = harness(); const input = await unconfirmed(h, 'lost');
  h.faults.read = true;
  await assert.rejects(h.source.save(edited(input), {type: 'field', publish: false, signal: signal()}));
  h.faults.read = false;
  const result = await h.source.save(input, {type: 'field', publish: false, signal: signal()});
  assert.equal(result['schema:name'], 'Field');
  assert.equal(puts(h).length, 1);
});

test('a retry never overwrites content another writer stored at the identity', async () => {
  const h = harness(); const input = await unconfirmed(h, 'lost');
  const [entry] = h.stored.values();
  entry.data['schema:name'] = 'Changed elsewhere'; entry.etag = '"2"';
  await assert.rejects(h.source.save(edited(input), {type: 'field', publish: false, signal: signal()}), /could not be confirmed/);
  assert.equal(entry.data['schema:name'], 'Changed elsewhere');
  assert.equal(puts(h).length, 1);
  assert.equal(h.stored.size, 1);
});

test('an unconfirmed draft can be published after an edit, once and under its own identity', async () => {
  const h = harness(); const input = await unconfirmed(h, 'lost');
  const result = await h.source.save(edited(input), {type: 'field', publish: true, signal: signal()});
  assert.equal(result['bibo:status'], 'bibo:published');
  assert.equal(result['schema:name'], 'Edited');
  assert.equal(h.stored.size, 1);
  assert.equal(h.calls.filter(call => call.url.endsWith('/publication')).length, 1);
});

test('a release published before its reply was lost is not rewritten or duplicated by a later edit', async () => {
  const h = harness(); const input = field();
  // Everything after the publication is unreadable, so the tab never learns that it committed.
  const request = async (url, options) => {
    const answer = await h.request(url, options);
    if (url.endsWith('/publication')) { h.faults.read = true; throw new BackendError(0); }
    return answer;
  };
  await assert.rejects(reusableSource(request, base, h.options).save(input, {type: 'field', publish: true, signal: signal()}));
  h.faults.read = false;
  for (const publish of [true, false])
    await assert.rejects(h.source.save(edited(input), {type: 'field', publish, signal: signal()}), /could not be confirmed/);
  assert.equal(h.stored.size, 1);
  assert.equal([...h.stored.values()][0].data['schema:name'], 'Field');
  assert.equal(puts(h).length, 1);
});

test('an unsettled save never lends its identity to another child', async () => {
  const h = harness(); const input = await unconfirmed(h, 'lost');
  const other = {...field(), '@id': 'https://example.org/other', 'schema:name': 'Other'};
  const result = await h.source.save(other, {type: 'field', publish: false, signal: signal()});
  assert.notEqual(result['@id'], puts(h)[0].body['@id']);
  assert.equal(h.stored.size, 2);
  const settled = await h.source.save(edited(input), {type: 'field', publish: false, signal: signal()});
  assert.equal(settled['@id'], puts(h)[0].body['@id']);
  assert.equal(h.stored.size, 2);
});

test('a save made while the child\'s earlier write is in flight waits for it', async () => {
  const h = harness(); const input = field();
  let release; const gate = new Promise(resolve => { release = resolve; });
  const request = async (url, options = {}) => { if (options.method === 'PUT' && !options.etag) await gate; return h.request(url, options); };
  const source = reusableSource(request, base, h.options);
  const abandoned = new AbortController();
  const first = source.save(input, {type: 'field', publish: false, signal: abandoned.signal});
  await new Promise(resolve => setImmediate(resolve));
  abandoned.abort();
  const second = source.save(edited(input), {type: 'field', publish: false, signal: signal()});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.stored.size, 0);
  release();
  assert.equal((await first)['schema:name'], 'Field');
  // The first save is confirmed, so the edited child is a reusable draft of its own.
  assert.equal((await second)['schema:name'], 'Edited');
  assert.equal(h.stored.size, 2);
});
