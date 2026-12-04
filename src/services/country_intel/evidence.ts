import { createHash } from 'node:crypto';
import type { CountryEvidence, RegionIdentity } from './types.js';

export type EvidenceInput = Omit<CountryEvidence, 'id' | 'regionId' | 'retrievedAt' | 'contentHash'> & {
  content?: string;
};

export function canonicalizeEvidenceUrl(url: string): string {
  const canonical = new URL(url);
  const parameters = [...canonical.searchParams]
    .filter(([name]) => {
      const normalizedName = name.toLowerCase();
      return !normalizedName.startsWith('utm_') && normalizedName !== 'fbclid' && normalizedName !== 'gclid';
    })
    .sort(([leftName, leftValue], [rightName, rightValue]) =>
      leftName < rightName ? -1 : leftName > rightName ? 1 : leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0);

  canonical.search = '';
  for (const [name, value] of parameters) canonical.searchParams.append(name, value);
  canonical.hash = '';
  return canonical.toString();
}

// Bun の Date.parse が読まない地域の時刻の略号のうち、意味が 1 つに決まるもの（IST・BST・CST などは国で違うので入れない）
const ZONE_OFFSETS: Readonly<Record<string, string>> = {
  JST: '+0900', KST: '+0900', HKT: '+0800', SGT: '+0800', AWST: '+0800', ACST: '+0930', AEST: '+1000', AEDT: '+1100',
  NZST: '+1200', NZDT: '+1300', WET: '+0000', WEST: '+0100', CET: '+0100', CEST: '+0200', EET: '+0200', EEST: '+0300', MSK: '+0300',
};

// 国で意味の違う略号。Date.parse は CST を米国中部と読む（中国・キューバの CST もある）ので、読まずに空にする
const AMBIGUOUS_ZONES: ReadonlySet<string> = new Set(['CST', 'IST', 'BST']);
// 時差の書いてある日時（末尾の Z・±hh:mm・±hhmm・UT/UTC/GMT・米国の略号。後ろの「(JST)」などの注は許す）
const HAS_ZONE = /(?:Z|[+-]\d{2}:?\d{2}|\b(?:UTC?|GMT|[ECMP][SD]T))(?:\s*\([^)]*\))?$/iu;

/**
 * フィードの日付（RFC 822・ISO 8601 など）を ISO 8601（UTC）にする。読めなければ undefined（その日付は空にする）。
 * 時差の無い日時（"2026-12-01 10:00:00"）は、どこの時刻か分からず、Date.parse はサーバーの時間帯で読むので、空にする（日付だけは UTC の決まり）
 */
export function feedDateToIso(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  const zone = trimmed?.match(/\b[A-Z]{3,4}$/u)?.[0];
  if (!trimmed || (zone && AMBIGUOUS_ZONES.has(zone))) return undefined;
  const text = zone && ZONE_OFFSETS[zone] ? trimmed.slice(0, -zone.length) + ZONE_OFFSETS[zone] : trimmed;
  if (!HAS_ZONE.test(text) && !/^\d{4}-\d{2}-\d{2}$/u.test(text)) return undefined;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

const COUNTRY_SECOND_LEVEL_LABELS = new Set(['ac', 'co', 'com', 'edu', 'gov', 'net', 'org', 'mil']);

export function canonicalPublisherDomain(url: string): string | undefined {
  try {
    const hostname = new URL(canonicalizeEvidenceUrl(url)).hostname.toLowerCase().replace(/^www\./u, '');
    const labels = hostname.split('.').filter(Boolean);
    if (labels.length < 3) return hostname || undefined;
    const topLevel = labels.at(-1)!;
    const secondLevel = labels.at(-2)!;
    if (topLevel.length === 2) {
      return COUNTRY_SECOND_LEVEL_LABELS.has(secondLevel) ? labels.slice(-3).join('.') : hostname;
    }
    return hostname;
  } catch {
    return undefined;
  }
}

export function hashEvidenceContent(text: string): string {
  const normalized = normalizeEvidenceContent(text) ?? '';
  return createHash('sha256').update(normalized).digest('hex');
}

function normalizeEvidenceContent(text: string | undefined): string | undefined {
  const normalized = text?.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  return normalized || undefined;
}

export function normalizeEvidence(
  input: EvidenceInput,
  region: RegionIdentity,
  now: Date,
): CountryEvidence {
  const { content: inputContent, url, ...evidence } = input;
  const canonicalUrl = canonicalizeEvidenceUrl(url);
  const content = normalizeEvidenceContent(inputContent) ?? normalizeEvidenceContent(input.excerpt);
  const contentHash = content === undefined ? undefined : hashEvidenceContent(content);
  const idMaterial = [region.id, canonicalUrl, input.publishedAt ?? '', contentHash ?? ''].join('\n');

  return {
    ...evidence,
    id: `evd_${createHash('sha256').update(idMaterial).digest('hex').slice(0, 20)}`,
    regionId: region.id,
    url: canonicalUrl,
    retrievedAt: now.toISOString(),
    contentHash,
  };
}

function componentRoots(items: CountryEvidence[]): number[] {
  const parents = items.map((_, index) => index);
  const find = (index: number): number => {
    if (parents[index] !== index) parents[index] = find(parents[index]);
    return parents[index];
  };
  const union = (left: number, right: number): void => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parents[rightRoot] = leftRoot;
  };
  const urls = new Map<string, number>();
  const contentHashes = new Map<string, number>();
  for (const [index, item] of items.entries()) {
    const canonicalUrl = canonicalizeEvidenceUrl(item.url);
    const matchingUrl = urls.get(canonicalUrl);
    if (matchingUrl !== undefined) union(matchingUrl, index);
    urls.set(canonicalUrl, index);
    if (item.contentHash !== undefined) {
      const contentKey = `${item.contentHash}\u0000${canonicalPublisherDomain(item.url) ?? 'unknown'}`;
      const matchingContent = contentHashes.get(contentKey);
      if (matchingContent !== undefined) union(matchingContent, index);
      contentHashes.set(contentKey, index);
    }
  }
  return items.map((_, index) => find(index));
}

export function deduplicateEvidence(items: CountryEvidence[]): CountryEvidence[] {
  const roots = componentRoots(items);
  const firstByComponent = new Map<number, number>();
  for (const index of items.keys()) {
    const component = roots[index];
    if (!firstByComponent.has(component)) firstByComponent.set(component, index);
  }
  return items.filter((_, index) => firstByComponent.get(roots[index]) === index);
}

/**
 * 重複排除と同時に旧ID→代表IDの対応を返す。本文・イベント・指標の
 * 参照統一に使う。代表は各連結成分の先頭レコード。
 */
export function deduplicateEvidenceWithRemap(items: CountryEvidence[]): {
  evidence: CountryEvidence[];
  remap: Map<string, string>;
} {
  const evidence = deduplicateEvidence(items);
  const roots = componentRoots(items);
  const representativeByComponent = new Map<number, string>();
  for (const [index, item] of items.entries()) {
    const component = roots[index];
    if (!representativeByComponent.has(component)) representativeByComponent.set(component, item.id);
  }
  const remap = new Map<string, string>();
  for (const [index, item] of items.entries()) {
    remap.set(item.id, representativeByComponent.get(roots[index])!);
  }
  return { evidence, remap };
}
