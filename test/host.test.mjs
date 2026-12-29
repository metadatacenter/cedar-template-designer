import {saveArtifact} from './helpers/validation.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BackendError, DesignerCoordinator, routeFor, nextDraftVersion, dropsValueConstraintBinding, workspaceReturn, canEdit, createBackend, storageArtifact, childSource, valueConstraintSource, valueConstraintDesignerConfig, useDeploymentApi, openingMessage, saveMessage } from '../app/scripts/host-core.mjs';
import { t } from '../app/scripts/i18n.mjs';
const base = 'https://resource.example';
// A create or new version mints its identity on the deployment's base.
useDeploymentApi(base);
const minted = collection => new RegExp(`^https://repo\\.example/${collection}/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`);
const route = { kind: 'template', collection: 'templates', id: 'https://repo.example/templates/a' };
const artifact = { '@id': route.id, 'schema:name': 'Changed', properties: {} };
function harness(responses) {
  const calls = [];
  const request = async (url, options = {}) => { calls.push({ url, ...options }); const next = responses.shift(); if (next instanceof Error) throw next; return next; };
  return { calls, options: { request, base, route, artifact, etag: '"v1"', folderId: 'folder', confirmVersion: async () => true } };
}
for (const kind of ['template', 'element', 'field']) {
  test(`${kind} saves reject missing or blank names before any request`, async () => {
    for (const id of [null, route.id]) {
      for (const name of [undefined, null, '', ' \t\n', '\u001c\u001f']) {
        const h = harness([]);
        await assert.rejects(saveArtifact({ ...h.options,
          route: { ...route, kind, id }, artifact: { ...artifact, 'schema:name': name },
        }), { message: `Enter ${kind === 'element' ? 'an' : 'a'} ${kind} name before saving.` });
        assert.equal(h.calls.length, 0);
      }
    }
  });
}
test('route identifiers remain opaque through encoded and historical raw URLs', () => {
  assert.equal(routeFor('/templates/edit/' + encodeURIComponent(route.id)).id, route.id);
  assert.equal(routeFor('/templates/edit/https:/repo.example/templates/a').id, route.id);
  assert.equal(routeFor('/elements/create').kind, 'element');
  assert.throws(() => routeFor('/templates/edit'));
  assert.throws(() => routeFor('/templates/create/extra'));
});
test('return URLs reject foreign origins, credentials and script schemes', () => {
  for (const url of ['https://evil.example/dashboard', 'https://user@workspace.example/dashboard', '//workspace.example/dashboard', 'javascript:alert(1)', null]) {
    assert.equal(workspaceReturn('https://workspace.example', url, 'x'), 'https://workspace.example/dashboard?folderId=x');
  }
  assert.equal(workspaceReturn('https://workspace.example', 'https://workspace.example/dashboard?q=a#result'), 'https://workspace.example/dashboard?q=a#result');
});
test('a return without a folder identifier names no folder, so Workspace opens the home folder', () => {
  // A designer opened without folderId, for example from OpenView's login link, is asked for no folder by its return.
  for (const missing of [null, undefined, '']) {
    assert.equal(workspaceReturn('https://workspace.example', null, missing), 'https://workspace.example/dashboard');
    assert.doesNotMatch(workspaceReturn('https://workspace.example', 'https://evil.example/', missing), /undefined|null/);
  }
});
test('permissions fail closed and published artifacts stay locked', () => {
  assert.equal(canEdit({}, {}), false);
  const report = { currentUserPermissions: { capabilities: ['updateResource'] } };
  assert.equal(canEdit(report, {}), true);
  assert.equal(canEdit(report, { 'bibo:status': 'bibo:published' }), false);
});
test('template save checks impact and sends the original representation ETag', async () => {
  const h = harness([{ data: { canBeUpdated: true } }, { data: artifact }]);
  await saveArtifact(h.options);
  assert.equal(h.calls[0].url, base + '/template-update-checks/' + encodeURIComponent(route.id));
  assert.equal(h.calls[1].method, 'PUT');
  assert.equal(h.calls[1].etag, '"v1"');
  assert.deepEqual(h.calls[1].body, artifact);
});
test('declining versioning makes no write and keeps the edit', async () => {
  const h = harness([{ data: { canBeUpdated: false, numberOfInstances: 2 } }]);
  assert.equal(await saveArtifact({ ...h.options, confirmVersion: async () => false }), null);
  assert.equal(h.calls.length, 1);
});
test('accepted versioning sends the original validator and the new draft\'s identity without refreshing it or copying instances', async () => {
  const h = harness([{ data: { canBeUpdated: false } }, { data: artifact }]);
  await saveArtifact(h.options);
  const url = new URL(h.calls[1].url);
  assert.equal(url.origin + url.pathname, base + '/template-drafts/' + encodeURIComponent(route.id));
  assert.deepEqual([...url.searchParams.keys()], []);
  assert.deepEqual(Object.keys(h.calls[1].body), ['template', 'draftId']);
  assert.match(h.calls[1].body.draftId, minted('templates'));
  assert.equal(h.calls[1].method, 'POST');
  assert.equal(h.calls[1].etag, '"v1"');
  assert.equal(h.calls[1].body.template['@id'], route.id);
  assert.equal(h.calls.length, 2);
});
test('failed impact requests never fall through to writing', async () => {
  const h = harness([new Error('Offline')]);
  await assert.rejects(saveArtifact(h.options), /Offline/);
  assert.equal(h.calls.length, 1);
});
test('element update is conditional; creation puts a minted identity in the selected folder', async () => {
  const h = harness([{ data: artifact }, { data: artifact }]);
  await saveArtifact({ ...h.options, route: { kind: 'element', collection: 'template-elements', id: 'element-id' } });
  assert.equal(h.calls[0].method, 'PUT');
  assert.equal(h.calls[0].etag, '"v1"');
  await saveArtifact({ ...h.options, route: { kind: 'element', collection: 'template-elements', id: null } });
  const id = h.calls[1].body['@id'];
  assert.match(id, minted('template-elements'));
  assert.equal(h.calls[1].method, 'PUT');
  assert.equal(h.calls[1].url, `${base}/template-elements/${id.split('/').pop()}?folder_id=folder`);
  // A create states no validator, since there is nothing it could match.
  assert.equal(h.calls[1].etag, undefined);
});
test('missing validators and destination folders block writes', async () => {
  const h = harness([]);
  await assert.rejects(saveArtifact({ ...h.options, etag: null }), /validator/);
  await assert.rejects(saveArtifact({ ...h.options, route: { ...route, id: null }, folderId: null }), /folder/);
  assert.equal(h.calls.length, 0);
});
test('backend refreshes an expired session once and retains conditional headers', async () => {
  const calls = [], refreshes = [];
  const auth = { getToken: () => 'test-token', refreshToken: (validity, success) => { refreshes.push(validity); success(true); } };
  const request = createBackend(auth, 'session', async (url, opts) => {
    calls.push(opts);
    return new Response(JSON.stringify(calls.length === 1 ? {} : artifact), { status: calls.length === 1 ? 401 : 200, headers: { ETag: '"v2"' } });
  });
  const saved = await request(base, { method: 'PUT', body: artifact, etag: '"v1"' });
  assert.deepEqual(refreshes, [30, -1]);
  assert.equal(calls[1].headers['If-Match'], '"v1"');
  assert.equal(saved.etag, '"v2"');
});
test('a request that gets no answer fails in the host\'s words, and a cancellation stays one', async () => {
  const auth = { getToken: () => 'test-token', refreshToken: (_validity, success) => success(true) };
  const unreachable = createBackend(auth, 'session', async () => { throw new TypeError('Failed to fetch'); });
  await assert.rejects(unreachable(base), error => error instanceof BackendError && error.status === 0 &&
    error.message === 'The server could not be reached. Check your connection and try again.');
  const cancelled = createBackend(auth, 'session', async () => { throw new DOMException('Aborted', 'AbortError'); });
  await assert.rejects(cancelled(base), error => error.name === 'AbortError');
});
test('child search forwards cancellation and permission-filtered pagination', async () => {
  const calls = [];
  const source = childSource(async (url, options) => { calls.push({ url, options }); return { data: { resources: [{ '@id': 'a', 'schema:name': 'A', resourceType: 'element' }], totalCount: 2 } }; }, base);
  const signal = new AbortController().signal;
  const result = await source.search('heart', { signal });
  assert.equal(result.nextCursor, '1');
  assert.equal(result.results[0].type, 'element');
  assert.equal(calls[0].options.signal, signal);
  assert.equal(new URL(calls[0].url).searchParams.get('resource_types'), 'field,element');
});

