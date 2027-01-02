// The host's reads of standalone value constraints: the version history CEDAR answers, an exact read
// of one published revision, and the datatype a search result carries. CED binds a field to the
// revision `load` returns, and CEVCD describes a referenced revision with `loadValueConstraint`, so
// an answer that is not the requested published revision must never stand in for it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BackendError, RevisionMismatchError, canCreateDraft, isRequestedRevision, parentFolderId, useDeploymentApi, valueConstraintDesignerConfig,
  valueConstraintSource } from '../app/scripts/host-core.mjs';
import { setLanguage, t } from '../app/scripts/i18n.mjs';

const base = 'https://resource.example';
useDeploymentApi(base);
const signal = new AbortController().signal;
const V1_UUID = '11111111-1111-4111-8111-111111111111';
const V2_UUID = '22222222-2222-4222-8222-222222222222';
const OTHER_UUID = '99999999-9999-4999-8999-999999999999';
const v1 = `https://repo.example/value-constraints/${V1_UUID}`;
const v2 = `https://repo.example/value-constraints/${V2_UUID}`;

/** A request double that records each URL and answers from a function of it. */
function backend(answer) {
  const urls = [];
  const request = async url => {
    urls.push(url);
    const result = answer(url);
    if (result instanceof Error) throw result;
    return { data: result, etag: '"r1"' };
  };
  return { urls, request };
}

/** A version-history row as the resource server serializes a FolderServerArtifactExtract. */
function historyRow(id, version, status, extra = {}) {
  return {
    '@id': id,
    resourceType: 'value-constraint',
    'schema:name': 'Diseases',
    'schema:description': 'Disease codes for the REST suites.',
    'pav:version': version,
    'bibo:status': status,
    'pav:createdOn': '2026-12-01T10:00:00-08:00',
    'pav:lastUpdatedOn': '2026-12-02T10:00:00-08:00',
    'pav:createdBy': 'https://metadatacenter.org/users/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'oslc:modifiedBy': 'https://metadatacenter.org/users/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    ownedBy: 'https://metadatacenter.org/users/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    activeUserCanRead: true,
    ...extra,
  };
}

/** The resource server's GET /value-constraints/{id}/versions answer for a published 1.0.0 and its 1.0.1 successor. */
const twoRevisionHistory = {
  resources: [
    historyRow(v2, '1.0.1', 'bibo:draft', { 'pav:previousVersion': v1, isLatestVersion: true, isLatestPublishedVersion: false }),
    historyRow(v1, '1.0.0', 'bibo:published', { isLatestVersion: false, isLatestPublishedVersion: true }),
  ],
  totalCount: 2,
  nodeListQueryType: 'all-versions',
  request: { id: v2 },
  '@context': { schema: 'http://schema.org/', pav: 'http://purl.org/pav/', bibo: 'http://purl.org/ontology/bibo/' },
};

/** A stored value-constraint revision, as GET /value-constraints/{id} answers. */
function revision(id, version, status = 'bibo:published', datatype = 'iri') {
  return {
    '@id': id,
    '@type': 'https://schema.metadatacenter.org/core/ValueConstraint',
    'schema:name': 'Diseases',
    'schema:description': 'Disease codes for the REST suites.',
    'schema:schemaVersion': '1.6.0',
    'pav:version': version,
    'bibo:status': status,
    _valueConstraints: { datatype, values: [] },
  };
}

test('versions reads the standard history envelope, newest first, with every revision', async () => {
  const { urls, request } = backend(() => twoRevisionHistory);
  const versions = await valueConstraintSource(request, base).versions(v2, { signal });
  assert.equal(urls[0], `${base}/value-constraints/${V2_UUID}/versions`);
  assert.deepEqual(versions, [
    { id: v2, name: 'Diseases', version: '1.0.1', publicationStatus: 'bibo:draft' },
    { id: v1, name: 'Diseases', version: '1.0.0', publicationStatus: 'bibo:published' },
  ]);
});

