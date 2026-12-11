import {acceptPayload} from './helpers/validation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {parseJson, canonicalJson, JsonSourcePolicy} from '../app/scripts/json-policy.mjs';
import {createBackend} from '../app/scripts/host-core.mjs';
import {applyAuthorChanges, sameJson} from '../app/scripts/author-changes.mjs';
import {authoredKey, updateOutcome} from '../app/scripts/save-recovery.mjs';
import {DesignerCoordinator} from '../app/scripts/host-state.mjs';
import {DesignerDraftStore, draftScope} from '../app/scripts/host-draft.mjs';
const source = '{"@id":"item","N":9007199254740993,"D":0.10000000000000001}';
test('HTTP responses and subsequent writes retain exact numeric tokens', async () => {
  const calls = [];
  const request = createBackend({refreshToken: (_time, ok) => ok(), getToken: () => 'test'}, 'session',
    async (_url, options) => { calls.push(options); return new Response(source); });
  const {data} = await request('https://resource.example/item');
  await request('https://resource.example/item', {method: 'PUT', body: data});
  assert.equal(calls[1].body, source);
});
test('merge, recovery and comparison preserve numeric atoms without treating them as properties', () => {
  const data = parseJson(source), state = new DesignerCoordinator(acceptPayload);
  state.loaded({artifact: data, etag: '"1"', writable: true});
  const scope = draftScope('api', 'user', {collection: 'templates', id: 'item'}, '');
  const memory = new Map();
  const store = new DesignerDraftStore(scope, {getItem: k => memory.get(k), setItem: (k,v) => memory.set(k,v)});
  const component = {captureDraft: () => ({format: 'cedar-designer-draft', version: 1, state: '{}'})};
  store.write(store.capture(component, state));
  assert.equal(JsonSourcePolicy.stringify(store.read().coordinator.stored), source);
  assert.equal(JsonSourcePolicy.stringify(applyAuthorChanges(data, data, {...data, name: 'mine'})), source.slice(0,-1) + ',"name":"mine"}');
  assert.equal(authoredKey(data), authoredKey({...data, 'pav:lastUpdatedOn': 'now'}));
  assert.notEqual(canonicalJson(data), canonicalJson(JSON.parse(source)));
  const pending = {opened: data, submitted: data, etag: '"1"'};
  assert.equal(updateOutcome(pending, {data: JsonSourcePolicy.clone(data), etag: '"2"'}), 'saved');
  assert.equal(updateOutcome(pending, {data: JSON.parse(source), etag: '"2"'}), 'changed');
});
test('generic JSON parsing requires exactly one value and preserves decoded key identity', () => {
  for (const value of [[], null, 'text', true, 2]) assert.deepEqual(parseJson(JSON.stringify(value)), value);
  for (const value of ['1,"extra":2', '{"a":1,"\\u0061":2}', '{} {}', '[1,]']) assert.throws(() => parseJson(value));
  assert.notEqual(canonicalJson({'é': 1}), canonicalJson({'é': 1}));
});
test('sameJson agrees with canonicalJson across key order, undefined slots, -0, and exact decimals', () => {
  const exact = parseJson('{"n":9007199254740993}').n;
  const pairs = [
    [{b: 2, a: 1}, {a: 1, b: 2}],
    [{a: 1, b: undefined}, {a: 1}],
    [[1, undefined, 2], [1, null, 2]],
    [{z: -0}, {z: 0}],
    [{n: exact}, {n: parseJson('{"n":9007199254740993}').n}],
    [{n: exact}, {n: 9007199254740992}],
    [{a: [1, 2]}, {a: [1, 3]}],
    [{a: 1}, {a: 1, b: 2}],
  ];
  for (const [left, right] of pairs) {
    assert.equal(sameJson(left, right), canonicalJson(left) === canonicalJson(right));
  }
});
test('sameJson and canonicalJson reject non-finite numbers, cycles, excessive nesting, non-plain objects, and toJSON', () => {
  assert.throws(() => canonicalJson(Number.NaN));
  assert.throws(() => sameJson(Number.NaN, Number.NaN));
  assert.throws(() => sameJson(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY));
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalJson(cyclic), TypeError);
  let deep = {};
  let cursor = deep;
  for (let i = 0; i < 1005; i++) {
    cursor.next = {};
    cursor = cursor.next;
  }
  assert.throws(() => canonicalJson(deep), TypeError);
  assert.throws(() => canonicalJson(new Date()), TypeError);
  assert.throws(() => canonicalJson({toJSON: () => 'custom'}), TypeError);
});
