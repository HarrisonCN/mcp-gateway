#!/usr/bin/env node
/**
 * Release gate (13.4.0): refuse to publish unless the required checks on a commit are green.
 *
 *   node scripts/release-gate.mjs <sha> [--repo owner/name] [--wait <seconds>] [--interval <seconds>] [--json]
 *
 * Rules (scripts/required-checks.json, documented in docs/release-gates.md):
 *   - every `required` check run must exist on the commit and have concluded `success`;
 *   - a `conditional` check (path-filtered workflows) may be absent, but if it ran it must be `success` or `skipped`;
 *   - any other check run that concluded failure / cancelled / timed_out / action_required / stale fails the gate,
 *     except the `informational` ones (post-release jobs, Scorecard);
 *   - pending checks are waited for up to --wait seconds (default 0 = refuse while anything is pending).
 * Exit 0 = gate open, 1 = refused, 2 = usage / API error. Uses GITHUB_TOKEN / GH_TOKEN when set, else `curl`
 * with whatever credentials the environment injects.
 */
import { readFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const here = dirname(fileURLToPath(import.meta.url));
export const loadPolicy = (file = join(here, 'required-checks.json')) => JSON.parse(readFileSync(file, 'utf8'));

const BAD = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'stale', 'startup_failure']);

/**
 * Evaluate the gate for a list of check runs ({name, status, conclusion, started_at}). When the same check ran
 * several times (re-runs) the most recent run wins.
 */
export function evaluateGate(runs, policy) {
  const latest = new Map();
  for (const r of runs) {
    const prev = latest.get(r.name);
    if (!prev || String(r.started_at ?? r.completed_at ?? '') >= String(prev.started_at ?? prev.completed_at ?? '')) latest.set(r.name, r);
  }
  const problems = [];
  const pending = [];
  for (const name of policy.required) {
    const r = latest.get(name);
    if (!r) problems.push(`required check "${name}" has not run on this commit`);
    else if (r.status !== 'completed') pending.push(name);
    else if (r.conclusion !== 'success') problems.push(`required check "${name}" concluded ${r.conclusion}`);
  }
  for (const [name, r] of latest) {
    if (policy.required.includes(name) || policy.informational.includes(name)) continue;
    if (r.status !== 'completed') {
      pending.push(name);
      continue;
    }
    const ok = policy.conditional.includes(name) ? ['success', 'skipped', 'neutral'].includes(r.conclusion) : !BAD.has(r.conclusion);
    if (!ok) problems.push(`check "${name}" concluded ${r.conclusion}`);
  }
  return {
    open: problems.length === 0 && pending.length === 0,
    problems,
    pending,
    checks: [...latest.values()].map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion })),
  };
}

function api(path, timeoutMs = 16_000) {
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  // Do not expose credentials in argv, and keep curl configuration syntax and destinations fixed.
  requireEvidence(!token || /^[A-Za-z0-9_.-]+$/.test(token), 'Invalid GitHub token syntax');
  const args = ['--disable', '-sf', '--proto', '=https', '--connect-timeout', '9', '--max-time', String(timeoutMs / 1000),
    '-H', 'Accept: application/vnd.github+json', '-H', 'X-GitHub-Api-Version: 2022-11-28', '-H', 'Cache-Control: no-cache',
    ...(token ? ['--config', '-'] : []), 'https://api.github.com' + path];
  try {
    return JSON.parse(execFileSync('curl', args, { encoding: 'utf8', input: token ? 'header = "Authorization: Bearer ' + token + '"\\n' : undefined,
      timeout: timeoutMs + 100, maxBuffer: 8 << 20, stdio: ['pipe', 'pipe', 'pipe'] }));
  } catch {
    throw new Error('GitHub API request failed or exceeded its response budget: ' + path.split('?')[0]);
  }
}

