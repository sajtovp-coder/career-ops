import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DiagnosticTimeoutError,
  MAX_HTTP_REQUESTS,
  MAX_JOBS_PROCESSED,
  RequestBudgetExceededError,
  applyProviderSalaryMarker,
  evaluateSalaryChecks,
  findPortalEntry,
  localParserRefusal,
  proxyEnvironmentRefusal,
  runWithDiagnosticTimeout,
  withRequestBudget,
} from '../diagnose-providers.mjs';
import { currentAbortSignal } from '../providers/_connection-scope.mjs';
import { fetchTextWithRetry } from '../providers/_http.mjs';
import { publishedSalaryGate, publishedSalaryRejectionReason, requirePublishedSalary } from '../scan.mjs';
import * as sharedSalary from '../lib/published-salary.mjs';

const SCRIPT_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'diagnose-providers.mjs');

function cleanEnv() {
  const env = { ...process.env };
  delete env.CAREER_OPS_TRUST_PROXY_EGRESS;
  delete env.NODE_USE_ENV_PROXY;
  const nodeOptions = String(env.NODE_OPTIONS || '')
    .replace(/(?:^|\s)--use-env-proxy(?=\s|$)/g, '')
    .trim();
  if (nodeOptions) env.NODE_OPTIONS = nodeOptions;
  else delete env.NODE_OPTIONS;
  return env;
}

test('scan.mjs re-exports the shared salary functions unchanged', () => {
  assert.equal(publishedSalaryRejectionReason, sharedSalary.publishedSalaryRejectionReason);
  assert.equal(requirePublishedSalary, sharedSalary.requirePublishedSalary);
  assert.equal(publishedSalaryGate, sharedSalary.publishedSalaryGate);
  assert.equal(sharedSalary.publishedSalaryRejectionReason({ min: 1, max: 2 }), null);
  assert.equal(sharedSalary.publishedSalaryGate([{
    url: 'https://jobs.example.test/1',
    salary: { min: 90000, max: 110000, currency: 'EUR', period: 'year', providerField: true },
  }], true, { trustStructuredSalary: true }).accepted.length, 1);
});

test('provider salary marker matches scan.mjs and does not mutate input', () => {
  const originalSalary = { min: 1, max: 2, currency: 'EUR' };
  const input = [
    null,
    { title: 'No salary', salary: null },
    { title: 'Missing salary' },
    { title: 'String', salary: '$55/hour' },
    { title: 'Object', salary: originalSalary },
  ];
  const marked = applyProviderSalaryMarker(input);
  assert.equal(marked[0], null);
  assert.equal(marked[1].salary, null);
  assert.equal('salary' in marked[2], false);
  assert.equal(marked[3].salary, '$55/hour');
  assert.deepEqual(marked[4].salary, { min: 1, max: 2, currency: 'EUR', providerField: true });
  assert.equal(Object.hasOwn(originalSalary, 'providerField'), false);
});

test('evaluateSalaryChecks replays the scanner single salary check for the first 5 jobs', () => {
  const config = { require_published_salary: true };
  const jobs = [
    { title: 'Structured', url: 'https://example.test/1', salary: { min: 90000, max: 110000, currency: 'EUR', period: 'year' } },
    { title: 'Missing', url: 'https://example.test/2' },
    { title: 'Estimate', url: 'https://example.test/3', salary: { min: 90000, max: 110000, source: 'AI_estimate' } },
    { title: 'String', url: 'https://example.test/4', salary: '$55/hour' },
    { title: 'Unknown', url: 'https://example.test/5', salary: { publication: 'unknown', min: 1, max: 2 } },
    { title: 'Sixth', url: 'https://example.test/6', salary: { min: 1, max: 2 } },
    { title: 'Seventh', url: 'https://example.test/7', salary: null },
  ];
  const result = evaluateSalaryChecks(jobs, config);
  assert.equal(result.required, true);
  assert.equal(result.totalJobs, 7);
  assert.equal(result.processedJobs, MAX_JOBS_PROCESSED);
  assert.equal(result.jobs.length, MAX_JOBS_PROCESSED);
  assert.deepEqual(result.jobs.map((job) => job.title), ['Structured', 'Missing', 'Estimate', 'String', 'Unknown']);

  assert.equal(result.jobs[0].accepted, true);
  assert.equal(result.jobs[0].rejected, false);
  assert.equal(result.jobs[0].rejectionReason, null);
  assert.equal(result.jobs[0].salaryAfter.min, 90000);
  assert.equal(result.jobs[0].salaryAfter.providerField, true);
  assert.equal(result.jobs[0].salaryAfter.publishedCapture, true);

  assert.equal(result.jobs[1].rejectionReason, 'salary_missing');
  assert.equal(result.jobs[1].rejectedAt, 'publishedSalaryGate');
  assert.equal(result.jobs[1].rejected, true);

  assert.equal(result.jobs[2].rejectionReason, 'salary_not_published');
  assert.equal(result.jobs[2].rejectedAt, 'publishedSalaryGate');
  assert.equal(result.jobs[2].rejected, true);

  assert.equal(result.jobs[3].accepted, true);
  assert.equal(result.jobs[3].salaryAfter.period, 'hour');
  assert.equal(result.jobs[3].salaryAfter.min, 55);
  assert.equal(result.jobs[3].salaryAfter.source, 'provider_field');

  assert.equal(result.jobs[4].accepted, true);
  assert.equal(result.jobs[4].salaryAfter.publication, 'unknown');
  assert.equal(result.jobs[4].salaryAfter.min, 1);

  assert.equal(result.accepted, 3);
  assert.equal(result.rejected, 2);
});