test('versions still reads a bare list and a versions list', async () => {
  const rows = twoRevisionHistory.resources;
  const expected = [
    { id: v2, name: 'Diseases', version: '1.0.1', publicationStatus: 'bibo:draft' },
    { id: v1, name: 'Diseases', version: '1.0.0', publicationStatus: 'bibo:published' },
  ];
  assert.deepEqual(await valueConstraintSource(backend(() => rows).request, base).versions(v2, { signal }), expected);
  assert.deepEqual(await valueConstraintSource(backend(() => ({ versions: rows })).request, base).versions(v2, { signal }), expected);
  // The envelope is read first, so a body carrying both is read as CEDAR's answer.
  assert.deepEqual(await valueConstraintSource(backend(() => ({ resources: rows, versions: [] })).request, base)
    .versions(v2, { signal }), expected);
  // A legacy row's plain keys are read when the JSON-LD keys are absent.
  assert.deepEqual(await valueConstraintSource(backend(() => [{ id: v1, name: 'Plain', version: '1.0.0', publicationStatus: 'bibo:published' }])
    .request, base).versions(v1, { signal }), [{ id: v1, name: 'Plain', version: '1.0.0', publicationStatus: 'bibo:published' }]);
  // An empty history is an answer, not an error.
  assert.deepEqual(await valueConstraintSource(backend(() => ({ ...twoRevisionHistory, resources: [], totalCount: 0 })).request, base)
    .versions(v2, { signal }), []);
});

test('versions refuses an answer it cannot read rather than reporting an empty history', async () => {
  const incomplete = t('Error.InvalidValueConstraints');
  for (const body of [null, {}, { resources: 'none' }, { totalCount: 2 }, 'text',
    { resources: [historyRow(undefined, '1.0.0', 'bibo:published')] },
    { resources: [historyRow(' ', '1.0.0', 'bibo:published')] },
    { resources: [null] }]) {
    await assert.rejects(valueConstraintSource(backend(() => body).request, base).versions(v2, { signal }),
      { message: incomplete }, JSON.stringify(body));
  }
});

test('versions answers null for a revision the user may not read or that does not exist, and rejects other failures', async () => {
  for (const status of [403, 404]) {
    assert.equal(await valueConstraintSource(backend(() => new BackendError(status)).request, base).versions(v2, { signal }), null);
  }
  await assert.rejects(valueConstraintSource(backend(() => new BackendError(500)).request, base).versions(v2, { signal }),
    error => error instanceof BackendError && error.status === 500);
});

test('an exact load asks for the version and returns the requested published revision', async () => {
  const { urls, request } = backend(() => revision(v1, '1.0.0'));
  const source = valueConstraintSource(request, base);
  assert.deepEqual(await source.load(v1, { version: '1.0.0', signal }), revision(v1, '1.0.0'));
  assert.equal(urls[0], `${base}/value-constraints/${V1_UUID}?exact_version=1.0.0`);
  // A bare UUID and a typed selector name the same revision as its full identity.
  assert.deepEqual(await source.load(V1_UUID, { version: '1.0.0', signal }), revision(v1, '1.0.0'));
  assert.deepEqual(await source.load(`value-constraints/${V1_UUID}`, { version: '1.0.0', signal }), revision(v1, '1.0.0'));
  assert.equal(urls[1], `${base}/value-constraints/${V1_UUID}?exact_version=1.0.0`);
  // The selector is encoded as a query value.
  await assert.rejects(source.load(v1, { version: '1.0.0&x=1', signal }), RevisionMismatchError);
  assert.equal(urls.at(-1), `${base}/value-constraints/${V1_UUID}?exact_version=1.0.0%26x%3D1`);
});

test('an exact load refuses another resource, another version or an unpublished revision', async () => {
  const message = t('Error.ValueConstraintVersionMismatch');
  const answers = {
    // A deployment that ignores the selector answers 9.8.7 with the published 1.0.0.
    'the selector ignored': [revision(v1, '1.0.0'), v1, '9.8.7'],
    'another value constraint': [revision(`https://repo.example/value-constraints/${OTHER_UUID}`, '1.0.0'), v1, '1.0.0'],
    'the same identifier on another host': [revision(`https://repo.other/value-constraints/${V1_UUID}`, '1.0.0'), V1_UUID, '1.0.0'],
    'another collection': [revision(`https://repo.example/template-fields/${V1_UUID}`, '1.0.0'), V1_UUID, '1.0.0'],
    'a draft at that version': [revision(v1, '1.0.0', 'bibo:draft'), v1, '1.0.0'],
    'no status': [{ ...revision(v1, '1.0.0'), 'bibo:status': undefined }, v1, '1.0.0'],
    'no identifier': [{ ...revision(v1, '1.0.0'), '@id': undefined }, v1, '1.0.0'],
    'a numeric version': [{ ...revision(v1, '1.0.0'), 'pav:version': 1 }, v1, '1'],
    'an empty body': [null, v1, '1.0.0'],
    'a list': [[revision(v1, '1.0.0')], v1, '1.0.0'],
  };
  for (const [name, [body, id, version]] of Object.entries(answers)) {
    await assert.rejects(valueConstraintSource(backend(() => body).request, base).load(id, { version, signal }),
      error => error instanceof RevisionMismatchError && error.message === message, name);
  }
});