/** Every check run of a commit (paged). */
export function checkRuns(repo, sha, get = api) {
  const out = [];
  for (let page = 1; page < 20; page++) {
    const r = get(`/repos/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`);
    out.push(...r.check_runs);
    if (r.check_runs.length < 100) break;
  }
  return out;
}

const PAGE = 100;
const MAX_PAGES = 10;
const MAX_PRODUCER_RUNS = 32;
const MAX_ATTEMPTS = 16;
const FULL_SHA = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i;
const STATUSES = new Set(['queued', 'in_progress', 'completed', 'requested', 'waiting', 'pending']);
const CONCLUSIONS = new Set(['success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required', 'stale', 'startup_failure']);
const positiveId = (id) => Number.isSafeInteger(id) && id > 0;
const validStatus = (item) => STATUSES.has(item?.status) &&
  (item.status === 'completed' ? CONCLUSIONS.has(item.conclusion) : item.conclusion == null);
const requireEvidence = (condition, message) => { if (!condition) throw new Error(message); };

function allPages(get, path, field) {
  const values = [];
  const ids = new Set();
  let total;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const response = get(path + (path.includes('?') ? '&' : '?') + 'per_page=' + PAGE + '&page=' + page);
    const count = response?.total_count, records = response?.[field];
    requireEvidence(Number.isSafeInteger(count) && count >= 0 && count <= PAGE * MAX_PAGES &&
      (total === undefined || total === count) && Array.isArray(records), 'Missing, changed or oversized ' + field + ' inventory');
    total = count;
    requireEvidence(records.length === Math.min(PAGE, total - values.length), 'Incomplete ' + field + ' pagination');
    for (const record of records) {
      requireEvidence(positiveId(record?.id) && !ids.has(record.id), 'Invalid or repeated ' + field + ' identity');
      ids.add(record.id);
      values.push(record);
    }
    if (values.length === total) return values;
  }
  throw new Error('Incomplete ' + field + ' inventory');
}

function evidencePolicy(policy) {
  const e = policy?.evidence;
  requireEvidence(positiveId(e?.repositoryId) && positiveId(e?.actionsApp?.id) && e?.actionsApp?.slug === 'github-actions' &&
    e?.actionsApp?.owner === 'github' && Array.isArray(e.branches) && e.branches.includes('main') &&
    Array.isArray(e.producers), 'Invalid release evidence policy');
  const required = new Set(policy.required), conditional = new Set(policy.conditional), informational = new Set(policy.informational);
  const known = new Map(), info = new Map(), producers = new Map();
  for (const producer of e.producers) {
    requireEvidence(positiveId(producer.id) && !producers.has(producer.id) &&
      /^\.github\/workflows\/[a-z0-9_-]+\.ya?ml$/i.test(producer.path), 'Invalid workflow producer in release policy');
    producers.set(producer.id, producer);
    for (const name of producer.checks ?? []) {
      requireEvidence((required.has(name) || conditional.has(name)) && !known.has(name), 'Invalid check producer in release policy');
      known.set(name, producer.id);
    }
    for (const name of producer.informational ?? []) {
      requireEvidence(informational.has(name) && !info.has(name), 'Invalid informational producer in release policy');
      info.set(name, producer.id);
    }
  }
  requireEvidence(known.size === required.size + conditional.size && info.size === informational.size,
    'Unmapped release policy check');
  return { ...e, required, conditional, known, info, producers };
}

/**
 * Evaluate actual release evidence. Success requires matching Actions jobs and check runs from the pinned
 * repository/workflow/app on the exact SHA. Unrelated failures still block, but cannot provide any required success.
 */