test('storage metadata fills only typed artifacts, preserves provenance and does not mutate CED', () => {
  const field = { '@type': 'https://schema.metadatacenter.org/core/TemplateField', 'schema:description': null, 'pav:createdBy': 'author' };
  const source = { '@id': 'minted', '@type': 'https://schema.metadatacenter.org/core/Template', properties: { children: { type: 'array', items: field }, '@id': { type: 'string' } } };
  const stored = storageArtifact(source, true);
  assert.equal(stored['@id'], null);
  assert.equal(stored.properties.children.items['schema:description'], '');
  assert.equal(stored.properties.children.items['pav:createdBy'], 'author');
  assert.equal(stored.properties.children.items['pav:createdOn'], null);
  assert.deepEqual(stored.properties['@id'], { type: 'string' });
  assert.equal(source['@id'], 'minted');
  assert.equal(field['schema:description'], null);
});

test('standalone field creation and updates use the field collection and original ETag', async () => {
  const h = harness([{ data: artifact }, { data: artifact }]);
  const route = routeFor('/fields/create');
  await saveArtifact({ ...h.options, route });
  assert.equal(h.calls[0].url, `${base}/template-fields/${h.calls[0].body['@id'].split('/').pop()}?folder_id=folder`);
  assert.match(h.calls[0].body['@id'], minted('template-fields'));
  assert.equal(h.calls[0].method, 'PUT');
  await saveArtifact({ ...h.options, route: routeFor('/fields/edit/' + encodeURIComponent('https://example.org/fields/one')) });
  assert.equal(h.calls[1].method, 'PUT');
  assert.equal(h.calls[1].etag, '"v1"');
  assert.equal(h.calls.length, 2, 'field saves do not invoke template version commands');
});
test('standalone stale field update propagates the conflict without retrying', async () => {
  const conflict = new BackendError(412);
  const h = harness([conflict]);
  await assert.rejects(saveArtifact({ ...h.options, route: { kind: 'field', collection: 'template-fields', id: 'field-id' } }), error => error === conflict);
  assert.equal(h.calls.length, 1);
});