test('evaluateSalaryChecks honors require_published_salary=false and legacy precedence', () => {
  const jobs = Array.from({ length: 7 }, (_, index) => ({
    title: `Job ${index}`,
    url: `https://example.test/${index}`,
    salary: { min: 1, max: 2 },
  }));
  const skipped = evaluateSalaryChecks(jobs, {
    require_published_salary: false,
    strict_employer_salary_only: true,
  });
  assert.equal(skipped.required, false);
  assert.equal(skipped.totalJobs, 7);
  assert.equal(skipped.processedJobs, MAX_JOBS_PROCESSED);
  assert.equal(skipped.accepted, 5);
  assert.equal(skipped.rejected, 0);
  assert.ok(skipped.jobs.every((job) => job.rejectionReason === null && job.rejected === false && job.accepted === true));
  assert.equal(skipped.jobs[0].salaryBefore.min, 1);
  assert.equal(skipped.jobs[0].salaryAfter.min, 1);
  assert.equal(skipped.jobs[0].salaryAfter.providerField, true, 'provider marker is still applied');

  assert.equal(evaluateSalaryChecks(jobs, { strict_employer_salary_only: true }).required, true);
  assert.equal(requirePublishedSalary({ require_published_salary: false, strict_employer_salary_only: true }), false);
});

test('request budget is shared by all fetch methods and includes every retry', async () => {
  let calls = 0;
  const base = {
    fetchJson: async () => { calls += 1; return { ok: true }; },
    fetchText: async () => { calls += 1; return 'ok'; },
    fetchResponse: async () => { calls += 1; return { status: 200 }; },
    sleep: async () => {},
  };
  const budget = withRequestBudget(base, { maxRequests: MAX_HTTP_REQUESTS });
  await budget.ctx.fetchJson('https://example.test/1');
  await budget.ctx.fetchText('https://example.test/2');
  await budget.ctx.fetchResponse('https://example.test/3');
  await budget.ctx.fetchJson('https://example.test/4');
  assert.equal(budget.getRequests(), MAX_HTTP_REQUESTS);
  assert.equal(budget.wasBudgetReached(), false);
  await assert.rejects(
    budget.ctx.fetchText('https://example.test/5'),
    (err) => err instanceof RequestBudgetExceededError && err.status === 400,
  );
  assert.equal(budget.getRequests(), MAX_HTTP_REQUESTS);
  assert.equal(budget.wasBudgetReached(), true);
  assert.equal(calls, MAX_HTTP_REQUESTS);

  let retryCalls = 0;
  const failing = {
    fetchText: async () => {
      retryCalls += 1;
      const err = new Error('unavailable');
      err.status = 503;
      throw err;
    },
    sleep: async () => {},
  };
  const retryBudget = withRequestBudget(failing, { maxRequests: MAX_HTTP_REQUESTS });
  await assert.rejects(
    () => fetchTextWithRetry(
      retryBudget.ctx,
      'https://example.test/retry',
      {},
      { retries: 10, baseDelayMs: 1, maxDelayMs: 1 },
    ),
    (err) => err instanceof RequestBudgetExceededError && err.status === 400,
  );
  assert.equal(retryCalls, MAX_HTTP_REQUESTS, 'retries beyond the shared budget never reach the transport');
  assert.equal(retryBudget.getRequests(), MAX_HTTP_REQUESTS);
  assert.equal(retryBudget.wasBudgetReached(), true);
});