export function evaluateReleaseEvidence(repo, sha, policy, get = api) {
  requireEvidence(REPOSITORY.test(repo) && FULL_SHA.test(sha), 'Release evidence needs a full SHA and a valid repository');
  const e = evidencePolicy(policy);
  const prefix = '/repos/' + repo;
  const repository = get(prefix);
  requireEvidence(repository?.id === e.repositoryId && repository?.full_name?.toLowerCase() === repo.toLowerCase(),
    'Unexpected release repository identity');
  const rawChecks = allPages(get, prefix + '/commits/' + sha + '/check-runs?filter=all', 'check_runs');
  const byId = new Map();
  for (const check of rawChecks) {
    requireEvidence(check.head_sha === sha && typeof check.name === 'string' && check.name.length > 0 &&
      check.name.length <= 255 && !/[\u0000-\u001f\u007f]/.test(check.name) && validStatus(check), 'Invalid commit check run');
    byId.set(check.id, check);
  }
  const workflows = allPages(get, prefix + '/actions/runs?head_sha=' + sha, 'workflow_runs');
  const producerRuns = workflows.filter((r) => e.producers.has(r.workflow_id) && r.head_sha === sha
    && r.repository?.id === e.repositoryId && r.head_repository?.id === e.repositoryId);
  requireEvidence(producerRuns.length <= MAX_PRODUCER_RUNS, 'Release workflow run budget exceeded');

  const correlated = new Set(), latest = new Map(), latestWorkflow = new Map();
  const newer = (a, b) => !b || a.runNumber > b.runNumber || (a.runNumber === b.runNumber && a.attempt > b.attempt);
  const recordedSuites = new Set(), runNumbers = new Set(), explainedByReport = new Set();
  for (const run of producerRuns) {
    const producer = e.producers.get(run.workflow_id);
    requireEvidence(run.path === producer.path && positiveId(run.run_number) && positiveId(run.check_suite_id)
      && !recordedSuites.has(run.check_suite_id) && positiveId(run.run_attempt) && run.run_attempt <= MAX_ATTEMPTS && validStatus(run),
    'Invalid release workflow run provenance');
    recordedSuites.add(run.check_suite_id);
    const runNumberKey = JSON.stringify([run.workflow_id, run.run_number]);
    requireEvidence(!runNumbers.has(runNumberKey), 'Ambiguous workflow run number');
    runNumbers.add(runNumberKey);
    const gate = run.event === 'push' && e.branches.includes(run.head_branch);
    // Exempt only informational jobs from their approved source, even on release/workflow_dispatch.
    const informationOnly = !gate && (producer.informational?.length ?? 0) > 0;
    if (!gate && !informationOnly) continue;
    const runNumber = run.run_number, attempt = run.run_attempt;
    const versioned = { runNumber, attempt };
    if (gate && producer.checks?.length && newer(versioned, latestWorkflow.get(run.workflow_id))) {
      latestWorkflow.set(run.workflow_id, { ...versioned, id: run.id, status: run.status, conclusion: run.conclusion, path: run.path });
    }
    const jobs = allPages(get, prefix + '/actions/runs/' + run.id + '/jobs?filter=all', 'jobs');
    const slots = new Set(), latestJobsInRun = new Map();
    let seenCurrent = false;
    for (const job of jobs) {
      const expectedUrl = 'https://api.github.com' + prefix + '/check-runs/' + job.id;
      const check = byId.get(job.id);
      requireEvidence(job.run_id === run.id && job.head_sha === sha && positiveId(job.run_attempt) && job.run_attempt <= attempt
        && typeof job.check_run_url === 'string' && job.check_run_url.toLowerCase() === expectedUrl.toLowerCase()
        && !slots.has(JSON.stringify([job.run_attempt, job.name])) && validStatus(job) && check &&
        check.name === job.name && check.status === job.status && check.conclusion === job.conclusion &&
        check.check_suite?.id === run.check_suite_id && check.app?.id === e.actionsApp.id &&
        check.app?.slug === e.actionsApp.slug && check.app?.owner?.login === e.actionsApp.owner && !correlated.has(job.id),
      'Check run does not match the pinned workflow job evidence');
      slots.add(JSON.stringify([job.run_attempt, job.name]));
      seenCurrent ||= job.run_attempt === attempt;
      const isInfo = e.info.get(check.name) === run.workflow_id;
      // Do not collapse unrelated checks by name: a third-party success cannot mask another producer's result.
      if (!gate && !isInfo) continue;
      correlated.add(job.id);
      const latestInRun = latestJobsInRun.get(check.name);
      if (!latestInRun || job.run_attempt > latestInRun.attempt) {
        latestJobsInRun.set(check.name, { attempt: job.run_attempt, conclusion: job.conclusion, isInfo });
      }
      if (isInfo) continue;
      const key = JSON.stringify([run.workflow_id, check.name]);
      const entry = { ...versioned, attempt: job.run_attempt, runId: run.id, checkId: check.id, workflowId: run.workflow_id,
        branch: run.head_branch, name: check.name, status: check.status, conclusion: check.conclusion };
      const previous = latest.get(key);
      requireEvidence(!previous || entry.runNumber !== previous.runNumber || entry.attempt !== previous.attempt,
        'Ambiguous release job attempt');
      if (newer(entry, previous)) latest.set(key, entry);
    }
    const failures = [...latestJobsInRun.values()].filter((job) => BAD.has(job.conclusion));
    if (run.conclusion === 'failure' && failures.length && failures.every((job) => job.isInfo)) explainedByReport.add(run.id);
    // A rerun may inherit unaffected jobs, but a completed attempt must have actual job evidence of its own.
    if (gate && producer.checks?.length && run.status === 'completed'
      && !['skipped', 'neutral'].includes(run.conclusion)) {
      requireEvidence(seenCurrent, 'Completed workflow is missing its current attempt evidence');
    }
  }

  const problems = [], pending = [], missing = [], checks = [], branches = new Set();
  for (const name of e.required) {
    const source = e.known.get(name);
    const run = latestWorkflow.get(source);
    if (!run) { missing.push(name); continue; }
    const job = latest.get(JSON.stringify([source, name]));
    if (run.status !== 'completed') { pending.push(name); continue; }
    // Do not borrow success from a different workflow run. A partial rerun can inherit its own earlier job attempt.
    if (!job || job.runId !== run.id) { missing.push(name); continue; }
    checks.push(job);
    if (job.status !== 'completed') pending.push(name);
    else if (job.conclusion !== 'success') problems.push('required check "' + name + '" concluded ' + job.conclusion);
    else branches.add(job.branch);
  }
  for (const run of latestWorkflow.values()) {
    if (run.status !== 'completed') pending.push(run.path);
    else if (BAD.has(run.conclusion) && !explainedByReport.has(run.id)) {
      problems.push('pinned workflow "' + run.path + '" concluded ' + run.conclusion);
    }
  }
  for (const job of latest.values()) {
    if (e.required.has(job.name) && e.known.get(job.name) === job.workflowId) continue;
    checks.push(job);
    if (job.status !== 'completed') pending.push(job.name);
    else {
      const allowed = e.conditional.has(job.name) && e.known.get(job.name) === job.workflowId
        ? ['success', 'skipped', 'neutral'].includes(job.conclusion) : !BAD.has(job.conclusion);
      if (!allowed) problems.push('check "' + job.name + '" concluded ' + job.conclusion);
    }
  }
  for (const check of rawChecks) {
    if (correlated.has(check.id)) continue;
    checks.push({ name: check.name, status: check.status, conclusion: check.conclusion, checkId: check.id });
    if (check.status !== 'completed') pending.push(check.name);
    else if (BAD.has(check.conclusion)) problems.push('unmatched check "' + check.name + '" concluded ' + check.conclusion);
  }
  const open = problems.length === 0 && pending.length === 0 && missing.length === 0;
  if (open) {
    requireEvidence(branches.size === 1, 'Required checks do not share one authorized release branch');
    const [branch] = branches;
    const ancestry = get(prefix + '/compare/' + sha + '...' + encodeURIComponent(branch) + '?per_page=1');
    requireEvidence(['ahead', 'identical'].includes(ancestry?.status) && ancestry.behind_by === 0 &&
      ancestry.base_commit?.sha === sha && ancestry.merge_base_commit?.sha === sha,
    'Commit is not reachable from the verified release branch');
    // When about to authorize, detect a rerun or newly arrived failure during the multi-request read.
    const rechecks = allPages(get, prefix + '/commits/' + sha + '/check-runs?filter=all', 'check_runs');
    const reruns = allPages(get, prefix + '/actions/runs?head_sha=' + sha, 'workflow_runs');
    const rows = (items, projection) => JSON.stringify(items.map(projection).sort((a, b) => a[0] - b[0]));
    const summarizeCheck = (c) => [c.id, c.head_sha, c.name, c.status, c.conclusion, c.check_suite?.id,
      c.app?.id, c.app?.slug, c.app?.owner?.login];
    const summarizeRun = (r) => [r.id, r.head_sha, r.head_branch, r.event, r.workflow_id, r.run_number, r.run_attempt,
      r.check_suite_id, r.path, r.status, r.conclusion, r.repository?.id, r.head_repository?.id];
    requireEvidence(rows(rawChecks, summarizeCheck) === rows(rechecks, summarizeCheck)
      && rows(workflows, summarizeRun) === rows(reruns, summarizeRun), 'Release evidence changed during verification');
  }
  return { open, problems, pending: [...new Set(pending)], missing, checks };
}

