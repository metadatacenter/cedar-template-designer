import assert from 'node:assert/strict';
import test from 'node:test';
import { performanceBaseline } from '../scripts/performance-baseline.mjs';

const requested = 'a'.repeat(40), nearest = 'b'.repeat(40), older = 'c'.repeat(40), unrelated = 'd'.repeat(40);
const failed = { id: 12, conclusion: 'failure', html_url: 'https://github.com/example/host/actions/runs/12' };
const success = ref => ({ conclusion: 'success', head_sha: ref, html_url: `https://github.com/example/host/actions/runs/${ref}` });
function select(responses, overrides = {}) {
  return performanceBaseline({ requested, repository: 'example/host', branch: 'develop', ancestors: [requested, nearest, older],
    readJson: async path => {
      assert.match(path, /^\/repos\/example\/host\/actions\//);
      assert.ok(responses.length, `Unexpected request: ${path}`);
      return responses.shift();
    }, ...overrides });
}

test('a passing requested baseline, including a passing rerun, remains the comparison', async () => {
  const result = await select([{ workflow_runs: [failed, success(requested)] }]);
  assert.equal(result.ref, requested);
  assert.equal(result.fallback, false);
});

for (const runs of [[], [{ conclusion: null }]]) {
  test(`missing or unfinished baseline CI is not an excuse to replace it: ${JSON.stringify(runs)}`, async () => {
    assert.equal((await select([{ workflow_runs: runs }])).ref, requested);
  });
}

test('browser or performance failures do not replace a baseline whose package built', async () => {
  const result = await select([{ workflow_runs: [failed] }, { jobs: [{ name: 'package', conclusion: 'success' }, { name: 'performance', conclusion: 'failure' }] }]);
  assert.equal(result.ref, requested);
});

test('an unbuildable host uses the nearest passing ancestor, not a newer unrelated run', async () => {
  const result = await select([{ workflow_runs: [failed] }, { jobs: [{ name: 'package', conclusion: 'failure' }] },
    { workflow_runs: [success(unrelated), success(older), success(nearest)] }]);
  assert.deepEqual(result, { ref: nearest, requested, fallback: true, failedRun: failed.html_url, passingRun: success(nearest).html_url });
});

test('no passing ancestor fails rather than skipping measurement or using an unrelated branch', async () => {
  await assert.rejects(select([{ workflow_runs: [failed] }, { jobs: [{ name: 'package', conclusion: 'failure' }] },
    { workflow_runs: [success(unrelated)] }]), /No passing ancestor/);
});

test('GitHub lookup failures remain failures', async () => {
  await assert.rejects(select([], { readJson: async () => { throw new Error('unavailable'); } }), /unavailable/);
});

test('invalid baseline revisions are refused before any lookup', async () => {
  await assert.rejects(select([], { requested: '--all' }), /full performance baseline commit/);
});