// Every request carries the session, and one refresh serves every request that needs it at the same time.
const answer = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { ETag: '"v2"' } });
test('requests carry the session, and only a body or a validator adds its header', async () => {
  const calls = [];
  const auth = { getToken: () => 'test-token', refreshToken: (_validity, success) => success(true) };
  const request = createBackend(auth, 'session', async (url, opts) => { calls.push(opts.headers); return answer({}); });
  await request(base);
  await request(base, { method: 'PUT', body: artifact, etag: '"v1"' });
  assert.deepEqual(calls, [
    { Authorization: 'Bearer test-token', 'CEDAR-Client-Session-Id': 'session', Accept: 'application/json' },
    { Authorization: 'Bearer test-token', 'CEDAR-Client-Session-Id': 'session', Accept: 'application/json', 'Content-Type': 'application/json', 'If-Match': '"v1"' },
  ]);
});
test('requests made together share one session refresh, and a refresh that fails ends the session', async () => {
  let finish;
  const refreshes = [];
  const auth = { getToken: () => 'test-token', refreshToken: (validity, success) => { refreshes.push(validity); finish = success; } };
  const request = createBackend(auth, 'session', async () => answer({}));
  const both = Promise.all([request(base), request(base)]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(refreshes, [30]);
  finish(true);
  await both;
  const ended = createBackend({ getToken: () => 'test-token', refreshToken: (_validity, _success, failure) => failure() }, 'session', async () => answer({}));
  await assert.rejects(ended(base), error => error instanceof BackendError && error.status === 401);
});
test('the server can ask for a refreshed session once, and a second refusal is reported', async () => {
  for (const [first, retried] of [[answer({ suggestedAction: 'refreshToken' }, 403), true], [answer({}, 403), false]]) {
    const refreshes = [];
    let calls = 0;
    const auth = { getToken: () => 'test-token', refreshToken: (validity, success) => { refreshes.push(validity); success(true); } };
    const request = createBackend(auth, 'session', async () => (++calls === 1 ? first : answer(artifact)));
    if (retried) assert.deepEqual((await request(base)).data, artifact);
    else await assert.rejects(request(base), error => error instanceof BackendError && error.status === 403);
    assert.deepEqual(refreshes, retried ? [30, -1] : [30]);
  }
  let calls = 0;
  const auth = { getToken: () => 'test-token', refreshToken: (_validity, success) => success(true) };
  const expired = createBackend(auth, 'session', async () => { calls++; return answer({ errorMessage: 'Expired' }, 401); });
  await assert.rejects(expired(base), error => error instanceof BackendError && error.status === 401 && error.data.errorMessage === 'Expired');
  assert.equal(calls, 2);
});
// A read that answers with something other than JSON has failed. A write's acknowledgement is the save's to judge.
test('an unreadable answer fails a read, while a write passes it on without data', async () => {
  const auth = { getToken: () => 'test-token', refreshToken: (_validity, success) => success(true) };
  const request = createBackend(auth, 'session', async () => answer('<html>Sign in</html>'));
  await assert.rejects(request(base), error => error instanceof BackendError && error.unreadable === true && error.message === t('Error.UnreadableAnswer'));
  assert.deepEqual(await request(base, { method: 'PUT', body: artifact, etag: '"v1"' }), { data: null, etag: '"v2"' });
  const refused = createBackend(auth, 'session', async () => answer('not json', 500));
  await assert.rejects(refused(base), error => error instanceof BackendError && error.status === 500 && error.unreadable === false);
});

// A failure while the page opens speaks of opening, not of saving or of edits kept.
test('an opening failure is described by what failed', () => {
  assert.equal(openingMessage(new Error('Component missing')), 'Component missing');
  assert.equal(openingMessage(new BackendError(200, null, { unreadable: true })), t('Error.UnreadableAnswer'));
  assert.equal(openingMessage(new BackendError(0)), t('Error.Unreachable'));
  assert.equal(openingMessage(new BackendError(401)), t('Error.SessionEnded'));
  assert.equal(openingMessage(new BackendError(403)), t('Error.ForbiddenOpen'));
  assert.equal(openingMessage(new BackendError(403), true), t('Error.ForbiddenCreate'));
  assert.equal(openingMessage(new BackendError(500, { message: 'Down' })), t('Error.RequestFailed', { status: 500, detail: 'Down' }));
  assert.equal(openingMessage(new BackendError(500, { errorMessage: 'Down' })), t('Error.RequestFailed', { status: 500, detail: 'Down' }));
  assert.equal(openingMessage(new BackendError(404)), t('Error.RequestFailed', { status: 404, detail: t('Error.ReloadToRetry') }));
});
test('a save failure is described by what failed', () => {
  assert.equal(new BackendError(401).message, t('Error.SessionExpired'));
  assert.equal(new BackendError(200, null, { unreadable: true }).message, t('Error.UnreadableAnswer'));
  // A server message keeps its own words, without the space around it, and ends as a sentence.
  assert.equal(saveMessage(new BackendError(400, { message: ' Invalid. Folder identifier ' })),
    t('Error.RequestFailed', { status: 400, detail: `Invalid. Folder identifier. ${t('Error.EditsKept')}` }));
  // Value-constraint feature switches keep the server message and do not trigger a reload/access loop.
  const disabled = new BackendError(403, {
    errorReasonKey: 'bindingWritesDisabled',
    message: 'Value-constraint binding writes are disabled on this deployment.',
  });
  assert.match(saveMessage(disabled), /binding writes are disabled/);
  const coordinator = new DesignerCoordinator(() => ({ valid: true, issues: [] }));
  const designer = {
    currentArtifact: structuredClone(artifact),
    validationReport: { canSave: true, issues: [] },
    validate: () => ({ canSave: true, issues: [] }),
  };
  coordinator.loaded({ artifact, etag: '"rev-1"', writable: true });
  const attempt = coordinator.beginSave(designer);
  coordinator.failed(disabled, attempt);
  assert.equal(coordinator.reloadRequired, false);
  assert.equal(coordinator.canRecheckAccess, false);
});

test('value-constraint routes, nextDraftVersion, valueConstraintSource, and detachBindings save work', async () => {
  assert.deepEqual(routeFor('/value-constraints/create'), {
    kind: 'value-constraint',
    collection: 'value-constraints',
    id: null,
  });
  assert.deepEqual(routeFor('/value-constraints/edit/11111111-1111-4111-8111-111111111111'), {
    kind: 'value-constraint',
    collection: 'value-constraints',
    id: '11111111-1111-4111-8111-111111111111',
  });
  assert.equal(nextDraftVersion('1.2.3'), '1.2.4');
  assert.equal(nextDraftVersion('1.2.3', ['1.2.3', '1.2.4', '1.2.5']), '1.2.6');
  assert.equal(nextDraftVersion(null), '0.0.2');

  const vcRef = { '@id': 'https://repo.example/value-constraints/11111111-1111-4111-8111-111111111111', version: '1.0.0' };
  const twoBound = { properties: { FieldA: { _valueConstraintRef: vcRef }, FieldB: { _valueConstraintRef: vcRef } } };
  const oneDetached = { properties: { FieldA: {}, FieldB: { _valueConstraintRef: vcRef } } };
  assert.equal(dropsValueConstraintBinding(twoBound, twoBound), false);
  assert.equal(dropsValueConstraintBinding(twoBound, oneDetached), true);

  const vcId = 'https://repo.example/value-constraints/11111111-1111-4111-8111-111111111111';
  const calls = [];
  const fakeReq = async (url, options = {}) => {
    calls.push({ url, ...options });
    if (url.includes('/search?')) {
      return {
        data: {
          totalCount: 1,
          resources: [{ '@id': vcId, 'schema:name': 'Code', resourceType: 'value-constraint', 'pav:version': '1.0.0', 'bibo:status': 'bibo:published' }],
        },
      };
    }
    if (url.endsWith('/versions')) {
      return { data: [{ '@id': vcId, 'schema:name': 'Code', 'pav:version': '1.0.0', 'bibo:status': 'bibo:published' }] };
    }
    // An exact read is accepted only as the requested published revision.
    return { data: { '@id': vcId, 'schema:name': 'Code', 'pav:version': '1.0.0', 'bibo:status': 'bibo:published' } };
  };
  const src = valueConstraintSource(fakeReq, base);
  const page = await src.search('code', { signal: new AbortController().signal });
  assert.equal(page.results.length, 1);
  assert.equal(page.results[0].id, vcId);
  const loaded = await src.load(vcId, { version: '1.0.0', signal: new AbortController().signal });
  assert.equal(loaded['@id'], vcId);
  assert.ok(calls[1].url.includes('exact_version=1.0.0'));
  const versions = await src.versions(vcId, { signal: new AbortController().signal });
  assert.equal(versions.length, 1);

  const h = harness([{ data: { '@id': 'https://repo.example/template-fields/f1' }, etag: '"v2"' }]);
  await saveArtifact({
    ...h.options,
    route: { kind: 'field', collection: 'template-fields', id: 'https://repo.example/template-fields/f1' },
    artifact: { '@id': 'https://repo.example/template-fields/f1', 'schema:name': 'Detached field' },
    detachBindings: true,
  });
  assert.ok(h.calls[h.calls.length - 1].url.endsWith('?detach_bindings=true'));
});

test('valueConstraintDesignerConfig routes reference search, saved vs unsaved expansion, and version diff', async () => {
  const v1 = 'https://repo.example/value-constraints/11111111-1111-4111-8111-111111111111';
  const v2 = 'https://repo.example/value-constraints/22222222-2222-4222-8222-222222222222';
  const reqCalls = [];
  const fetchCalls = [];
  const fakeReq = async (url) => {
    reqCalls.push(url);
    if (url.includes('/search?')) {
      return {
        data: {
          totalCount: 1,
          resources: [{ '@id': v1, 'schema:name': 'Diseases', resourceType: 'value-constraint', 'pav:version': '1.0.0', 'bibo:status': 'bibo:published', datatype: 'iri' }],
        },
      };
    }
    if (url.includes('/expand?')) return { data: { status: 'complete', total: 2, totalCapped: false, offset: 0, limit: 50, members: [], diagnostics: [] } };
    if (url.includes('/diff?')) return { data: { status: 'complete', addedCount: 1, removedCount: 0, newlyObsoleteCount: 0, labelsChangedCount: 0 } };
    return { data: {} };
  };
  const fakeFetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'complete', total: 1, totalCapped: false, offset: 0, limit: 50, members: [], diagnostics: [] }) };
  };
  const cfg = valueConstraintDesignerConfig(fakeReq, base, 'https://terminology.example/', fakeFetch);
  const found = await cfg.searchValueConstraints('dis');
  assert.deepEqual(found, [{ id: v1, version: '1.0.0', name: 'Diseases', status: 'bibo:published', datatype: 'iri' }]);

  await cfg.expandValueConstraint({
    valueConstraints: { values: [] }, id: v2, version: '2.0.0', unsavedChanges: false, filter: 'mel', limit: 50, offset: 0, activeOnly: true,
  });
  assert.ok(reqCalls[1].includes('/value-constraints/22222222-2222-4222-8222-222222222222/expand?'));
  assert.ok(reqCalls[1].includes('filter=mel'));
  assert.ok(reqCalls[1].includes('activeOnly=true'));
  assert.equal(fetchCalls.length, 0);

  await cfg.expandValueConstraint({
    valueConstraints: { values: [{ type: 'class' }] }, id: v2, version: '2.0.0', unsavedChanges: true, limit: 50, offset: 0, activeOnly: false,
  });
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, 'https://terminology.example/value-constraints/expand');

  // Unsaved draft containing a reference resolves referenced rules and forwards AbortSignal.
  const controller = new AbortController();
  const refDoc = {
    '@id': v1,
    'pav:version': '1.0.0',
    'bibo:status': 'bibo:published',
    _valueConstraints: { values: [{ type: 'class', uri: 'http://example.org/C1' }], includeInactive: false },
  };
  const refReq = async (url, opts) => {
    if (url.includes('exact_version=1.0.0')) {
      assert.equal(opts?.signal, controller.signal);
      return { data: refDoc };
    }
    return { data: {} };
  };
  let postedBody = null;
  let postedSignal = null;
  const refFetch = async (_url, init) => {
    postedBody = JSON.parse(init.body);
    postedSignal = init.signal;
    return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'complete', total: 1, totalCapped: false, offset: 0, limit: 50, members: [], diagnostics: [] }) };
  };
  const refCfg = valueConstraintDesignerConfig(refReq, base, 'https://terminology.example/', refFetch);
  await refCfg.expandValueConstraint(
    { valueConstraints: { values: [{ type: 'reference', id: v1, version: '1.0.0' }] }, unsavedChanges: true, limit: 50, offset: 0, activeOnly: false },
    controller.signal,
  );
  assert.equal(postedSignal, controller.signal);
  assert.deepEqual(postedBody.valueConstraints.values[0].resolved, {
    values: [{ type: 'class', uri: 'http://example.org/C1' }],
    includeInactive: false,
  });

  await cfg.diffValueConstraints(v2, v1, 'hu');
  assert.ok(reqCalls[2].includes('/value-constraints/22222222-2222-4222-8222-222222222222/diff?against=value-constraints%2F11111111-1111-4111-8111-111111111111&lang=hu'));
});