function options(argv) {
  const opts = { repo: 'HarrisonCN/sigilrail', wait: 0, interval: 30, json: false };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (value === '--json' && !seen.has(value)) { opts.json = true; seen.add(value); continue; }
    if (['--repo', '--wait', '--interval'].includes(value) && !seen.has(value) && i + 1 < argv.length) {
      const arg = argv[++i], field = value.slice(2);
      if (field === 'repo' && REPOSITORY.test(arg)) opts.repo = arg;
      else if (field !== 'repo' && /^\d{1,4}$/.test(arg) && Number(arg) <= (field === 'wait' ? 2400 : 120)
        && (field !== 'interval' || Number(arg) >= 1)) opts[field] = Number(arg);
      else return undefined;
      seen.add(value);
      continue;
    }
    if (FULL_SHA.test(value) && opts.sha === undefined) { opts.sha = value; continue; }
    return undefined;
  }
  return opts.sha ? opts : undefined;
}

async function main() {
  const opts = options(process.argv.slice(2));
  if (!opts) {
    console.error('usage: release-gate.mjs <full sha> [--repo owner/name] [--wait 0..2400] [--interval 1..120] [--json]');
    process.exit(2);
  }
  const policy = loadPolicy();
  const deadline = performance.now() + opts.wait * 1000;
  // --wait controls polling time; a final bounded read can finish after the polling deadline.
  for (;;) {
    let result;
    try {
      const readDeadline = performance.now() + 90_000;
      result = evaluateReleaseEvidence(opts.repo, opts.sha, policy, path => {
        const remaining = readDeadline - performance.now();
        if (remaining < 100) throw new Error('Release evidence read deadline exceeded');
        return api(path, Math.min(16_000, remaining));
      });
    } catch (e) {
      console.error('release-gate: cannot verify check provenance: ' + e.message);
      process.exit(2);
    }
    const waitRemaining = deadline - performance.now();
    if (result.open || result.problems.length || waitRemaining <= 0) {
      if (opts.json) console.log(JSON.stringify({ sha: opts.sha, ...result }, null, 2));
      else {
        for (const p of result.problems) console.error('✗ ' + p);
        for (const name of result.missing) console.error('✗ no trusted check "' + name + '" on this commit');
        for (const p of result.pending) console.error('… ' + p + ' still running');
        console.log(result.open ? 'release-gate: OPEN — verified ' + policy.required.length + ' required checks on ' + opts.sha
          : 'release-gate: REFUSED for ' + opts.sha);
      }
      process.exit(result.open ? 0 : 1);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(waitRemaining, opts.interval * 1000)));
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