test('a load without a version reads the current document unverified, as before', async () => {
  const { urls, request } = backend(() => revision(v2, '1.0.1', 'bibo:draft'));
  assert.deepEqual(await valueConstraintSource(request, base).load(v2, { signal }), revision(v2, '1.0.1', 'bibo:draft'));
  assert.equal(urls[0], `${base}/value-constraints/${V2_UUID}`);
});

test('a denied search or definition read names the operation and keeps the refusal details', async context => {
  context.after(() => setLanguage('en'));
  const data = { message: 'Denied' };
  const source = valueConstraintSource(backend(() => new BackendError(403, data)).request, base);
  for (const [language, searchMessage, readMessage] of [
    ['en', 'You do not have permission to search published value constraints.', 'You do not have permission to open this value constraint.'],
    ['hu', 'Nincs jogosultsága a közzétett értékmegkötések kereséséhez.', 'Nincs jogosultsága az értékmegkötés megnyitásához.'],
  ]) {
    setLanguage(language);
    const denied = message => error => error instanceof BackendError && error.status === 403 &&
      error.data === data && error.message === message;
    await assert.rejects(source.search('blood', { signal }), denied(searchMessage));
    await assert.rejects(source.load(v1, { version: '1.0.0', signal }), denied(readMessage));
    assert.equal(new BackendError(403, data).message, t('Error.Forbidden'));
  }
});

test('an exact load passes the server refusal status through unchanged', async () => {
  for (const status of [403, 404]) {
    await assert.rejects(valueConstraintSource(backend(() => new BackendError(status)).request, base).load(v1, { version: '9.8.7', signal }),
      error => error instanceof BackendError && error.status === status);
  }
});

test('isRequestedRevision compares identity across selector forms, version and status', () => {
  assert.equal(isRequestedRevision(revision(v1, '1.0.0'), v1, '1.0.0'), true);
  assert.equal(isRequestedRevision(revision(v1, '1.0.0'), V1_UUID, '1.0.0'), true);
  assert.equal(isRequestedRevision(revision(v1, '1.0.0'), `value-constraints/${V1_UUID}`, '1.0.0'), true);
  assert.equal(isRequestedRevision(revision(v1, '1.0.0'), v2, '1.0.0'), false);
  assert.equal(isRequestedRevision(revision(v1, '1.0.0'), v1, '1.0.1'), false);
  assert.equal(isRequestedRevision(revision(v1, '1.0.0', 'bibo:draft'), v1, '1.0.0'), false);
  assert.equal(isRequestedRevision(undefined, v1, '1.0.0'), false);
});

test('loadValueConstraint treats an answer that is not the requested published revision as missing', async () => {
  let answer = () => revision(v1, '1.0.0');
  const urls = [];
  const cfg = valueConstraintDesignerConfig(async url => {
    urls.push(url);
    const result = answer(url);
    if (result instanceof Error) throw result;
    return { data: result };
  }, base, '');
  assert.deepEqual(await cfg.loadValueConstraint(v1, '1.0.0'), {
    id: v1, version: '1.0.0', name: 'Diseases', description: 'Disease codes for the REST suites.', status: 'bibo:published', datatype: 'iri',
  });
  assert.equal(urls[0], `${base}/value-constraints/${V1_UUID}?exact_version=1.0.0`);
  assert.equal((await cfg.loadValueConstraint(V1_UUID, '1.0.0'))?.id, v1);

  // The audit's case: the published 1.0.0 answering a request for 9.8.7.
  assert.equal(await cfg.loadValueConstraint(v1, '9.8.7'), null);
  answer = () => revision(v2, '1.0.0');
  assert.equal(await cfg.loadValueConstraint(v1, '1.0.0'), null);
  answer = () => revision(v1, '1.0.0', 'bibo:draft');
  assert.equal(await cfg.loadValueConstraint(v1, '1.0.0'), null);
  answer = () => new BackendError(404);
  assert.equal(await cfg.loadValueConstraint(v1, '9.8.7'), null);
  // A revision the user may not read still rejects with its 403, so the designer can name it as private.
  answer = () => new BackendError(403);
  await assert.rejects(cfg.loadValueConstraint(v1, '1.0.0'), error => error instanceof BackendError && error.status === 403);
  answer = () => new BackendError(500);
  await assert.rejects(cfg.loadValueConstraint(v1, '1.0.0'), error => error instanceof BackendError && error.status === 500);
});