test('valueConstraintDesignerConfig reads and opens a referenced revision, naming one the user may not read', async () => {
  const id = 'https://repo.example/value-constraints/33333333-3333-4333-8333-333333333333';
  const urls = [];
  let answer = () => ({
    data: {
      '@id': id,
      'schema:name': 'Count (2018392v1)',
      'schema:description': 'Whole counts.',
      'pav:version': '1.0.0',
      'bibo:status': 'bibo:published',
      _valueConstraints: { datatype: 'iri' },
    },
  });
  const fakeReq = async (url) => {
    urls.push(url);
    if (url.includes('/search?')) {
      return {
        data: {
          totalCount: 1,
          resources: [{ '@id': id, 'schema:name': 'Count', 'schema:description': 'Whole counts.', resourceType: 'value-constraint', 'pav:version': '1.0.0', 'bibo:status': 'bibo:published', datatype: 'iri' }],
        },
      };
    }
    return answer();
  };
  const opened = [];
  const cfg = valueConstraintDesignerConfig(fakeReq, base, '', undefined, { open: target => opened.push(target) });

  assert.deepEqual(await cfg.searchValueConstraints('count'), [
    { id, version: '1.0.0', name: 'Count', description: 'Whole counts.', status: 'bibo:published', datatype: 'iri' },
  ]);
  assert.deepEqual(await cfg.loadValueConstraint(id, '1.0.0'), {
    id, version: '1.0.0', name: 'Count (2018392v1)', description: 'Whole counts.', status: 'bibo:published', datatype: 'iri',
  });
  assert.ok(urls[1].endsWith('/value-constraints/33333333-3333-4333-8333-333333333333?exact_version=1.0.0'));

  answer = () => { throw new BackendError(404); };
  assert.equal(await cfg.loadValueConstraint(id, '9.9.9'), null);
  answer = () => { throw new BackendError(403); };
  await assert.rejects(cfg.loadValueConstraint(id, '1.0.0'), error => error instanceof BackendError && error.status === 403);

  cfg.openValueConstraint(id);
  assert.deepEqual(opened, [id]);
  assert.equal('openValueConstraint' in valueConstraintDesignerConfig(fakeReq, base, ''), false);
});
