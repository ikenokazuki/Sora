import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, getDb } from '../../db.js';
import * as intelDb from './db.js';
import { normalizeEvidence } from './evidence.js';
import { ProviderHttpError, type CountryIntelProvider } from './provider_registry.js';
import { getPersistedCountryContext, researchCountryContext } from './report.js';

let directory: string;
let previousPath: string | undefined;
const now = () => new Date('2026-09-19T00:00:00Z');

beforeEach(() => {
  closeDb();
  previousPath = process.env.SORA_DB_PATH;
  directory = mkdtempSync(join(tmpdir(), 'intel-report-'));
  process.env.SORA_DB_PATH = join(directory, 'test.db');
});
afterEach(() => {
  closeDb();
  if (previousPath === undefined) delete process.env.SORA_DB_PATH;
  else process.env.SORA_DB_PATH = previousPath;
  rmSync(directory, { recursive: true, force: true });
});

function evidenceProvider(id: string, title: string, extra: Record<string, unknown> = {}): CountryIntelProvider {
  return {
    id, areas: ['media_activity', 'current_events'], latencyClass: 'near_realtime', defaultTtlSeconds: 60,
    async run(input) {
      return {
        items: [{
          evidence: normalizeEvidence({
            url: `https://news.example/${id}/1`, title, publisher: 'Example News',
            publisherCountry: 'US', eventCountry: 'KR', mentionedCountries: ['JP'],
            sourceType: 'international_media', publishedAt: '2026-09-18T00:00:00Z',
            excerpt: 'Japanese government statement quoted in Seoul', primarySource: false,
            latencyClass: 'near_realtime', ...extra,
          }, input.region, now()),
        }],
        coverage: ['media_activity'],
      };
    },
  };
}

describe('country report', () => {
  test('attaches signals and domain views without recommendations', async () => {
    const report = await researchCountryContext(
      { region: 'South Korea' },
      { providers: [evidenceProvider('gdelt', 'Protest rally in Seoul streets')], now, cache: null },
    );
    expect(report.signals.length).toBeGreaterThan(0);
    expect(report.signals.some((signal) => signal.key === 'protest_event_count')).toBe(true);
    expect(report.domains.content.attention.map((signal) => signal.key)).toContain('media_article_count');
    expect(report.domains.finance).toBeDefined();
    expect(report.domains.travel).toBeDefined();
    expect(report.domains.marketing).toBeDefined();
    expect(JSON.stringify({ signals: report.signals, domains: report.domains }).toLowerCase()).not.toContain('recommend');
  });

  test('treats empty query and blank topics as unspecified', async () => {
    const report = await researchCountryContext(
      { region: 'China', query: '', topics: [''] } as any,
      { providers: [], now, cache: null },
    );
    expect(report.region.countryCode).toBe('CN');
  });

  test('resolves a Japanese region name', async () => {
    const report = await researchCountryContext({ region: '台湾' }, { providers: [], now, cache: null });
    expect(report.region).toMatchObject({ id: 'country:TW', countryCode: 'TW', confidence: 'high' });
  });

  test('social input alone turns includeSocial on', async () => {
    const seen: Array<boolean | undefined> = [];
    const probe: CountryIntelProvider = {
      id: 'probe', areas: ['social_observations'], latencyClass: 'near_realtime', defaultTtlSeconds: 60,
      async run(input) { seen.push(input.request.includeSocial); return { items: [], coverage: ['social_observations'] }; },
    };
    const report = await researchCountryContext(
      { region: 'China', includeSocial: false, social: { platforms: ['weibo'] } },
      { providers: [probe], now, cache: null },
    );
    expect(seen).toEqual([true]);
    expect(report.limitations?.some((info) => info.code === 'social_not_requested')).toBe(false);
    seen.length = 0;
    await researchCountryContext({ region: 'China' }, { providers: [probe], now, cache: null });
    expect(seen).toEqual([false]);
  });

  test('assembles and persists a comprehensive evidence-backed report', async () => {
    const saveObservations = spyOn(intelDb, 'saveMetricObservations');
    let report: Awaited<ReturnType<typeof researchCountryContext>>;
    try {
      report = await researchCountryContext(
        { region: 'South Korea' },
        { providers: [evidenceProvider('gdelt', 'Meeting on trade agreement in Seoul')], now, cache: null },
      );
      // 問い合わせのたびの観測（ad_hoc）は、基準に使わないので書かない（書いても直後の掃除で消えるので、行の数では見分けられない）
      expect(saveObservations).not.toHaveBeenCalled();
    } finally {
      saveObservations.mockRestore();
    }
    expect(report.region.countryCode).toBe('KR');
    expect(report.keyEvents.length).toBeGreaterThan(0);
    expect(report.evidence.length).toBeGreaterThan(0);
    expect(getPersistedCountryContext(report.contextId, 'legacy')).toEqual(report);
    // 報告の時計（now）が古くても、保存した時刻から 90 日は読める。持ち主と大きさを記録し、読まない表には書かない
    const row = getDb().query('SELECT tenant_id, size, expires_at - created_at AS kept FROM intel_reports WHERE context_id = ?').get(report.contextId) as { tenant_id: string; size: number; kept: number };
    expect(row.tenant_id).toBe('legacy');
    expect(row.size).toBeGreaterThan(Buffer.byteLength(JSON.stringify(report)) - 1);
    expect(row.kept).toBe(90 * 86_400_000);
    for (const table of ['intel_metric_observations', 'intel_evidence', 'intel_events', 'intel_provider_runs', 'country_sources']) {
      expect([table, (getDb().query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n]).toEqual([table, 0]);
    }
  });
  test('returns partial report when a provider returns 429', async () => {
    const failing: CountryIntelProvider = {
      id: 'limited', areas: ['media_activity'], latencyClass: 'near_realtime', defaultTtlSeconds: 60,
      async run() { throw new ProviderHttpError(429); },
    };
    const report = await researchCountryContext(
      { region: 'KR' },
      { providers: [evidenceProvider('gdelt', 'Election rally in Seoul'), failing], now, cache: null },
    );
    expect(report.coverage.overall).toBe('partial');
    expect(report.providerCoverage).toContainEqual(expect.objectContaining({ status: 'rate_limited' }));
  });
  test('creates Japan projection without semantic scores', async () => {
    const report = await researchCountryContext(
      { region: 'KR' },
      { providers: [evidenceProvider('gdelt', 'Japanese government statement on trade quoted in Seoul')], now, cache: null },
    );
    expect(report.japan?.countryCode).toBe('JP');
    expect(JSON.stringify(report)).not.toMatch(/antiJapan|hostility|riskScore/i);
  });
});