test('the datatype a search result carries reaches CED and CEVCD, and its absence stays unknown', async () => {
  const rows = [
    { '@id': v1, 'schema:name': 'Diseases', resourceType: 'value-constraint', 'pav:version': '1.0.0', 'bibo:status': 'bibo:published', datatype: 'iri' },
    { '@id': v2, 'schema:name': 'Codes', resourceType: 'value-constraint', 'pav:version': '2.0.0', 'bibo:status': 'bibo:published', datatype: 'xsd:string' },
    // An index built before the projection carries no datatype.
    { '@id': `https://repo.example/value-constraints/${OTHER_UUID}`, 'schema:name': 'Legacy', resourceType: 'value-constraint',
      'pav:version': '1.0.0', 'bibo:status': 'bibo:published' },
  ];
  const { urls, request } = backend(() => ({ totalCount: rows.length, resources: rows }));
  const page = await valueConstraintSource(request, base).search('d', { signal });
  assert.deepEqual(page.results.map(result => [result.id, result.datatype]),
    [[v1, 'iri'], [v2, 'xsd:string'], [rows[2]['@id'], null]]);
  const params = new URL(urls[0]).searchParams;
  assert.equal(params.get('resource_types'), 'value-constraint');
  assert.equal(params.get('publication_status'), 'bibo:published');
  // A search that names no datatype asks the server for every datatype.
  assert.equal(params.has('datatype'), false);

  const found = await valueConstraintDesignerConfig(request, base, '').searchValueConstraints('d');
  assert.deepEqual(found.map(item => [item.id, item.datatype]), [[v1, 'iri'], [v2, 'xsd:string'], [rows[2]['@id'], undefined]]);
  assert.equal('datatype' in found[2], false);
});

test('each result carries its own known rule kinds in filter order without further reads', async () => {
  const resources = [
    { ...historyRow(v1, '1.0.0', 'bibo:published'), datatype: 'iri', ruleKinds: ['branch', 'future', 'enumerated', 'branch'] },
    { ...historyRow(v2, '2.0.0', 'bibo:published'), datatype: 'iri' },
  ];
  const { urls, request } = backend(() => ({ totalCount: resources.length, resources }));
  const page = await valueConstraintSource(request, base).search('', { signal, ruleKinds: ['branch'] });
  assert.deepEqual(page.results.map(row => row.ruleKinds), [['enumerated', 'branch'], undefined]);
  assert.equal(urls.length, 1);
});

test('a search forwards the datatypes it names to the server and omits the filter otherwise', async () => {
  const { urls, request } = backend(() => ({ totalCount: 0, resources: [] }));
  const source = valueConstraintSource(request, base);
  await source.search('d', { signal, datatypes: ['xsd:date', 'xsd:dateTime'] });
  await source.search('d', { signal, cursor: '25', datatypes: ['xsd:string'] });
  await source.search('d', { signal, datatypes: [] });
  await source.search('d', { signal });
  await source.search('d');
  const sent = urls.map(url => new URL(url).searchParams);
  assert.equal(sent[0].get('datatype'), 'xsd:date,xsd:dateTime');
  assert.equal(sent[1].get('datatype'), 'xsd:string');
  assert.equal(sent[1].get('offset'), '25');
  for (const params of sent.slice(2)) assert.equal(params.has('datatype'), false);
  for (const params of sent) {
    assert.equal(params.get('resource_types'), 'value-constraint');
    assert.equal(params.get('publication_status'), 'bibo:published');
  }
});

