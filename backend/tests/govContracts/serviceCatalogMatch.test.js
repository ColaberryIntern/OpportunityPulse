// Service-catalog matcher (drives state/local relevance) and its effect on
// gov contract scoring. Pure functions, no I/O.

const { matchServices, normalize } = require('../../src/govContracts/serviceCatalogMatch.service');
const { scoreGovContract } = require('../../src/govContracts/govContractScoring.service');

describe('matchServices', () => {
  it('matches the phrasing state buyers actually use', () => {
    const m = matchServices({ title: 'IT Staff Augmentation Services' });
    expect(m.relevant).toBe(true);
    expect(m.topServiceId).toBe('staff_augmentation');
    expect(m.inferredNaics).toBe('541512');
  });

  it('ranks multi-service matches and caps the score at 100', () => {
    const m = matchServices({ title: 'Business Intelligence and Data Warehouse Modernization' });
    expect(m.services[0].id).toBe('managed_data_bi');
    expect(m.score).toBeLessThanOrEqual(100);
    for (const s of m.services) expect(s.score).toBeLessThanOrEqual(100);
  });

  it.each(['Janitorial Services for Rest Areas', 'Road Salt Supply', '', null])(
    'is not relevant for out-of-catalog work: %p',
    (title) => {
      const m = matchServices({ title });
      expect(m.relevant).toBe(false);
      expect(m.inferredNaics).toBeNull();
    },
  );

  it('does not score the same words twice via a shorter overlapping term', () => {
    const once = matchServices({ title: 'data warehouse' });
    const twice = matchServices({ title: 'data warehouse data warehouse' });
    expect(twice.strongHits.length).toBe(once.strongHits.length);
  });

  it('normalizes case and punctuation', () => {
    expect(normalize('IT-Staff, Augmentation!')).toEqual(normalize('it staff augmentation'));
  });
});

describe('scoreGovContract with a service match', () => {
  const title = 'IT Staff Augmentation Services';
  const match = {
    score: 45,
    inferredNaics: '541512',
    services: [{ id: 'staff_augmentation', name: 'IT Staff Augmentation', score: 45 }],
  };

  it('lifts a state bid the AI vocabulary alone scored near zero', () => {
    const plain = scoreGovContract({ title, source_data: {} });
    const matched = scoreGovContract({ title, source_data: { serviceMatch: match } });
    expect(matched.fit_score).toBeGreaterThan(plain.fit_score);
    expect(matched.sub_scores.ai_alignment).toBe(45);
    expect(matched.naics_inferred).toBe(true);
    expect(matched.matched_services).toEqual(['IT Staff Augmentation']);
  });

  it('never overrides a NAICS code the buyer actually published', () => {
    const out = scoreGovContract({ title, source_data: { naicsCode: '236220', serviceMatch: match } });
    expect(out.naics_inferred).toBe(false);
    expect(out.sub_scores.naics).toBe(scoreGovContract({ title, source_data: { naicsCode: '236220' } }).sub_scores.naics);
  });

  it('leaves SAM.gov rows (no serviceMatch) unchanged', () => {
    const out = scoreGovContract({ title, source_data: { naicsCode: '541512' } });
    expect(out.naics_inferred).toBe(false);
    expect(out.matched_services).toEqual([]);
  });

  it('ignores a malformed serviceMatch instead of throwing', () => {
    expect(() => scoreGovContract({ title, source_data: { serviceMatch: 'oops' } })).not.toThrow();
    expect(scoreGovContract({ title, source_data: { serviceMatch: { score: 'NaN' } } }).sub_scores.ai_alignment)
      .toBeGreaterThanOrEqual(0);
  });
});
