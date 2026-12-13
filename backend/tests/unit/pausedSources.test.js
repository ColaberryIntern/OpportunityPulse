// classifySource / describePausedSources: the one definition of "paused" shared by
// the source health monitor and the daily digest. sbir_gov failed 228 runs in a row
// before it was paused; a pause must be announced with its reason, never silent.

jest.mock('../../src/models', () => ({ DataSource: { findAll: jest.fn() } }));

const { DataSource } = require('../../src/models');
const { classifySource, describePausedSources, listPausedSources } = require('../../src/ingestion/pausedSources');
const { buildSummaryParagraph } = require('../../src/emailDigest/richDigest.service');

const failed = { status: 'failed' };
const ok = { status: 'success' };
const sbirPaused = { name: 'sbir_gov', enabled: false, config: { pausedReason: 'sbir.gov API returns HTTP 403 to every request since 2026-08-14' } };

describe('classifySource', () => {
  test('paused: disabled with a recorded reason', () => {
    expect(classifySource(sbirPaused, [failed, failed, failed], 3)).toBe('paused');
  });
  test('disabled without a reason is not announced as paused', () => {
    expect(classifySource({ enabled: false, config: {} }, [], 3)).toBe('disabled');
  });
  test('failing: enabled with a full streak of failures', () => {
    expect(classifySource({ enabled: true, config: {} }, [failed, failed, failed], 3)).toBe('failing');
  });
  test('healthy: one success inside the window breaks the streak', () => {
    expect(classifySource({ enabled: true, config: {} }, [failed, ok, failed], 3)).toBe('healthy');
  });
  test('boundary: fewer logs than the threshold is not a streak', () => {
    expect(classifySource({ enabled: true, config: {} }, [failed, failed], 3)).toBe('healthy');
  });
});

describe('describePausedSources', () => {
  test('none -> empty string', () => {
    expect(describePausedSources([])).toBe('');
    expect(describePausedSources(undefined)).toBe('');
  });
  test('one paused source names it and its reason', () => {
    expect(describePausedSources([sbirPaused])).toBe(
      'Paused source: sbir_gov (sbir.gov API returns HTTP 403 to every request since 2026-08-14).',
    );
  });
  test('two paused sources are pluralised and joined', () => {
    const line = describePausedSources([sbirPaused, { name: 'x', config: { pausedReason: 'r' } }]);
    expect(line).toMatch(/^Paused sources: sbir_gov \(.+\); x \(r\)\.$/);
  });
});

describe('listPausedSources', () => {
  test('returns only disabled rows that carry a reason', async () => {
    DataSource.findAll.mockResolvedValue([sbirPaused, { name: 'old', enabled: false, config: {} }]);
    const rows = await listPausedSources();
    expect(DataSource.findAll).toHaveBeenCalledWith({ where: { enabled: false } });
    expect(rows.map((r) => r.name)).toEqual(['sbir_gov']);
  });
});

describe('digest summary', () => {
  const base = { todayCounts: { byType: {}, total: 0 }, bonfireContracts: [], strategicClusters: [] };
  test('says SBIR is paused, with the reason', () => {
    const text = buildSummaryParagraph({ ...base, pausedSources: [sbirPaused] });
    expect(text).toMatch(/Paused source: sbir_gov \(sbir\.gov API returns HTTP 403/);
  });
  test('says nothing about pauses when none are paused', () => {
    expect(buildSummaryParagraph({ ...base, pausedSources: [] })).not.toMatch(/Paused/);
  });
});