test('the constraint filter reads the accessible category tree on demand and omits its internal root', async () => {
  const node = (id, name, children = []) => ({ '@id': id, 'schema:name': name, children });
  const tree = node('root', 'CEDAR', [node('lab', 'Laboratory', [node('samples', 'Specimens')])]);
  const source = valueConstraintSource(async (url, options) => {
    assert.equal(options.signal, signal);
    assert.equal(url, base + '/categories/tree');
    return { data: tree };
  }, base);
  assert.deepEqual(await source.categoryTree({ signal }), [
    { id: 'lab', name: 'Laboratory', children: [{ id: 'samples', name: 'Specimens', children: [] }] },
  ]);
  for (const invalid of [null, {}, node('root', 'Root', [null]), node('root', 'Root', [node('root', 'Duplicate')])]) {
    await assert.rejects(valueConstraintSource(backend(() => invalid).request, base).categoryTree({ signal }),
      { message: t('Error.InvalidCategories') });
  }
});

test('search combines categories and rule kinds with the name and compatible datatypes on every page', async () => {
  const { urls, request } = backend(() => ({ totalCount: 2, resources: [historyRow(v1, '1.0.0', 'bibo:published')] }));
  const source = valueConstraintSource(request, base);
  assert.deepEqual(source.ruleKinds, ['enumerated', 'branch', 'ontology', 'reference', 'intersection']);
  const ids = ['https://repo.example/categories/lab', 'https://repo.example/categories/specimen'];
  const filters = { signal, category: { ids, match: 'all' }, ruleKinds: ['branch', 'ontology'], datatypes: ['iri'] };
  const { nextCursor } = await source.search('cell', filters);
  await source.search('cell', { ...filters, cursor: nextCursor });
  for (const [index, url] of urls.entries()) {
    const params = new URL(url).searchParams;
    assert.equal(params.get('offset'), String(index));
    assert.equal(params.get('q'), 'cell');
    assert.equal(params.get('datatype'), 'iri');
    assert.equal(params.get('category_id'), ids.join(','));
    assert.equal(params.get('category_match'), 'all');
    assert.equal(params.get('rule_kind'), 'branch,ontology');
    assert.equal(params.get('publication_status'), 'bibo:published');
  }
  await source.search('', { signal, category: { ids, match: 'any' } });
  assert.equal(new URL(urls.at(-1)).searchParams.get('category_match'), 'any');
  await source.search('', { signal, category: { ids: ids.slice(0, 1) }, datatypes: ['xsd:int', 'xsd:decimal'] });
  const numeric = new URL(urls.at(-1)).searchParams;
  assert.equal(numeric.get('category_id'), ids[0]);
  assert.equal(numeric.has('category_match'), false);
  assert.equal(numeric.get('datatype'), 'xsd:int,xsd:decimal');
  assert.equal(numeric.has('rule_kind'), false);
  await source.search('', { signal });
  assert.equal(new URL(urls.at(-1)).searchParams.has('category_id'), false);
});

test("CEVCD's reference search asks the server for coded value constraints only", async () => {
  const { urls, request } = backend(() => ({ totalCount: 0, resources: [] }));
  await valueConstraintDesignerConfig(request, base, '').searchValueConstraints('dis');
  const params = new URL(urls[0]).searchParams;
  assert.equal(params.get('datatype'), 'iri');
  assert.equal(params.get('q'), 'dis');
  assert.equal(params.get('resource_types'), 'value-constraint');
});

test('canCreateDraft requires createDraft action on a published artifact and parentFolderId reads pathInfo', () => {
  const published = { '@id': v1, 'bibo:status': 'bibo:published' };
  const draft = { '@id': v2, 'bibo:status': 'bibo:draft' };
  assert.equal(canCreateDraft({ currentUserPermissions: { capabilities: ['readResource'], availableActions: ['createDraft'] } }, published), true);
  assert.equal(canCreateDraft({ currentUserPermissions: { capabilities: ['readResource'], availableActions: [] } }, published), false);
  assert.equal(canCreateDraft({ currentUserPermissions: { capabilities: ['readResource'] } }, published), false);
  assert.equal(canCreateDraft({ currentUserPermissions: { capabilities: ['readResource'], availableActions: ['createDraft'] } }, draft), false);
  assert.equal(
    parentFolderId({
      pathInfo: [
        { '@id': 'https://repo.example/folders/root' },
        { '@id': 'https://repo.example/folders/subfolder' },
        { '@id': v1 },
      ],
    }, v1),
    'https://repo.example/folders/subfolder',
  );
  assert.equal(parentFolderId({}, v1), null);
});
