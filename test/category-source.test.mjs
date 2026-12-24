// The host's categories of the open artifact, which CED and CEVCD list and change in their Categories
// tab. The tab offers what `available` holds and removes what `removable` allows, so both must follow
// the rights the server states, for the artifact and for each category.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BackendError, categorySource, useDeploymentApi } from '../app/scripts/host-core.mjs';
import { t } from '../app/scripts/i18n.mjs';

const base = 'https://resource.example';
useDeploymentApi(base);
const UUID = '11111111-1111-4111-8111-111111111111';
const ARTIFACT = `https://repo.example/templates/${UUID}`;
const category = (name, capabilities = [], children = []) => ({
  '@id': `c:${name}`, 'schema:name': name, children, currentUserPermissions: { capabilities },
});
const USE = ['readCategory', 'attachCategory', 'detachCategory'];
const tree = () => category('CEDAR', ['readCategory'], [
  category('Studies', ['readCategory'], [category('Trial 10', USE), category('Trial 2', USE), category('Closed', ['readCategory'])]),
]);
const path = (...names) => names.map(name => ({ '@id': `c:${name}`, 'schema:name': name }));

/** A server keeping one artifact's categories. */
function server({ capabilities = ['updateResource'], has = ['Trial 10', 'Closed'], root = tree(), fail } = {}) {
  const calls = [], tags = new Set(has);
  const request = async (url, { method = 'GET', body, signal } = {}) => {
    calls.push({ method, url, body, signal });
    const failure = fail?.(method, url);
    if (failure) throw failure;
    if (url === `${base}/categories/tree`) return { data: root };
    if (url === `${base}/templates/${UUID}/report`) {
      return { data: { currentUserPermissions: { capabilities }, categories: [...tags].map(name => path('CEDAR', 'Studies', name)) } };
    }
    const [name] = body.categoryIds.map(id => id.slice(2));
    if (url.endsWith('/command/attach-categories')) tags.add(name); else tags.delete(name);
    return { data: { categories: [] } };
  };
  return { calls, request };
}
const source = (backend, stored = () => ARTIFACT) =>
  categorySource(backend.request, base, { collection: 'templates', stored, language: 'en' });

test('lists the categories the artifact has and those the user may add, by path and in name order', async () => {
  const backend = server({ has: ['Trial 10', 'Closed'] });
  const { signal } = new AbortController();
  assert.deepEqual(await source(backend).load(ARTIFACT, { signal }), {
    attached: [
      { id: 'c:Closed', label: 'Studies / Closed', removable: false },
      { id: 'c:Trial 10', label: 'Studies / Trial 10', removable: true },
    ],
    available: [{ id: 'c:Trial 2', label: 'Studies / Trial 2' }],
    editable: true,
  });
  assert.ok(backend.calls.every(call => call.signal === signal));
  assert.deepEqual((await source(server({ has: [] })).load(ARTIFACT)).available.map(({ label }) => label),
    ['Studies / Trial 2', 'Studies / Trial 10']);
});

test('offers nothing to someone who may use a category but not edit the artifact', async () => {
  const state = await source(server({ capabilities: ['readResource'] })).load(ARTIFACT);
  assert.equal(state.editable, false);
  assert.deepEqual(state.available, []);
  assert.ok(state.attached.length && state.attached.every(({ removable }) => !removable));
});

test('answers null and asks the server nothing before the first save', async () => {
  const backend = server();
  let id = null;
  const categories = source(backend, () => id);
  assert.equal(await categories.load('minted-by-the-designer'), null);
  assert.equal(backend.calls.length, 0);
  id = ARTIFACT;
  assert.equal((await categories.load('minted-by-the-designer')).editable, true);
});

test('a change names the stored artifact and answers with its report as read after the change', async () => {
  const backend = server({ has: [] });
  const added = await source(backend).add(ARTIFACT, 'c:Trial 2');
  assert.deepEqual(added.attached.map(({ id }) => id), ['c:Trial 2']);
  const removed = await source(backend).remove(ARTIFACT, 'c:Trial 2');
  assert.deepEqual(removed.attached, []);
  assert.deepEqual(backend.calls.filter(({ method }) => method === 'POST').map(({ url, body }) => [url, body]), [
    [`${base}/command/attach-categories`, { artifactId: ARTIFACT, categoryIds: ['c:Trial 2'] }],
    [`${base}/command/detach-categories`, { artifactId: ARTIFACT, categoryIds: ['c:Trial 2'] }],
  ]);
});

test('a failure speaks of the category or of the server, never of a save', async () => {
  const refusal = status => server({ fail: method => method === 'POST' && new BackendError(status, status === 500 ? { message: 'Broken.' } : null) });
  await assert.rejects(source(refusal(403)).add(ARTIFACT, 'c:Trial 2'), { message: t('Error.ForbiddenCategory') });
  await assert.rejects(source(refusal(0)).add(ARTIFACT, 'c:Trial 2'), { message: t('Error.Unreachable') });
  await assert.rejects(source(refusal(401)).remove(ARTIFACT, 'c:Trial 2'), { message: t('Error.SessionEnded') });
  await assert.rejects(source(refusal(500)).remove(ARTIFACT, 'c:Trial 2'),
    { message: t('Error.RequestFailed', { status: 500, detail: 'Broken.' }) });
  const aborted = Object.assign(new Error('aborted'), { name: 'AbortError' });
  await assert.rejects(source(server({ fail: () => aborted })).load(ARTIFACT), error => error === aborted);
});

test('an incomplete answer is refused rather than shown as no categories', async () => {
  const twice = category('CEDAR', [], [category('Same', USE), category('Same', USE)]);
  for (const root of [null, {}, category(' '), { ...tree(), children: null }, category('CEDAR', [], [null]), twice,
    { ...tree(), currentUserPermissions: undefined }]) {
    await assert.rejects(source(server({ root })).load(ARTIFACT), { message: t('Error.InvalidCategories') });
  }
  const broken = server();
  const request = async (url, options) => url.endsWith('/report') ? { data: { categories: [[]] } } : broken.request(url, options);
  await assert.rejects(source({ request }).load(ARTIFACT), { message: t('Error.InvalidCategories') });
});


test('excludes ancestors of attached categories from available while keeping descendants selectable', async () => {
  const nested = category('CEDAR', ['readCategory'], [
    category('Studies', USE, [category('Trial 10', USE), category('Trial 2', USE)]),
  ]);
  const backend = server({ has: ['Trial 10'], root: nested });
  const withLeaf = await source(backend).load(ARTIFACT);
  assert.deepEqual(
    withLeaf.available.map(({ label }) => label),
    ['Studies / Trial 2'],
    'Studies is an ancestor of attached Studies / Trial 10 and must not be offered',
  );

  // When Studies itself is attached, its descendants stay offered so attaching one can replace it.
  const parentCalls = [];
  const parentRequest = async (url) => {
    parentCalls.push(url);
    if (url === `${base}/categories/tree`) return { data: nested };
    return { data: { currentUserPermissions: { capabilities: ['updateResource'] }, categories: [path('CEDAR', 'Studies')] } };
  };
  const withParent = await source({ request: parentRequest }).load(ARTIFACT);
  assert.deepEqual(
    withParent.available.map(({ label }) => label),
    ['Studies / Trial 2', 'Studies / Trial 10'],
  );
});
