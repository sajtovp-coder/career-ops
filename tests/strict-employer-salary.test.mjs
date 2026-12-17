import assert from 'node:assert/strict';
import {
  buildSalaryFilter,
  formatPipelineOffer,
  publishedSalaryGate,
  publishedSalaryRejectionReason,
  requirePublishedSalary,
} from '../scan.mjs';
import { PORTAL_TOP_LEVEL_KEYS } from '../validate-portals.mjs';
import { admitPluginJobs } from '../plugins.mjs';

const structuredListingSalary = {
  min: 90000,
  max: 110000,
  currency: 'EUR',
  period: 'year',
};

// Any usable salary amount is accepted, regardless of provider or provenance.
assert.equal(publishedSalaryRejectionReason(structuredListingSalary), null,
  'a structured numeric salary is accepted without provenance');
assert.equal(publishedSalaryRejectionReason({ min: 90000, max: 110000 }), null,
  'a bare numeric object is accepted as an unknown-origin salary');
assert.equal(publishedSalaryRejectionReason({ ...structuredListingSalary, providerField: true }), null);
assert.equal(publishedSalaryRejectionReason({ ...structuredListingSalary, source: 'published_extracted' }), null,
  'text-derived salary needs no evidence');
assert.equal(publishedSalaryRejectionReason({ ...structuredListingSalary, publication: 'unknown' }), null,
  'unknown publication provenance does not reject a usable amount');
assert.equal(publishedSalaryRejectionReason({ ...structuredListingSalary, source: 'missing' }), null);
assert.equal(publishedSalaryRejectionReason({ ...structuredListingSalary, published: false }), null);

const aggregatorSalary = {
  min: 70000,
  max: 90000,
  currency: 'USD',
  period: 'year',
  source: 'aggregator_posted',
};
const aggregatorAccepted = publishedSalaryGate([{
  url: 'https://board.example.test/job/1',
  salary: aggregatorSalary,
}], true).accepted;
assert.equal(aggregatorAccepted.length, 1, 'an aggregator salary is accepted without a trusted-provider list');
assert.equal(aggregatorAccepted[0].salary.min, 70000);
assert.equal(aggregatorAccepted[0].salary.max, 90000);
assert.equal(aggregatorAccepted[0].salary.currency, 'USD');
assert.equal(aggregatorAccepted[0].salary.period, 'year');
assert.equal(aggregatorAccepted[0].salary.source, 'aggregator_posted');

// Explicitly labelled AI/approximate estimates are never usable salary.
for (const estimate of [
  { min: 90000, max: 110000, source: 'AI_estimate' },
  { min: 90000, max: 110000, source: 'aggregator_estimate' },
  { min: 90000, max: 110000, estimated: true },
  { min: 90000, max: 110000, isEstimate: true },
  { min: 90000, max: 110000, approximate: true },
  { min: 90000, max: 110000, isApproximate: true },
  { min: 90000, max: 110000, source: 'AI_estimate', providerField: true },
]) {
  assert.equal(publishedSalaryRejectionReason(estimate), 'salary_not_published');
}
assert.equal(publishedSalaryRejectionReason('Estimated salary: $90,000-$110,000'), 'salary_not_published');
assert.equal(publishedSalaryRejectionReason('Approx. $90,000'), 'salary_not_published');
for (const estimate of [
  'About $90,000',
  '~$90,000',
  'Salary: ~$90k',
  'Around $90k',
  'Roughly $90,000',
  'circa $90,000',
  'ca. $90,000',
  'cca. $90,000',
  'Ballpark $90,000',
  '$90,000 or so',
  '≈ $90,000',
]) {
  assert.equal(publishedSalaryRejectionReason(estimate), 'salary_not_published', `${estimate} is an estimate`);
}

// Missing or unusable amounts are rejected.
assert.equal(publishedSalaryRejectionReason(null), 'salary_missing');
assert.equal(publishedSalaryRejectionReason(undefined), 'salary_missing');
assert.equal(publishedSalaryRejectionReason({ min: undefined, max: undefined }), 'salary_amount_missing');
assert.equal(publishedSalaryRejectionReason('Competitive compensation'), 'salary_amount_missing');
assert.equal(publishedSalaryRejectionReason('2024'), 'salary_amount_missing', 'a bare year is not a salary');
assert.equal(publishedSalaryRejectionReason('Salary: 2024'), 'salary_amount_missing');
assert.equal(publishedSalaryRejectionReason('2024 per year'), 'salary_amount_missing');
assert.equal(publishedSalaryRejectionReason('2024-2025'), 'salary_amount_missing');
assert.equal(publishedSalaryRejectionReason({ min: '90000' }), 'salary_amount_invalid');
assert.equal(publishedSalaryRejectionReason({ min: 0, max: 100000 }), 'salary_amount_invalid');
assert.equal(publishedSalaryRejectionReason({ min: -1, max: 100000 }), 'salary_amount_invalid');
assert.equal(publishedSalaryRejectionReason({ min: 110000, max: 90000 }), 'salary_amount_invalid');
assert.equal(publishedSalaryRejectionReason({ min: NaN, max: 100000 }), 'salary_amount_invalid');
assert.equal(publishedSalaryRejectionReason({ min: Infinity }), 'salary_amount_invalid');
assert.equal(publishedSalaryRejectionReason('$0/hour'), 'salary_amount_invalid');

