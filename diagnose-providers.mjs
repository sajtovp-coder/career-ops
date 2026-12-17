#!/usr/bin/env node

/**
 * diagnose-providers.mjs — bounded, read-only diagnostic for ONE portals.yml
 * source and its salary-check result.
 *
 * It routes a single tracked_companies/job_boards entry through the provider
 * registry the scanner uses (never local-parser, never plugins), caps the
 * provider fetch at 4 HTTP requests including retries, processes at most the
 * first 5 returned postings, and replays scan.mjs's published-salary check in
 * the exact same order and with the same arguments. Output is one JSON object.
 *
 * Safety model:
 *   - no scan.mjs import (no scan side effects), no plugins, no local-parser,
 *     no idCache, no disk HTTP cache, no proxies;
 *   - no file writes and no child processes: run it under
 *     `node --permission --allow-fs-read="*" diagnose-providers.mjs ...`
 *     to have the Node permission model enforce that at runtime;
 *   - the whole provider call runs inside an AbortController + timeout, with
 *     the signal carried through withConnectionScope() so fetches are cancelled.
 */

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { flagValue, hasFlag, safeIntFlag, validateFlags } from './lib/cli-flags.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { loadYaml } from './lib/yaml-document.mjs';
import { getCareerOpsRoot } from './path-resolver.mjs';
import { withConnectionScope } from './providers/_connection-scope.mjs';
import { makeHttpCtx } from './providers/_http.mjs';
import { loadProviders, resolveProvider } from './providers/_registry.mjs';
import { publishedSalaryGate, requirePublishedSalary } from './lib/published-salary.mjs';

export const MAX_HTTP_REQUESTS = 4;
export const MAX_JOBS_PROCESSED = 5;
export const DEFAULT_TIMEOUT_MS = 15_000;

const MAX_TIMER_MS = 2_147_483_647;
const PROJECT_ROOT = dirname(fileURLToPath(import.meta.url));
const PROVIDERS_DIR = join(PROJECT_ROOT, 'providers');

const KNOWN_FLAGS = ['--provider', '--entry', '--file', '--timeout-ms', '--help', '-h'];
const VALUE_FLAGS = ['--provider', '--entry', '--file', '--timeout-ms'];
const USAGE = `Usage:
  node diagnose-providers.mjs --provider <id> --entry <name> [options]

Read-only, offline-safe diagnostic: routes ONE portals.yml source through the
same provider layer as scan.mjs, allows at most ${MAX_HTTP_REQUESTS} HTTP requests
(including retries), processes at most ${MAX_JOBS_PROCESSED} returned postings and replays the
scanner's published-salary check verbatim. Prints one JSON object.

Options:
  --provider <id>      expected provider id (must match how the entry resolves)
  --entry <name>       entry name in tracked_companies or job_boards
  --file <path>        portals.yml path (default: <data-root>/portals.yml)
  --timeout-ms <ms>    overall timeout for the provider fetch (default: ${DEFAULT_TIMEOUT_MS})
  --help, -h           show this help

Safety:
  * local-parser entries and parser.command/parser.script are refused
  * CAREER_OPS_TRUST_PROXY_EGRESS=1, NODE_USE_ENV_PROXY and --use-env-proxy
    are refused (no proxy mode)
  * no plugins, no idCache, no disk HTTP cache, no file writes
  * recommended runtime guard:
      node --permission --allow-fs-read="*" diagnose-providers.mjs ...
    (permission model blocks file writes and child processes at the OS/Node level)
`;

/** Raised when the request budget is exhausted; status 400 keeps withRetry from retrying it. */
export class RequestBudgetExceededError extends Error {
  constructor(limit = MAX_HTTP_REQUESTS) {
    super(`diagnostic HTTP request budget of ${limit} exhausted`);
    this.name = 'RequestBudgetExceededError';
    this.code = 'diagnostic_request_budget_exhausted';
    this.status = 400;
  }
}

