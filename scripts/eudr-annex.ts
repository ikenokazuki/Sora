/**
 * EUDR（規則 (EU) 2023/1115）の附属書 I の表 src/services/eudr_annex.ts を、EU 出版局の公式の窓口の統合版から作る。
 * 使い方:
 *   bun scripts/eudr-annex.ts --write   いちばん新しい統合版から表を作り直す
 *   bun scripts/eudr-annex.ts --check   今の表が、いちばん新しい統合版と同じかを確かめる（違えば終了コード 1）
 * 知らない除外の文・産品・読めない行があれば止まる（黙って飛ばすと、対象の品を「対象外」と答えるため）。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import type { EudrAnnexRow, EudrCommodity, EudrExclusion } from '../src/services/eudr_annex.js';

const OUT = new URL('../src/services/eudr_annex.ts', import.meta.url).pathname;
const SPARQL = 'https://publications.europa.eu/webapi/rdf/sparql';
const CELEX = 'http://publications.europa.eu/resource/celex/';

const COMMODITIES: Record<string, EudrCommodity> = {
  Cattle: 'cattle', Cocoa: 'cocoa', Coffee: 'coffee', 'Oil palm': 'oil_palm', Rubber: 'rubber', Soya: 'soya', Wood: 'wood',
};

/** 除外の文（括弧の中）の見分け方。訳は eudr.ts の EXCLUSION_JA。 */
const EXCLUSIONS: Array<[EudrExclusion, RegExp]> = [
  ['waste', /^not including waste as defined in Article 3, point \(1\), of Directive 2008\/98\/EC$/],
  ['used', /^not including used products and second-hand products$/],
  ['recovered', /^not including recovered \(waste and scrap\) products and products derived from recovered \(waste and scrap\) products$/],
  ['single_use_packing', /^not including single use packing material and packing containers used exclusively to support, protect or carry another product /],
  ['reusable_packing', /^not including packing material and packing containers clearly suitable for repetitive use used exclusively to support, protect or carry another product /],
  ['medicinal', /^not including products to the extent they are used in the manufacturing of medicinal products for human or veterinary use /],
  ['correspondence', /^not including items of correspondence and marketing and information materials exclusively accompanying another product /],
];

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** 表の 1 つの欄を、<br> ごとの行にする（改正の印 ►M3・◄ と注の番号は落とす）。 */
function cellLines(html: string): string[] {
  return html
    .replace(/<a [^>]*href="#[^>]*>[\s\S]*?<\/a>/g, '')
    .replace(/\s+/g, ' ')
    .replace(/<br ?\/?>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/[►▼][A-Z]\d*|◄/g, '\n')
    .split('\n')
    .map((line) => line.replace(/ ?\(\s*\)/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/** 行の頭の番号の並び（"ex 9403 30 , ex 9403 40 and ex 9403 91  Wooden…"）。 */
const CODES = /^((?:(?:ex )?\d{2,4}(?: \d{2}){0,3}(?: ?, ?| and )?)+) (?=\D)(.+)$/;

/** 欄が指す注の番号（"Oil palm (2)" の 2）。 */
const noteNumber = (cell: string) => /<a [^>]*href="#[^>]*>\s*\(<span[^>]*>(\d+)<\/span>/.exec(cell)?.[1];

export interface EudrAnnex {
  rows: EudrAnnexRow[];
  /** 産品の範囲の注（all は、どの行にもかかる除外） */
  notes: Partial<Record<EudrCommodity | 'all', string>>;
}

export function parseEudrAnnex(html: string): EudrAnnex {
  const start = html.indexOf('Relevant commodities and relevant products as referred to in Article 1');
  const table = start < 0 ? undefined : /<table[\s\S]*?<\/table>/.exec(html.slice(start))?.[0];
  if (!table?.includes('Relevant products')) throw new Error('附属書 I の表が見つかりません（本文の形が変わったか、別のページです）');
  const rows: EudrAnnexRow[] = [];
  /** 注の番号ごとの、それを指す欄 */
  const pointers: Array<[EudrCommodity | 'all', string]> = [];
  const noteTexts = new Map<string, string>();
  for (const [, tr] of table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
    if (/<td[^>]*colspan="2"/.test(tr)) {
      for (const [, n, text] of tr.matchAll(/<a id="[^"]*"\s*>\(<span[^>]*>(\d+)<\/span>\)\s*<\/a>([\s\S]*?)<\/div>/g)) noteTexts.set(n, cellLines(text.replace(/<\/p>/g, ' ')).join(' '));
      continue;
    }
    const cells = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]);
    if (cells.length !== 2) throw new Error(`附属書 I の行の欄が 2 つありません: ${tr.slice(0, 200)}`);
    const [name, products] = cells.map(cellLines);
    if (name[0] === 'Relevant commodity') {
      pointers.push(['all', noteNumber(cells[1]) ?? '（無し）']);
      continue;
    }
    const commodity = COMMODITIES[name.join(' ')];
    if (!commodity) throw new Error(`知らない産品です: ${name.join(' ')}`);
    const pointer = noteNumber(cells[0]);
    if (pointer) pointers.push([commodity, pointer]);
    let current: EudrAnnexRow[] = [];
    for (const line of products) {
      const note = /^\((.+)\)$/.exec(line)?.[1];
      if (note) {
        const applies = /^This provision shall apply from ?(\d{1,2}) ([A-Z][a-z]+) (\d{4})$/.exec(note);
        const exclusion = EXCLUSIONS.find(([, re]) => re.test(note))?.[0];
        if (current.length === 0 || (!applies && !exclusion)) throw new Error(`読めない注です: ${line}`);
        for (const r of current) {
          if (applies) r.appliesFrom = `${applies[3]}-${String(MONTHS.indexOf(applies[2]) + 1).padStart(2, '0')}-${applies[1].padStart(2, '0')}`;
          else r.exclusions.push(exclusion!);
        }
        continue;
      }
      const m = CODES.exec(line);
      if (!m) throw new Error(`番号の無い行です: ${line}`);
      const text = m[2].replace(/[’;]+$/, '').trim();
      current = m[1].split(/ ?, ?| and /).filter(Boolean).map((code) => ({
        code: code.replace(/\D/g, ''), ex: code.startsWith('ex '), commodity, text, exclusions: [],
      }));
      rows.push(...current);
    }
  }
  const notes: EudrAnnex['notes'] = {};
  for (const [target, n] of pointers) {
    const text = noteTexts.get(n);
    if (!text) throw new Error(`${target} が指す注 ${n} が見つかりません`);
    notes[target] = text;
  }
  return { rows, notes };
}

const quote = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

export function renderEudrAnnex(celex: string, url: string, { rows, notes }: EudrAnnex): string {
  const version = celex.replace(/^.*-(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
  const lines = rows.map((r) =>
    `  { code: ${quote(r.code)}, ex: ${r.ex}, commodity: ${quote(r.commodity)}, text: ${quote(r.text)}, exclusions: [${r.exclusions.map(quote).join(', ')}]${r.appliesFrom ? `, appliesFrom: ${quote(r.appliesFrom)}` : ''} },`);
  return `/**
 * EUDR（森林破壊防止規則、規則 (EU) 2023/1115）の附属書 I の表。scripts/eudr-annex.ts が作る（手で直さない）。
 * 出どころ: EU 出版局の統合版 ${celex}（${CELEX}${celex}）。© European Union
 * 統合版は参考の本文で、法的に正しいのは官報の本文。
 */
export type EudrCommodity = 'cattle' | 'cocoa' | 'coffee' | 'oil_palm' | 'rubber' | 'soya' | 'wood';
/** 行ごとの除外（その行にあるときだけ効く） */
export const EUDR_EXCLUSIONS = ['used', 'waste', 'recovered', 'single_use_packing', 'reusable_packing', 'medicinal', 'correspondence'] as const;
export type EudrExclusion = (typeof EUDR_EXCLUSIONS)[number];
/** どの行にもかかる除外（附属書 I の注 5・前書き、第 1 条 2） */
export const EUDR_GENERAL_EXCLUSIONS = ['sample', 'waste_only', 'produced_before_2023_06_29'] as const;

export interface EudrAnnexRow {
  /** CN の番号（数字だけ。2〜8 桁） */
  code: string;
  /** 「ex」: 番号の一部だけが対象 */
  ex: boolean;
  commodity: EudrCommodity;
  /** 公式の英語 */
  text: string;
  exclusions: EudrExclusion[];
  /** この行だけの適用日（無ければ規則の適用日） */
  appliesFrom?: string;
}

export const EUDR_ANNEX_VERSION = ${quote(version)};
/** 統合版の英語の本文（番号の URL〔…/resource/celex/…〕は、ブラウザの言語が日本語だけだと開けない） */
export const EUDR_ANNEX_SOURCE_URL = ${quote(url)};

export const EUDR_ANNEX_ROWS: EudrAnnexRow[] = [
${lines.join('\n')}
];

/** 産品の範囲の注（公式の英語。all は、どの行にもかかる除外） */
export const EUDR_ANNEX_NOTES: Partial<Record<EudrCommodity | 'all', string>> = {
${Object.entries(notes).map(([key, text]) => `  ${key}: ${quote(text)},`).join('\n')}
};
`;
}

async function latestCelex(): Promise<string> {
  const query = `PREFIX cdm: <http://publications.europa.eu/ontology/cdm#> SELECT DISTINCT ?celex WHERE { ?w cdm:resource_legal_id_celex ?celex . FILTER(STRSTARTS(STR(?celex), "02023R1115-")) } ORDER BY DESC(?celex) LIMIT 1`;
  const res = await fetch(`${SPARQL}?${new URLSearchParams({ query })}`, { headers: { accept: 'application/sparql-results+json' } });
  if (!res.ok) throw new Error(`統合版の一覧を取れません: HTTP ${res.status}`);
  const celex = ((await res.json()) as { results: { bindings: { celex: { value: string } }[] } }).results.bindings[0]?.celex.value;
  if (!celex) throw new Error('統合版が 1 つも見つかりません');
  return celex;
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode !== '--check' && mode !== '--write') {
    console.error('使い方: bun scripts/eudr-annex.ts --check | --write');
    process.exit(2);
  }
  const celex = await latestCelex();
  const res = await fetch(CELEX + celex, { headers: { accept: 'application/xhtml+xml', 'accept-language': 'eng' } });
  if (!res.ok) throw new Error(`${celex} の本文を取れません: HTTP ${res.status}`);
  const annex = parseEudrAnnex(await res.text());
  const { rows } = annex;
  const next = renderEudrAnnex(celex, res.url.replace(/^http:/, 'https:'), annex);
  if (mode === '--write') {
    writeFileSync(OUT, next);
    console.log(`${OUT}: ${celex}、${rows.length} 行`);
  } else if (readFileSync(OUT, 'utf8') !== next) {
    console.error(`附属書 I の表が、いちばん新しい統合版 ${celex}（${rows.length} 行）と違います。--write で作り直し、差分を確かめてください`);
    process.exit(1);
  } else {
    console.log(`同じ: ${celex}、${rows.length} 行`);
  }
}
