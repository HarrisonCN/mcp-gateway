import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without types
import { evaluateReleaseEvidence } from '../scripts/release-gate.mjs';

const repo = 'HarrisonCN/sigilrail';
const sha = 'a'.repeat(40);
const scope = '/repos/' + repo;
const home = 'https://api.github.com' + scope;
const policy = { required: ['build'], conditional: ['lint'], informational: ['report'],
  evidence: { repositoryId: 91, branches: ['main'], actionsApp: { id: 15368, slug: 'github-actions', owner: 'github' },
    producers: [
      { id: 5, path: '.github/workflows/ci.yml', checks: ['build', 'lint'] },
      { id: 6, path: '.github/workflows/report.yml', informational: ['report'] },
    ] } };
const repository = { id: 91, full_name: repo };
type State = { status: string; conclusion: string | null };
const green = { status: 'completed', conclusion: 'success' };
const red = { status: 'completed', conclusion: 'failure' };
const running = { status: 'in_progress', conclusion: null };
const wf = (id = 10, extra = {}) => ({ ...green, id, run_number: id, run_attempt: 1, check_suite_id: id + 100,
  workflow_id: 5, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_sha: sha,
  repository, head_repository: repository, ...extra });
type Run = ReturnType<typeof wf>;
const record = (id: number, name: string, run: Run, state: State = green, runAttempt = run.run_attempt) => ({
  job: { ...state, id, name, head_sha: sha, run_id: run.id, run_attempt: runAttempt, check_run_url: home + '/check-runs/' + id },
  check: { ...state, id, name, head_sha: sha, check_suite: { id: run.check_suite_id },
    app: { id: 15368, slug: 'github-actions', owner: { login: 'github' } } },
});
type Record = ReturnType<typeof record>;
function verify(runs: Run[], records: Record[], edits: { checks?: unknown[]; ancestry?: object; paginate?: (field: string, page: number, values: unknown[]) => object | undefined } = {}) {
  const mock = (path: string) => {
    if (path === scope) return repository;
    const url = new URL('https://api.github.com' + path);
    if (url.pathname === scope + '/compare/' + sha + '...main') {
      return edits.ancestry ?? { status: 'identical', behind_by: 0, base_commit: { sha }, merge_base_commit: { sha } };
    }
    const page = Number(url.searchParams.get('page'));
    const output = (field: string, values: unknown[]) => edits.paginate?.(field, page, values) ??
      ({ total_count: values.length, [field]: values.slice((page - 1) * 100, page * 100) });
    if (url.pathname.endsWith('/check-runs')) {
      expect(url.searchParams.get('filter')).toBe('all');
      return output('check_runs', edits.checks ?? records.map(r => r.check));
    }
    if (url.pathname.endsWith('/actions/runs')) {
      expect(url.searchParams.get('head_sha')).toBe(sha);
      return output('workflow_runs', runs);
    }
    const match = /\/actions\/runs\/(\d+)\/jobs$/.exec(url.pathname);
    if (!match) throw new Error('Unanticipated API endpoint');
    expect(url.searchParams.get('filter')).toBe('all');
    return output('jobs', records.filter(r => r.job.run_id === Number(match[1])).map(r => r.job));
  };
  return evaluateReleaseEvidence(repo, sha, policy, mock);
}