/** Raised when the diagnostic's overall timeout fires. */
export class DiagnosticTimeoutError extends Error {
  constructor(timeoutMs) {
    super(`diagnostic timed out after ${timeoutMs}ms`);
    this.name = 'DiagnosticTimeoutError';
    this.code = 'diagnostic_timeout';
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Wrap fetchJson/fetchText/fetchResponse of a context so all three methods
 * share one hard request budget. Retries go back through these wrappers, so
 * every retry also consumes budget.
 *
 * @param {object} baseCtx
 * @param {{ maxRequests?: number }} [options]
 */
export function withRequestBudget(baseCtx, { maxRequests = MAX_HTTP_REQUESTS } = {}) {
  let used = 0;
  let budgetReached = false;
  const guard = (fn) => async (url, opts = {}) => {
    if (used >= maxRequests) {
      budgetReached = true;
      throw new RequestBudgetExceededError(maxRequests);
    }
    used += 1;
    return fn(url, opts);
  };
  const ctx = { ...baseCtx };
  for (const method of ['fetchJson', 'fetchText', 'fetchResponse']) {
    if (typeof baseCtx[method] === 'function') ctx[method] = guard(baseCtx[method]);
  }
  return {
    ctx,
    getRequests: () => used,
    wasBudgetReached: () => budgetReached,
    maxRequests,
  };
}

/**
 * Run an async provider call under a timeout. The AbortController's signal is
 * passed through withConnectionScope() so in-flight HTTP requests and retry
 * sleeps cancel; a timeout race guarantees the caller returns promptly even if
 * a provider ignores the signal.
 *
 * @template T
 * @param {() => Promise<T>} fn
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ value: T | undefined, error: any, timedOut: boolean }>}
 */
export async function runWithDiagnosticTimeout(fn, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  let timer;
  let timedOut = false;
  let timeoutPromise;
  const timeoutError = new DiagnosticTimeoutError(timeoutMs);
  timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(timeoutError);
      reject(timeoutError);
    }, timeoutMs);
  });
  const work = withConnectionScope(fn, { signal: controller.signal });
  // The race may settle on the timeout first; consume the later rejection so
  // it cannot surface as an unhandled rejection while the abort unwinds.
  work.catch(() => {});
  try {
    const value = await Promise.race([work, timeoutPromise]);
    return { value, error: null, timedOut };
  } catch (error) {
    if (timedOut || controller.signal.aborted) {
      return { value: undefined, error: timeoutError, timedOut: true };
    }
    return { value: undefined, error, timedOut: false };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Mark salary objects returned directly by a registered provider with
 * providerField: true, exactly as scan.mjs does.
 *
 * @param {any[]} jobs
 * @returns {any[]}
 */
export function applyProviderSalaryMarker(jobs) {
  return jobs.map((job) => job?.salary == null ? job : {
    ...job,
    salary: typeof job.salary === 'object' ? { ...job.salary, providerField: true } : job.salary,
  });
}

/**
 * Replay scan.mjs's salary check for the first `maxJobs` postings.
 *
 * Order and arguments mirror scan.mjs:
 *   1. requirePublishedSalary(config)
 *   2. one publishedSalaryGate([job], true, { trustStructuredSalary: true }) call
 *      decides acceptance/rejection and captures the normalized salary.
 *
 * No other scanner filters (title, location, date, salary range, workplace,
 * employment type, content/experience) are applied here.
 *
 * @param {any[]} jobs
 * @param {object} config - parsed portals.yml
 * @param {{ maxJobs?: number }} [options]
 */
export function evaluateSalaryChecks(jobs, config = {}, { maxJobs = MAX_JOBS_PROCESSED } = {}) {
  const marked = applyProviderSalaryMarker(Array.isArray(jobs) ? jobs : []);
  const required = requirePublishedSalary(config);
  const processed = marked.slice(0, maxJobs);
  const results = [];
  let accepted = 0;
  let rejected = 0;

  for (let index = 0; index < processed.length; index++) {
    const job = processed[index];
    const salaryBefore = job?.salary ?? null;
    const summary = {
      index,
      title: job?.title ?? null,
      url: job?.url ?? null,
      company: job?.company ?? null,
    };

    if (!required) {
      accepted += 1;
      results.push({
        ...summary,
        salaryBefore,
        salaryAfter: job?.salary ?? null,
        rejected: false,
        accepted: true,
        rejectedAt: null,
        rejectionReason: null,
      });
      continue;
    }

    const gate = publishedSalaryGate([job], true, { trustStructuredSalary: true });
    const captured = gate.accepted[0];
    if (!captured) {
      const reason = gate.rejected[0]?.salaryRejectionReason ?? 'salary_missing';
      rejected += 1;
      results.push({
        ...summary,
        salaryBefore,
        salaryAfter: salaryBefore,
        rejected: true,
        accepted: false,
        rejectedAt: 'publishedSalaryGate',
        rejectionReason: reason,
      });
      continue;
    }
    job.salary = captured.salary;
    accepted += 1;
    results.push({
      ...summary,
      salaryBefore,
      salaryAfter: job?.salary ?? null,
      rejected: false,
      accepted: true,
      rejectedAt: null,
      rejectionReason: null,
      gateRejectionReason: null,
    });
  }

  return {
    required,
    totalJobs: marked.length,
    processedJobs: results.length,
    maxJobsProcessed: maxJobs,
    accepted,
    rejected,
    jobs: results,
  };
}

/** Refusal reason when an entry relies on local-parser / a parser command. */
export function localParserRefusal(entry) {
  if (entry?.provider === 'local-parser') return 'entry selects provider local-parser; diagnostics never run local parsers';
  const parser = entry?.parser;
  const hasCommand = parser && typeof parser === 'object' && (parser.command || parser.script);
  if (hasCommand) return 'entry configures parser.command/parser.script; diagnostics never run local parsers';
  return null;
}

/** Refusal reason when Node/undici proxy mode is active. */
export function proxyEnvironmentRefusal(env = process.env, execArgv = process.execArgv) {
  if (env.CAREER_OPS_TRUST_PROXY_EGRESS === '1') {
    return 'CAREER_OPS_TRUST_PROXY_EGRESS=1 enables proxy egress; diagnostics refuse proxy mode';
  }
  const useEnvProxy = String(env.NODE_USE_ENV_PROXY ?? '').trim().toLowerCase();
  if (useEnvProxy && useEnvProxy !== '0' && useEnvProxy !== 'false') {
    return 'NODE_USE_ENV_PROXY is enabled; diagnostics refuse proxy mode';
  }
  const nodeOptions = String(env.NODE_OPTIONS ?? '');
  if (/(?:^|\s)--use-env-proxy(?:\s|$)/.test(nodeOptions)
    || (Array.isArray(execArgv) && execArgv.includes('--use-env-proxy'))) {
    return '--use-env-proxy is active; diagnostics refuse proxy mode';
  }
  return null;
}

/** Find an entry by name in tracked_companies or job_boards. */
export function findPortalEntry(config, entryName) {
  const groups = [
    ['tracked_companies', config?.tracked_companies],
    ['job_boards', config?.job_boards],
  ];
  const candidates = [];
  for (const [group, list] of groups) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (entry && typeof entry === 'object') candidates.push({ group, entry });
    }
  }
  let matches = candidates.filter(({ entry }) => entry.name === entryName);
  if (matches.length === 0) {
    const folded = String(entryName).toLowerCase();
    matches = candidates.filter(({ entry }) => typeof entry.name === 'string' && entry.name.toLowerCase() === folded);
  }
  if (matches.length === 0) return { entry: null, error: 'entry not found in tracked_companies or job_boards' };
  if (matches.length > 1) {
    return {
      entry: null,
      error: `entry name is ambiguous (${matches.map((m) => m.group).join(', ')}); rename one or use a unique entry`,
    };
  }
  return { ...matches[0], error: null };
}

