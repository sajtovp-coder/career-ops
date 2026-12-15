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

assert.equal(publishedSalaryRejectionReason(structuredListingSalary), 'salary_provenance_unknown',
  'a numeric object requires trusted provider provenance or a verified text quote');
const trustedApiSalary = publishedSalaryGate([{
  url: 'https://ats.example.test/jobs/123',
  salary: { ...structuredListingSalary, providerField: true },
}], true, { trustStructuredSalary: true }).accepted;
assert.equal(trustedApiSalary.length, 1, 'a direct structured listing field passes without a text quote');
assert.equal(publishedSalaryRejectionReason({ min: 90000, max: 110000 }), 'salary_provenance_unknown',
  'a bare numeric object is not proof of publication');
assert.equal(publishedSalaryRejectionReason('$90,000-$110,000'), 'salary_provenance_unknown',
  'a bare string is not proof of publication');
assert.equal(publishedSalaryRejectionReason({ min: 90000, max: 110000, source: 'AI_estimate' }), 'salary_not_published');
assert.equal(publishedSalaryRejectionReason({ min: 90000, max: 110000, source: 'aggregator_estimate' }), 'salary_not_published');
assert.equal(publishedSalaryRejectionReason({ min: 90000, max: 110000, publication: 'unknown' }), 'salary_provenance_unknown');
assert.equal(publishedSalaryRejectionReason(null), 'salary_missing');
assert.equal(publishedSalaryRejectionReason({ min: undefined, max: undefined }), 'salary_amount_missing');
assert.equal(publishedSalaryRejectionReason({ min: '90000' }), 'salary_amount_invalid');
assert.equal(publishedSalaryRejectionReason('Salary: $90,000-$110,000'), 'salary_provenance_unknown');
assert.equal(publishedSalaryRejectionReason('Competitive compensation'), 'salary_provenance_unknown');
assert.equal(publishedSalaryRejectionReason('$55/hour'), 'salary_provenance_unknown');
const structuredSalary = publishedSalaryGate([{ url: 'https://jobs.example.test/1', salary: '$55/hour' }], true, { trustStructuredSalary: true }).accepted[0].salary;
assert.equal(structuredSalary.source, 'provider_field', 'a direct provider field is normalized with explicit trusted provenance');
const textSalary = publishedSalaryGate([{ url: 'https://jobs.example.test/1', text: 'Salary: $55/hour', salary: {
  min: 55, max: 55, period: 'hour', source: 'published_extracted', evidence: 'Salary: $55/hour',
} }], true).accepted[0].salary;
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

const listings = [
  { title: 'Published', salary: structuredListingSalary },
  { title: 'Estimate', salary: { min: 90000, max: 110000, source: 'AI_estimate' } },
  { title: 'No salary' },
];
assert.deepEqual(publishedSalaryGate(listings.map((offer) => offer.title === 'Published' ? {
  ...offer, salary: { ...offer.salary, providerField: true },
} : offer), true, { trustStructuredSalary: true }), {
  accepted: [{ ...listings[0], salary: { ...structuredListingSalary, providerField: true, publishedCapture: true } }],
  rejected: [
    { ...listings[1], salaryRejectionReason: 'salary_not_published' },
    { ...listings[2], salaryRejectionReason: 'salary_missing' },
  ],
});
assert.deepEqual(publishedSalaryGate(listings, false), { accepted: listings, rejected: [] });
assert.equal(publishedSalaryGate([{ salary: { min: 1, max: 2 } }], true).rejected[0].salaryRejectionReason, 'salary_provenance_unknown');
assert.equal(publishedSalaryGate([{ text: 'Compensation: $100k', salary: {
  min: 200000, max: 200000, source: 'published_extracted', evidence: 'not in source',
} }], true).rejected[0].salaryRejectionReason, 'salary_evidence_not_found');

assert.equal(requirePublishedSalary({ require_published_salary: true }), true);
assert.equal(requirePublishedSalary({ strict_employer_salary_only: true }), true, 'legacy key remains a temporary alias');
assert.equal(requirePublishedSalary({ strict_employer_salary_only: true, require_published_salary: false }), false,
  'new key takes precedence when both keys are present');
assert.equal(requirePublishedSalary({ strict_employer_salary_only: false, require_published_salary: true }), true);
assert.ok(PORTAL_TOP_LEVEL_KEYS.includes('require_published_salary'));
assert.ok(PORTAL_TOP_LEVEL_KEYS.includes('strict_employer_salary_only'));
assert.equal(admitPluginJobs([{
  url: 'https://jobs.example.test/plugin', title: 'Engineer', salary: { min: 90000, max: 100000 },
}], { id: 'test', jobPostings: true, config: { require_published_salary: true } }).jobs.length, 0,
'plugin salary with unverifiable provenance fails closed');
assert.equal(admitPluginJobs([{
  url: 'https://jobs.example.test/plugin-published', title: 'Engineer', salary: { min: 90000, max: 100000, published: true },
}], { id: 'test', jobPostings: true, config: { require_published_salary: true } }).jobs.length, 0,
'a plugin assertion without source text does not establish provenance');

const ordinaryRangeFilter = buildSalaryFilter({ min: 100000, max: 120000, currency: 'EUR' });
assert.equal(ordinaryRangeFilter(undefined), true, 'legacy salary_filter keeps its missing-data behavior');
assert.equal(ordinaryRangeFilter({ min: 90000, max: 110000, currency: 'EUR' }), true);
assert.equal(ordinaryRangeFilter({ min: 70000, max: 90000, currency: 'EUR' }), false);

console.log('published-salary: all assertions passed');
