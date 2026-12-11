import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Keep the requested comparison unless CI proves that its host could not be assembled. */
export async function performanceBaseline({ requested, repository, branch, ancestors, readJson }) {
  if (!/^[a-f0-9]{40}$/.test(requested ?? '')) throw new Error('A full performance baseline commit is required.');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '')) throw new Error('A GitHub owner/repository is required.');
  const endpoint = `/repos/${repository}/actions/workflows/ci.yml/runs`;
  const query = new URLSearchParams({ head_sha: requested, event: 'push', per_page: '100' });
  const { workflow_runs: runs } = await readJson(`${endpoint}?${query}`);
  const unchanged = { ref: requested, requested, fallback: false };
  // A passing rerun establishes that the original baseline can be used. Missing or still-running
  // evidence also leaves it unchanged, so the existing build/measurement gate decides its outcome.
  if (runs.some(run => run.conclusion === 'success')) return unchanged;
  const latest = runs[0];
  if (latest?.conclusion !== 'failure') return unchanged;
  const { jobs } = await readJson(`/repos/${repository}/actions/runs/${latest.id}/jobs?per_page=100`);
  if (!jobs.some(job => job.name === 'package' && job.conclusion === 'failure')) return unchanged;

  const successfulQuery = new URLSearchParams({ branch, event: 'push', status: 'success', per_page: '100' });
  const { workflow_runs: successful } = await readJson(`${endpoint}?${successfulQuery}`);
  const passing = new Map(successful.filter(run => run.conclusion === 'success').map(run => [run.head_sha, run]));
  const selected = ancestors.find(ref => ref !== requested && passing.has(ref));
  if (!selected) throw new Error(`No passing ancestor is available for unbuildable performance baseline ${requested}.`);
  return { ref: selected, requested, fallback: true, failedRun: latest.html_url, passingRun: passing.get(selected).html_url };
}

async function main() {
  const requested = process.env.BASELINE_REF;
  if (!/^[a-f0-9]{40}$/.test(requested ?? '')) throw new Error('A full performance baseline commit is required.');
  const ancestors = execFileSync('git', ['rev-list', '--first-parent', requested], { encoding: 'utf8' }).trim().split('\n');
  const result = await performanceBaseline({
    requested,
    repository: process.env.GITHUB_REPOSITORY,
    branch: process.env.BASELINE_BRANCH,
    ancestors,
    readJson: async path => {
      const response = await fetch(`https://api.github.com${path}`, { headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
        'X-GitHub-Api-Version': '2022-11-28',
      } });
      if (!response.ok) throw new Error(`Cannot inspect performance baseline CI: GitHub returned ${response.status}.`);
      return response.json();
    },
  });
  appendFileSync(process.env.GITHUB_OUTPUT, `ref=${result.ref}\n`);
  const message = result.fallback
    ? `Requested baseline ${result.requested} could not assemble its host (${result.failedRun}). Comparing with nearest passing ancestor ${result.ref} (${result.passingRun}); candidate and fixed-reference gates remain unchanged.`
    : `Performance comparison uses requested baseline ${result.ref}.`;
  console.log(result.fallback ? `::notice::${message}` : message);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