function serializeError(err, depth = 0, seen = new WeakSet()) {
  const MAX_DEPTH = 4;
  const MAX_MESSAGE_LENGTH = 500;
  const MAX_AGGREGATE_ERRORS = 5;
  if (!err) return null;
  if (typeof err !== 'object' && typeof err !== 'function') {
    return {
      name: 'Error',
      message: String(err).slice(0, MAX_MESSAGE_LENGTH),
      code: null,
      status: null,
    };
  }
  if (seen.has(err)) {
    return { name: 'Error', message: '[circular reference]', code: null, status: null };
  }
  if (depth >= MAX_DEPTH) {
    return { name: 'Error', message: '[cause chain truncated]', code: null, status: null };
  }
  seen.add(err);
  const status = typeof err.status === 'number' ? err.status : null;
  const message = err.message || String(err);
  const out = {
    name: err.name || 'Error',
    message: String(message).slice(0, MAX_MESSAGE_LENGTH),
    code: err.code ?? null,
    status,
  };
  for (const field of ['errno', 'syscall', 'hostname', 'address', 'port', 'timedOut']) {
    const value = err[field];
    if (value !== undefined && ['string', 'number', 'boolean'].includes(typeof value)) {
      out[field] = value;
    }
  }
  if (err.cause !== undefined) {
    out.cause = serializeError(err.cause, depth + 1, seen);
  }
  const isAggregateError = err.name === 'AggregateError'
    || (typeof AggregateError === 'function' && err instanceof AggregateError);
  if (isAggregateError && Array.isArray(err.errors)) {
    out.errors = err.errors
      .slice(0, MAX_AGGREGATE_ERRORS)
      .map((nested) => serializeError(nested, depth + 1, seen));
  }
  seen.delete(err);
  return out;
}

function fail(message) {
  console.error(`Error: ${message}`);
  process.exitCode = 1;
}