test('timeout aborts the provider call through AbortController + withConnectionScope', async () => {
  let observedSignal = null;
  let aborted = false;
  const provider = {
    id: 'fake',
    async fetch() {
      observedSignal = currentAbortSignal();
      assert.ok(observedSignal, 'provider fetch must run with the scope signal');
      return await new Promise((resolve, reject) => {
        observedSignal.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        }, { once: true });
      });
    },
  };
  const started = Date.now();
  const result = await runWithDiagnosticTimeout(() => provider.fetch({}, {}), { timeoutMs: 30 });
  assert.equal(result.timedOut, true);
  assert.ok(result.error instanceof DiagnosticTimeoutError);
  assert.equal(result.error.code, 'diagnostic_timeout');
  assert.ok(observedSignal, 'signal was carried by withConnectionScope');
  assert.equal(observedSignal.aborted, true, 'controller.abort() fired');
  assert.equal(aborted, true, 'provider observed the abort');
  assert.ok(Date.now() - started < 2000);

  const normal = await runWithDiagnosticTimeout(async () => {
    throw new Error('boom');
  }, { timeoutMs: 1000 });
  assert.equal(normal.timedOut, false);
  assert.equal(normal.error.message, 'boom');
});

test('refuses local-parser entries and proxy mode', () => {
  assert.match(localParserRefusal({ provider: 'local-parser' }), /local-parser/);
  assert.match(localParserRefusal({ parser: { command: 'python3', script: 'local/x.py' } }), /parser/);
  assert.match(localParserRefusal({ parser: { script: 'local/x.py' } }), /parser/);
  assert.equal(localParserRefusal({ provider: 'greenhouse' }), null);
  assert.equal(localParserRefusal({}), null);

  assert.match(proxyEnvironmentRefusal({ CAREER_OPS_TRUST_PROXY_EGRESS: '1' }, []), /proxy/i);
  assert.match(proxyEnvironmentRefusal({ NODE_USE_ENV_PROXY: '1' }, []), /proxy/i);
  assert.match(proxyEnvironmentRefusal({}, ['--use-env-proxy']), /proxy/i);
  assert.match(proxyEnvironmentRefusal({ NODE_OPTIONS: '--use-env-proxy' }, []), /proxy/i);
  assert.equal(proxyEnvironmentRefusal({}, []), null);
});

test('findPortalEntry searches tracked_companies and job_boards', () => {
  const config = {
    tracked_companies: [{ name: 'Alpha' }],
    job_boards: [{ name: 'Beta' }],
  };
  assert.equal(findPortalEntry(config, 'Alpha').group, 'tracked_companies');
  assert.equal(findPortalEntry(config, 'beta').entry.name, 'Beta');
  assert.ok(findPortalEntry(config, 'missing').error);
  assert.ok(findPortalEntry({
    tracked_companies: [{ name: 'Dup' }],
    job_boards: [{ name: 'Dup' }],
  }, 'Dup').error);
});

test('permission model blocks writes/children and the diagnostic loads safely under it', (t) => {
  const probe = spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=*', '-e',
    'console.log(JSON.stringify({read: process.permission.has("fs.read"), write: process.permission.has("fs.write"), child: process.permission.has("child")}))',
  ], { encoding: 'utf8' });
  if (probe.status !== 0 && /bad option|unrecognized|not allowed in NODE_OPTIONS/i.test(probe.stderr || '')) {
    t.skip('this Node runtime does not support --permission');
    return;
  }
  assert.equal(probe.status, 0, probe.stderr);
  const capabilities = JSON.parse(probe.stdout.trim());
  assert.equal(capabilities.read, true);
  assert.equal(capabilities.write, false);
  assert.equal(capabilities.child, false);

  const help = spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=*', SCRIPT_PATH, '--help',
  ], { encoding: 'utf8', env: cleanEnv() });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /diagnose-providers\.mjs/);

  const dir = mkdtempSync(join(tmpdir(), 'diagnose-providers-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const portalsPath = join(dir, 'portals.yml');
  writeFileSync(portalsPath, [
    'require_published_salary: true',
    'tracked_companies:',
    '  - name: "Permission Fixture"',
    '    provider: "does-not-exist"',
    '    careers_url: "https://example.test/careers"',
    '',
  ].join('\n'));
  const offline = spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=*', SCRIPT_PATH,
    '--provider', 'does-not-exist',
    '--entry', 'Permission Fixture',
    '--file', portalsPath,
  ], { encoding: 'utf8', env: cleanEnv(), timeout: 20_000 });
  assert.equal(offline.status, 1, offline.stderr);
  assert.match(offline.stderr, /unknown provider: does-not-exist/);
});
