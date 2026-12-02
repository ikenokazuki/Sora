import { expect, test } from 'bun:test';
import {
  cameoCountryToIso2,
  fipsToIso2,
  iso3ToIso2,
  normalizeProviderCountryCode,
} from './geo_codes.js';

test('converts ISO3 to ISO2 without fallback guessing', () => {
  expect(iso3ToIso2('KOR')).toBe('KR');
  expect(iso3ToIso2('JPN')).toBe('JP');
  expect(iso3ToIso2('kor')).toBe('KR');
  expect(iso3ToIso2('XXX')).toBeUndefined();
});

test('converts FIPS 10-4 to ISO2 and keeps KS distinct from KR', () => {
  expect(fipsToIso2('KS')).toBe('KR');
  expect(fipsToIso2('JA')).toBe('JP');
  expect(fipsToIso2('FR')).toBe('FR');
  expect(fipsToIso2('XX')).toBeUndefined();
});

test('converts CAMEO country codes to ISO2', () => {
  expect(cameoCountryToIso2('KOR')).toBe('KR');
  expect(cameoCountryToIso2('JPN')).toBe('JP');
});

test('normalizes provider country codes at provider boundaries', () => {
  expect(normalizeProviderCountryCode('gdelt_geo', 'KS')).toBe('KR');
  expect(normalizeProviderCountryCode('iso3', 'KOR')).toBe('KR');
  expect(normalizeProviderCountryCode('gdelt_geo', 'KOR')).toBe('KR');
  expect(normalizeProviderCountryCode('gdacs', 'KOR')).toBe('KR');
  expect(normalizeProviderCountryCode('iso3', 'XXX')).toBeUndefined();
});

test('maps every FIPS 10-4 code in the table to the right country (audit C2)', () => {
  // FIPS 10-4 は ISO 3166 と違う。AU はオーストリア（オーストラリアは AS）、ES はエルサルバドル（スペインは SP）など
  const pairs: Record<string, string> = {
    KS: 'KR', JA: 'JP', FR: 'FR', US: 'US', TW: 'TW', ID: 'ID', CH: 'CN', RS: 'RU', GM: 'DE', UK: 'GB', IT: 'IT', CA: 'CA',
    AS: 'AU', BR: 'BR', IN: 'IN', MX: 'MX', TH: 'TH', VM: 'VN', RP: 'PH', MY: 'MY', SN: 'SG', NZ: 'NZ', SP: 'ES', NL: 'NL',
    BE: 'BE', SZ: 'CH', SW: 'SE', NO: 'NO', DA: 'DK', FI: 'FI', PL: 'PL', EZ: 'CZ', HU: 'HU', GR: 'GR', TU: 'TR', IS: 'IL',
    SA: 'SA', EG: 'EG', SF: 'ZA', NI: 'NG', KE: 'KE', AR: 'AR', CI: 'CL', CO: 'CO', PE: 'PE', VE: 'VE',
    AU: 'AT', ES: 'SV', SG: 'SN', ZA: 'ZM', NG: 'NE', PO: 'PT',
  };
  for (const [fips, iso2] of Object.entries(pairs)) expect([fips, fipsToIso2(fips)]).toEqual([fips, iso2]);
  // FIPS 10-4 に無い・3 文字の書き方は読まない（GDELT の行の国を推測しない）
  for (const code of ['VN', 'PH', 'CZ', 'CL', 'CHZ']) expect([code, fipsToIso2(code)]).toEqual([code, undefined]);
  expect(normalizeProviderCountryCode('gdelt_geo', 'AS')).toBe('AU');
  expect(normalizeProviderCountryCode('gdelt_geo', 'AU')).toBe('AT');
});
