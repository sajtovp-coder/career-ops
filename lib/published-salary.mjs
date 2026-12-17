// Salary gate shared by the scanner and diagnostic tools.
// Any real salary figure found in a posting is usable; only missing/malformed
// amounts and explicitly labelled estimates are rejected.

import { compensationCurrency, compensationPeriod, parseAmount } from '../providers/_salary-text.mjs';

const PERIOD_RE = /\b(?:per\s+|\/\s*)?(?:hour(?:ly)?|day(?:ly)?|week(?:ly)?|month(?:ly)?|year(?:ly)?|annual(?:ly)?)\b/i;
const ESTIMATE_SOURCE_RE = /(?:estim(?:ate|ated|ation)|approximat|approx)/i;
const ESTIMATE_TEXT_RE = /\b(?:estimat(?:e|ed|ion)|approximat(?:e|ely)|approx\.?|ai[\s_-]*estimat(?:e|ed)|about|around|roughly|circa|ballpark|or\s+so)\b|\b(?:ca|cca)\.|\u2248/i;
const YEAR_LIKE_RE = /^(\d{4})(?:\s*[-–—]\s*(\d{4}))?$/;

function hasExplicitEstimateMarker(salary) {
  if (!salary || typeof salary !== 'object') return false;
  if (
    salary.estimated === true
    || salary.isEstimate === true
    || salary.isEstimated === true
    || salary.approximate === true
    || salary.isApproximate === true
    || salary.estimate === true
  ) return true;
  return [salary.source, salary.provenance, salary.type, salary.kind, salary.method]
    .some((value) => typeof value === 'string' && ESTIMATE_SOURCE_RE.test(value));
}

function isUsableAmount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isApproximateYear(value) {
  return Number(value) >= 1900 && Number(value) <= 2099;
}

function looksLikeBareYear(salary) {
  let text = salary.trim();
  const firstDigit = text.search(/\d/);
  const labelColon = firstDigit === -1 ? -1 : text.lastIndexOf(':', firstDigit);
  if (labelColon !== -1) text = text.slice(labelColon + 1).trim();
  text = text.replace(PERIOD_RE, '').trim();
  const match = text.match(YEAR_LIKE_RE);
  if (!match) return false;
  return isApproximateYear(match[1]) && (match[2] === undefined || isApproximateYear(match[2]));
}

function hasApproximateTilde(salary) {
  const firstDigit = salary.search(/\d/);
  const labelColon = firstDigit === -1 ? -1 : salary.lastIndexOf(':', firstDigit);
  const candidate = salary.slice(labelColon + 1).trimStart();
  return /^~\s*(?:[$€£¥]|\d)/.test(candidate);
}

function hasEstimateText(salary) {
  return ESTIMATE_TEXT_RE.test(salary) || hasApproximateTilde(salary);
}

function parseSalaryString(salary) {
  const normalized = salary.replace(/(\d[kK]?)\s*~\s*(?=[$€£¥]?\d)/g, '$1 - ');
  return parseAmount(normalized) || parseAmount(normalized.replace(PERIOD_RE, ''));
}

export function publishedSalaryRejectionReason(salary, _options = {}) {
  if (salary == null) return 'salary_missing';
  if (typeof salary === 'string') {
    if (hasEstimateText(salary)) return 'salary_not_published';
    if (looksLikeBareYear(salary)) return 'salary_amount_missing';
    const parsed = parseSalaryString(salary);
    if (!parsed) return 'salary_amount_missing';
    if (!isUsableAmount(parsed.min) || !isUsableAmount(parsed.max) || parsed.min > parsed.max) {
      return 'salary_amount_invalid';
    }
    return null;
  }
  if (typeof salary !== 'object') return 'salary_amount_missing';
  if (hasExplicitEstimateMarker(salary)) return 'salary_not_published';
  const hasMin = salary.min != null;
  const hasMax = salary.max != null;
  if (!hasMin && !hasMax) return 'salary_amount_missing';
  if (hasMin && !isUsableAmount(salary.min)) return 'salary_amount_invalid';
  if (hasMax && !isUsableAmount(salary.max)) return 'salary_amount_invalid';
  if (hasMin && hasMax && salary.min > salary.max) return 'salary_amount_invalid';
  return null;
}

/** Resolve the new setting; the legacy key is used only when the new one is absent. */
export function requirePublishedSalary(config = {}) {
  return Object.hasOwn(config, 'require_published_salary')
    ? config.require_published_salary === true
    : config.strict_employer_salary_only === true;
}

/** Fail closed on missing, malformed, or explicitly estimated compensation. */
export function publishedSalaryGate(offers, enabled, _options = {}) {
  if (!enabled) return { accepted: offers, rejected: [] };
  const accepted = [];
  const rejected = [];
  for (let offer of offers) {
    const reason = publishedSalaryRejectionReason(offer?.salary);
    if (reason) {
      rejected.push({ ...offer, salaryRejectionReason: reason });
      continue;
    }
    if (typeof offer.salary === 'string') {
      const parsed = parseSalaryString(offer.salary);
      const sourcePeriod = compensationPeriod(offer.salary);
      const periodMap = { hourly: 'hour', daily: 'day', weekly: 'week', monthly: 'month', annual: 'year' };
      offer = { ...offer, salary: {
        min: parsed.min,
        max: parsed.max,
        currency: compensationCurrency(offer.salary) || undefined,
        period: periodMap[sourcePeriod] || (sourcePeriod === 'yearly' ? 'year' : undefined),
        source: 'provider_field',
        sourceUrl: offer.url,
        evidence: offer.salary,
        publishedCapture: true,
      } };
    } else if (offer.salary && typeof offer.salary === 'object') {
      offer = { ...offer, salary: {
        ...offer.salary,
        ...(!offer.salary.sourceUrl && typeof offer.url === 'string' ? { sourceUrl: offer.url } : {}),
        publishedCapture: true,
      } };
    }
    accepted.push(offer);
  }
  return { accepted, rejected };
}