async function main() {
  const args = process.argv.slice(2);
  validateFlags(args, KNOWN_FLAGS, USAGE, { valueFlags: VALUE_FLAGS, requireOperand: true });

  const providerId = flagValue(args, '--provider');
  const entryName = flagValue(args, '--entry');
  if (!providerId) return fail('--provider <id> is required');
  if (!entryName) return fail('--entry <name> is required');

  const timeoutRaw = flagValue(args, '--timeout-ms');
  if (hasFlag(args, '--timeout-ms') && !/^\d+$/.test(String(timeoutRaw ?? ''))) {
    return fail('--timeout-ms must be a positive integer');
  }
  const timeoutMs = hasFlag(args, '--timeout-ms') ? safeIntFlag(timeoutRaw, NaN) : DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMER_MS) {
    return fail('--timeout-ms must be an integer between 1 and 2147483647');
  }

  const proxyRefusal = proxyEnvironmentRefusal();
  if (proxyRefusal) return fail(proxyRefusal);

  const fileArg = flagValue(args, '--file');
  if (hasFlag(args, '--file') && !fileArg) return fail('--file requires a value');
  const portalsPath = resolve(hasFlag(args, '--file') ? fileArg : join(getCareerOpsRoot(), 'portals.yml'));

  let rawConfig;
  try {
    rawConfig = readFileSync(portalsPath, 'utf8');
  } catch (err) {
    return fail(`cannot read portals file ${portalsPath}: ${err.message}`);
  }
  let config;
  try {
    config = loadYaml(rawConfig) ?? {};
  } catch (err) {
    return fail(`cannot parse portals file ${portalsPath}: ${err.message}`);
  }

  const found = findPortalEntry(config, entryName);
  if (found.error) return fail(`${found.error}: ${entryName}`);

  const entry = found.entry;
  const parserRefusal = localParserRefusal(entry);
  if (parserRefusal) return fail(parserRefusal);

  const providers = await loadProviders(PROVIDERS_DIR);
  // Even if a module named local-parser loaded, diagnostics never route to it.
  providers.delete('local-parser');
  const resolved = resolveProvider(entry, providers, { skipIds: ['local-parser'] });
  if (!resolved || resolved.error) {
    return fail(`cannot resolve provider for entry "${entry.name}": ${resolved?.error || 'no provider claimed this entry'}`);
  }
  const provider = resolved.provider;
  if (provider.id === 'local-parser') return fail('resolved provider is local-parser; diagnostics refuse local parser execution');
  if (provider.id !== providerId) {
    return fail(`entry "${entry.name}" resolves to provider "${provider.id}", not "${providerId}"`);
  }

  const observation = { requests: 0, successfulResponses: 0, lastStatus: null };
  const budget = withRequestBudget(makeHttpCtx({
    onRequest: () => { observation.requests += 1; },
    onResponse: (status) => {
      observation.lastStatus = status;
      if (status >= 200 && status < 300) observation.successfulResponses += 1;
    },
  }), { maxRequests: MAX_HTTP_REQUESTS });
  const ctx = {
    ...budget.ctx,
    maxPages: 1,
    includeUndated: true,
    // Deliberately no idCache, no titleWanted, no plugins, no disk HTTP cache.
  };

  const startedAt = Date.now();
  const run = await runWithDiagnosticTimeout(() => provider.fetch(entry, ctx), { timeoutMs });
  const durationMs = Date.now() - startedAt;

  let fetchError = run.error;
  let jobs = run.value;
  if (!fetchError && !Array.isArray(jobs)) {
    fetchError = new Error(`${provider.id}: fetch() did not return an array`);
  }
  if (fetchError) jobs = null;

  const evaluation = jobs ? evaluateSalaryChecks(jobs, config, { maxJobs: MAX_JOBS_PROCESSED }) : null;
  const ok = !fetchError;
  const output = {
    ok,
    provider: provider.id,
    entry: {
      name: entry.name ?? entryName,
      group: found.group,
      declaredProvider: entry.provider ?? null,
      careersUrl: entry.careers_url ?? null,
    },
    portalsFile: portalsPath,
    timeoutMs,
    durationMs,
    timedOut: run.timedOut,
    requests: {
      made: observation.requests,
      successful: observation.successfulResponses,
      lastStatus: observation.lastStatus,
      budget: MAX_HTTP_REQUESTS,
      budgetReached: budget.wasBudgetReached(),
    },
    salaryGate: evaluation ? {
      required: evaluation.required,
      totalJobsReturned: evaluation.totalJobs,
      processedJobs: evaluation.processedJobs,
      maxJobsProcessed: evaluation.maxJobsProcessed,
      accepted: evaluation.accepted,
      rejected: evaluation.rejected,
    } : null,
    jobs: evaluation ? evaluation.jobs : [],
    error: fetchError ? serializeError(fetchError) : null,
  };
  console.log(JSON.stringify(output, null, 2));
  process.exitCode = ok ? 0 : 1;
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`diagnose-providers failed: ${err.message}`);
    process.exitCode = 1;
  });
}