// Text salary strings are accepted and keep their parsed range, period and currency.
assert.equal(publishedSalaryRejectionReason('$90,000-$110,000'), null);
assert.equal(publishedSalaryRejectionReason('Salary: $90,000-$110,000'), null);
assert.equal(publishedSalaryRejectionReason('$55/hour'), null);
assert.equal(publishedSalaryRejectionReason('$2,024'), null, 'a real amount with a grouping separator is not a year');
assert.equal(publishedSalaryRejectionReason('$2024'), null, 'a real amount with a currency symbol is not a year');
assert.equal(publishedSalaryRejectionReason('$90k ~ $110k'), null, 'a tilde between amounts is a range separator');
const yearLikeMoney = publishedSalaryGate([{
  url: 'https://jobs.example.test/year-like',
  salary: '$2,024',
}], true).accepted[0].salary;
assert.equal(yearLikeMoney.min, 2024);
assert.equal(yearLikeMoney.max, 2024);
const tildeRange = publishedSalaryGate([{
  url: 'https://jobs.example.test/tilde-range',
  salary: '$90k ~ $110k',
}], true).accepted[0].salary;
assert.equal(tildeRange.min, 90000);
assert.equal(tildeRange.max, 110000);
const structuredSalary = publishedSalaryGate([{
  url: 'https://jobs.example.test/1',
  salary: '$55/hour',
}], true).accepted[0].salary;
assert.equal(structuredSalary.min, 55);
assert.equal(structuredSalary.max, 55);
assert.equal(structuredSalary.period, 'hour');
assert.equal(structuredSalary.currency, undefined);
assert.equal(structuredSalary.source, 'provider_field');
assert.equal(structuredSalary.sourceUrl, 'https://jobs.example.test/1');
assert.equal(structuredSalary.evidence, '$55/hour');
assert.equal(structuredSalary.publishedCapture, true);

const textSalary = publishedSalaryGate([{
  url: 'https://jobs.example.test/1',
  text: 'Salary: $55/hour',
  salary: {
    min: 55, max: 55, period: 'hour', source: 'published_extracted', evidence: 'Salary: $55/hour',
  },
}], true).accepted[0].salary;
assert.equal(textSalary.min, 55);
assert.equal(textSalary.currency, undefined);
assert.equal(textSalary.period, 'hour');
assert.equal(textSalary.sourceUrl, 'https://jobs.example.test/1');
assert.equal(textSalary.evidence, 'Salary: $55/hour');
const serialized = formatPipelineOffer({
  url: textSalary.sourceUrl,
  company: 'Acme',
  title: 'Engineer',
  salary: textSalary,
});
assert.match(serialized, /salary_period: hour/);
assert.match(serialized, /salary_url: https:\/\/jobs\.example\.test\/1/);
assert.match(serialized, /salary_evidence: Salary: \$55\/hour/);

// Evidence is neither required nor checked.
assert.equal(publishedSalaryGate([{
  salary: { min: 100000, max: 100000, source: 'published_extracted' },
}], true).accepted.length, 1);
assert.equal(publishedSalaryGate([{
  text: 'Compensation: $100k',
  salary: { min: 200000, max: 200000, source: 'published_extracted', evidence: 'not in source' },
}], true).accepted.length, 1);

const listings = [
  { title: 'Published', url: 'https://jobs.example.test/2', salary: structuredListingSalary },
  { title: 'Estimate', url: 'https://jobs.example.test/3', salary: { min: 90000, max: 110000, source: 'AI_estimate' } },
  { title: 'No salary', url: 'https://jobs.example.test/4' },
];
const gated = publishedSalaryGate(listings, true);
assert.deepEqual(gated.accepted, [{
  ...listings[0],
  salary: { ...structuredListingSalary, sourceUrl: 'https://jobs.example.test/2', publishedCapture: true },
}]);
assert.deepEqual(gated.rejected, [
  { ...listings[1], salaryRejectionReason: 'salary_not_published' },
  { ...listings[2], salaryRejectionReason: 'salary_missing' },
]);
assert.deepEqual(publishedSalaryGate(listings, false), { accepted: listings, rejected: [] });
assert.equal(publishedSalaryGate([{ salary: { min: 1, max: 2 } }], true).accepted.length, 1);

assert.equal(requirePublishedSalary({ require_published_salary: true }), true);
assert.equal(requirePublishedSalary({ strict_employer_salary_only: true }), true, 'legacy key remains a temporary alias');
assert.equal(requirePublishedSalary({ strict_employer_salary_only: true, require_published_salary: false }), false,
  'new key takes precedence when both keys are present');
assert.equal(requirePublishedSalary({ strict_employer_salary_only: false, require_published_salary: true }), true);
assert.ok(PORTAL_TOP_LEVEL_KEYS.includes('require_published_salary'));
assert.ok(PORTAL_TOP_LEVEL_KEYS.includes('strict_employer_salary_only'));
assert.equal(admitPluginJobs([{
  url: 'https://jobs.example.test/plugin', title: 'Engineer', salary: { min: 90000, max: 100000 },
}], { id: 'test', jobPostings: true, config: { require_published_salary: true } }).jobs.length, 1,
'plugin salary with a usable amount follows the same simplified salary rule');
assert.equal(admitPluginJobs([{
  url: 'https://jobs.example.test/plugin-published', title: 'Engineer', salary: { min: 90000, max: 100000, published: true },
}], { id: 'test', jobPostings: true, config: { require_published_salary: true } }).jobs.length, 1,
'a plugin assertion is not required to accept a usable salary');

const ordinaryRangeFilter = buildSalaryFilter({ min: 100000, max: 120000, currency: 'EUR' });
assert.equal(ordinaryRangeFilter(undefined), true, 'legacy salary_filter keeps its missing-data behavior');
assert.equal(ordinaryRangeFilter({ min: 90000, max: 110000, currency: 'EUR' }), true);
assert.equal(ordinaryRangeFilter({ min: 70000, max: 90000, currency: 'EUR' }), false);

console.log('published-salary: all assertions passed');
