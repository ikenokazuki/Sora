import { describe, expect, test } from 'bun:test';
import { parseEudrAnnex, renderEudrAnnex } from './eudr-annex.js';

const cell = (inner: string) => `<td valign="top"><p class="tbl-norm">${inner}</p></td>`;
const row = (commodity: string, products: string) => `<tr>${cell(commodity)}${cell(products)}</tr>`;
const mark = '<span><a href="x" title="32026R2102: REPLACED"><span class="boldface">►M3</span></a></span>';
const end = '<span class="boldface"> ◄ </span>';
const applies = '(<span class="italics">This provision shall apply from 30 December 2027</span>)';
const GENERAL = '<tr><td colspan="2" ><div class="tbl-norm"><a id="E9" >(<span class="superscript">5</span>)   </a><p>This Regulation does not apply to samples.</p></div></td></tr>';
const page = (rows: string) =>
  `<p>ANNEX I</p><p>Relevant commodities and relevant products as referred to in Article 1</p><table><tr>${cell('Relevant commodity')}${cell('Relevant products <a href="#E9" >(<span class="superscript">5</span>)</a>')}</tr>${rows}${rows.includes('colspan') ? '' : GENERAL}</table><p>ANNEX II</p>`;

describe('EUDR の附属書 I を、統合版の HTML から読む', () => {
  test('行ごとに、番号・ex・産品・説明・除外・適用日に分ける（改正の印と注の番号は落とす）', () => {
    const html = page(
      row('Cocoa', `1801&nbsp; Cocoa beans, whole or broken<br/> 1802  Cocoa shells ${mark} <br/> (not including waste as defined in Article 3, point (1), of Directive 2008/98/EC) ${end}`)
      + row('Oil palm', `${mark} <br/> ex 1520 00  Crude glycerol that have been produced using oil palm’; <br/> (<span class="italics">This provision shall apply from30 December 2027</span>) ${end}`)
      + row('Wood', `ex 47  Pulp of wood <br/> (not including used products and second-hand products) <br/> ex 9406 10 00  Prefabricated buildings of wood`),
    );
    expect(parseEudrAnnex(html).rows).toEqual([
      { code: '1801', ex: false, commodity: 'cocoa', text: 'Cocoa beans, whole or broken', exclusions: [] },
      { code: '1802', ex: false, commodity: 'cocoa', text: 'Cocoa shells', exclusions: ['waste'] },
      { code: '152000', ex: true, commodity: 'oil_palm', text: 'Crude glycerol that have been produced using oil palm', exclusions: [], appliesFrom: '2027-12-30' },
      { code: '47', ex: true, commodity: 'wood', text: 'Pulp of wood', exclusions: ['used'] },
      { code: '94061000', ex: true, commodity: 'wood', text: 'Prefabricated buildings of wood', exclusions: [] },
    ]);
  });

  test('1 行に番号が並ぶ品は、番号ごとの行にする', () => {
    const { rows } = parseEudrAnnex(page(row('Wood', 'ex 9403 30 , ex 9403 40 and ex 9403 91  Wooden furniture, and parts thereof <br/> (not including used products and second-hand products)')));
    expect(rows.map((r) => r.code)).toEqual(['940330', '940340', '940391']);
    for (const r of rows) expect(r).toMatchObject({ ex: true, text: 'Wooden furniture, and parts thereof', exclusions: ['used'] });
  });

  test('表の最後の行にある注（産品の範囲・全体の除外）を、番号の付いた産品と結び付ける', () => {
    const note = (n: number, text: string) => `<div class="tbl-norm">${mark} <a id="E1${n}" >(<span class="superscript">${n}</span>)   </a><p class="inline-element">${text}</p>${end}</div>`;
    const notes = `<tr><td colspan="2" >${note(2, 'This Regulation applies to oil palm of <span class="italics">Elaeis</span> spp. (including Elaeis guineensis).')}${note(5, 'This Regulation does not apply to:</p><br/><p class="norm">(a)  Samples of products')}${note(6, 'Directive 2001/83/EC')}</td></tr>`;
    const html = page(row('Oil palm <a href="#E">(<span class="superscript">2</span>)</a>', 'ex 1511  Palm oil') + notes);
    expect(parseEudrAnnex(html)).toMatchObject({
      rows: [{ code: '1511', commodity: 'oil_palm' }],
      notes: { oil_palm: 'This Regulation applies to oil palm of Elaeis spp. (including Elaeis guineensis).', all: 'This Regulation does not apply to: (a) Samples of products' },
    });
    // 産品の欄が指す注が無ければ止める（産品の範囲を知らずに答えない）
    expect(() => parseEudrAnnex(page(row('Oil palm <a href="#E">(<span class="superscript">2</span>)</a>', 'ex 1511  Palm oil')))).toThrow('注 2');
  });

  test('知らない除外・知らない産品・表が無い本文は、黙って飛ばさず止める', () => {
    expect(() => parseEudrAnnex(page(row('Cocoa', '1801  Cocoa beans <br/> (not including anything new)')))).toThrow('not including anything new');
    expect(() => parseEudrAnnex(page(row('Maize', '1005  Maize')))).toThrow('Maize');
    expect(() => parseEudrAnnex('<p>Accept cookies</p>')).toThrow('附属書 I');
    expect(() => parseEudrAnnex(page(row('Cocoa', 'Cocoa beans without a code')))).toThrow('Cocoa beans without a code');
  });

  test('作るファイルは、同じ行から同じ中身になる（--check が比べられる）', () => {
    const annex = parseEudrAnnex(page(row('Coffee', `2101 11 00  Extracts of coffee <br/> ${applies}`)));
    const out = renderEudrAnnex('02023R1115-20260918', 'https://example.com/doc', annex);
    expect(out).toBe(renderEudrAnnex('02023R1115-20260918', 'https://example.com/doc', annex));
    expect(out).toContain("EUDR_ANNEX_VERSION = '2026-09-18'");
    expect(out).toContain("EUDR_ANNEX_SOURCE_URL = 'https://example.com/doc'");
    expect(out).toContain("{ code: '21011100', ex: false, commodity: 'coffee', text: 'Extracts of coffee', exclusions: [], appliesFrom: '2027-12-30' }");
  });
});