describe('Phase XV release gate provenance', () => {
  it('accepts a pinned exact-SHA push workflow with a matching first-party check, and allows path-filtered absence', () => {
    const run = wf();
    const result = verify([run], [record(1000, 'build', run)]);
    expect(result).toMatchObject({ open: true, missing: [], problems: [], checks: [{ workflowId: 5, runId: 10, attempt: 1, checkId: 1000 }] });
  });

  it('never counts a same-name third-party or unrelated workflow success', () => {
    const run = wf(10, { workflow_id: 999, path: '.github/workflows/other.yml' });
    expect(verify([run], [record(1000, 'build', run)]))
      .toMatchObject({ open: false, missing: ['build'] });
    const check = { ...record(1001, 'build', run).check, app: { id: 7, slug: 'third-party', owner: { login: 'other' } } };
    expect(verify([], [], { checks: [check] })).toMatchObject({ open: false, missing: ['build'] });
  });

  it.each([{ event: 'workflow_dispatch' }, { event: 'pull_request' }, { head_branch: 'topic' },
    { head_repository: { id: 999 } }, { head_sha: 'b'.repeat(40) }])('refuses incorrect run sources: %j', (extra) => {
    const run = wf(10, extra);
    expect(verify([run], [record(1000, 'build', run)])).toMatchObject({ open: false, missing: ['build'] });
  });

  it('refuses mismatched check app, suite, SHA, job URL, workflow path, or attempt', () => {
    const run = wf(), base = record(1000, 'build', run);
    const cases = [
      { ...base, check: { ...base.check, app: { ...base.check.app, id: 1 } } },
      { ...base, check: { ...base.check, check_suite: { id: 77 } } },
      { ...base, check: { ...base.check, head_sha: 'b'.repeat(40) } },
      { ...base, job: { ...base.job, check_run_url: home + '/check-runs/777' } },
      { ...base, job: { ...base.job, run_attempt: 2 } },
      { ...base, job: { ...base.job, conclusion: 'failure' } },
    ];
    for (const bad of cases) expect(() => verify([run], [bad])).toThrow();
    expect(() => verify([{ ...run, path: '.github/workflows/not-ci.yml' }], [base])).toThrow('workflow run provenance');
  });

  it('selects by actual attempt, and refuses false green from a prior attempt', () => {
    const run = wf(10, { run_attempt: 2 });
    const old = record(1000, 'build', run, red, 1);
    const newBuild = record(1001, 'build', run, green, 2);
    expect(verify([run], [newBuild, old])).toMatchObject({ open: true, checks: [{ attempt: 2, checkId: 1001 }] });
    const newest = record(1002, 'build', run, red, 2);
    expect(verify([run], [record(1003, 'build', run, green, 1), newest]).open).toBe(false);
    expect(() => verify([run], [old])).toThrow('current attempt evidence');
    const pending = verify([{ ...run, ...running }], [old, record(1004, 'build', run, running, 2)]);
    expect(pending.open).toBe(false);
    expect(pending.pending).toContain('.github/workflows/ci.yml');
  });

  it('cannot suppress unrelated failures with a same-name success or the informational label alone', () => {
    const r = wf(), yes = record(1000, 'build', r);
    const other = { ...record(1001, 'build', r, red).check, check_suite: { id: 900 } };
    const fakeInfo = { ...other, id: 1002, name: 'report' };
    const report = wf(11, { workflow_id: 6, path: '.github/workflows/report.yml', event: 'workflow_dispatch' });
    const realInfo = record(1003, 'report', report, red);
    expect(verify([r, report], [yes, realInfo]).open).toBe(true);
    const problems = verify([r], [yes], { checks: [yes.check, other, fakeInfo] }).problems;
    expect(problems).toEqual(['unmatched check "build" concluded failure', 'unmatched check "report" concluded failure']);
  });

  it('refuses duplicate IDs and missing, capped or count-changing pages even with green jobs', () => {
    const r = wf(), yes = record(1000, 'build', r);
    const filler = Array.from({ length: 100 }, (_, i) => ({ ...yes.check, id: 2000 + i, name: 'external-' + i }));
    const checks = [yes.check, ...filler];
    expect(verify([r], [yes], { checks }).open).toBe(true);
    for (const pageTwo of [
      { total_count: 101, check_runs: [] },
      { total_count: 100, check_runs: [] },
      { total_count: 101, check_runs: [yes.check] },
    ]) expect(() => verify([r], [yes], { checks, paginate: (field, page) =>
      field === 'check_runs' && page === 2 ? pageTwo : undefined })).toThrow();
    expect(() => verify([r], [yes], { paginate: (field) =>
      field === 'workflow_runs' ? { total_count: 1001, workflow_runs: [] } : undefined })).toThrow('oversized');
    expect(() => verify([r], [yes], { paginate: (field) =>
      field === 'jobs' ? { total_count: 2, jobs: [yes.job] } : undefined })).toThrow('Incomplete jobs');
  });
  it('refuses a force-pushed-away release commit or evidence that changes during the read', () => {
    const run = wf(), yes = record(1000, 'build', run);
    expect(() => verify([run], [yes], { ancestry: { status: 'diverged', behind_by: 1 } })).toThrow('not reachable');
    let reads = 0;
    expect(() => verify([run], [yes], { paginate: (field) =>
      field === 'workflow_runs' && ++reads === 2 ? { total_count: 1, workflow_runs: [{ ...run, run_attempt: 2 }] }
        : undefined })).toThrow('changed during verification');
  });

});
