import { describe, expect, test } from 'bun:test';
import { regionMentionNeedles, textMentionsRegion, upgradeCandidateWithBody } from './region_link.js';
import { resolveRegion } from './region.js';
import type { RegionIdentity } from './types.js';
const CN: RegionIdentity = { id: 'country:CN', name: 'China', countryCode: 'CN', languages: [], aliases: [], confidence: 'high' };
describe('multilingual mention detection (generic ICU, no country tables)', () => {
  test('needles include display names in evidence language', () => {
    expect(regionMentionNeedles(CN, ['zh'])).toContain('中国');
    expect(regionMentionNeedles(CN, [])).toContain('China');
    expect(regionMentionNeedles(CN, ['xx-invalid'])).toContain('China');
  });
  test('latin matching is case-insensitive, CJK is substring', () => {
    expect(textMentionsRegion('CHINA economy grows', CN, [])).toBe(true);
    expect(textMentionsRegion('中国经济形势', CN, ['zh'])).toBe(true);
    expect(textMentionsRegion('今日の出来事', CN, ['zh'])).toBe(false);
    expect(textMentionsRegion(undefined, CN, [])).toBe(false);
  });
  test('body confirmation upgrades candidates only', () => {
    expect(upgradeCandidateWithBody('candidate', '中国经济形势', CN, ['zh'])?.link).toBe('related');
    expect(upgradeCandidateWithBody('candidate', '今日の出来事', CN, ['zh'])).toBeUndefined();
    expect(upgradeCandidateWithBody('unknown', '中国经济形势', CN, ['zh'])).toBeUndefined();
    expect(upgradeCandidateWithBody('direct', '中国经济形势', CN, ['zh'])).toBeUndefined();
  });
});

describe('国の名前は語の単位で照らし、2 文字の符号は別名に挙げたものだけ（再監査 D-6）', () => {
  const mentions = (text: string, region: string) => textMentionsRegion(text, resolveRegion(region));
  test('ほかの語の中の国の名前に当たらない', () => {
    expect(mentions('A woman is killed in a shark attack', 'Oman')).toBe(false);
    expect(mentions('Roman artefacts are found in Romania', 'Oman')).toBe(false);
    expect(mentions('Floods hit Somalia', 'Mali')).toBe(false);
    expect(mentions('A tornado strikes Indiana', 'India')).toBe(false);
    expect(mentions('Nigeria holds elections', 'Niger')).toBe(false);
  });
  test('国の名前と、名前に続く形（Russian・Japanese・Omani・Malians・Iranian）には当たる。CJK の文の中のラテン文字も当たる', () => {
    expect(mentions('Russian forces strike Kharkiv', 'Russia')).toBe(true);
    expect(mentions('South Korean President announces cabinet', 'South Korea')).toBe(true);
    expect(mentions('Japanese government statement', 'Japan')).toBe(true);
    expect(mentions('Omani officials meet', 'Oman')).toBe(true);
    expect(mentions('Malians vote', 'Mali')).toBe(true);
    expect(mentions('Iranian officials say', 'Iran')).toBe(true);
    expect(mentions("India's rupee falls", 'India')).toBe(true);
    expect(mentions('米国とJapanが協議', 'Japan')).toBe(true);
  });
  test('2 文字の符号は、ふつうの略語（AI・IT・TV）に当たらない。US・U.S. は当たり、小文字の us には当たらない', () => {
    expect(mentions('The AI company releases a new model', 'Anguilla')).toBe(false);
    expect(mentions('IT workers strike', 'Italy')).toBe(false);
    expect(mentions('TV ratings fall', 'Tuvalu')).toBe(false);
    expect(mentions('Hurricane hits Anguilla', 'Anguilla')).toBe(true);
    expect(mentions('U.S. inflation increases', 'US')).toBe(true);
    expect(mentions('US tourism rebounds', 'US')).toBe(true);
    expect(mentions('Tell us more about Busan', 'US')).toBe(false);
  });
});
