import { describe, expect, test } from 'bun:test';
import { checkEudr } from './eudr.js';
import { EUDR_ANNEX_ROWS } from './eudr_annex.js';
import { TradeInputError } from './trade.js';

const status = (cnCode: string, extra: Omit<Parameters<typeof checkEudr>[0], 'cnCode'> = {}) => checkEudr({ cnCode, ...extra }).status;

describe('checkEudr: CN の番号が EUDR の附属書 I の対象かを決める', () => {
  test('ex でも除外つきでもない行（コーヒー・チョコレート）は、聞かずに対象', () => {
    const out = checkEudr({ cnCode: '0901.21.00' });
    expect(out).toMatchObject({ status: 'in_scope', cnCode: '09012100', annexVersion: '2026-09-18', inputCompleteness: 'complete' });
    expect(out.matches).toEqual([expect.objectContaining({ code: '0901', ex: false, commodity: 'coffee', appliesFrom: '2026-12-30' })]);
    expect(out.missingInputs).toBeUndefined();
    expect(status('1806 32 10')).toBe('in_scope');
  });

  test('ex の行は、産品を使っているかと除外に当たるかを聞き、答えで対象か対象外に決まる', () => {
    const ask = checkEudr({ cnCode: '4419.90.00' });
    expect(ask).toMatchObject({ status: 'needs_confirmation', inputCompleteness: 'partial', missingInputs: ['usesCommodity', 'exclusion'] });
    expect(ask.clarifyingQuestions).toHaveLength(2);
    // 何が産品でないか（竹・籐）と、除外の中身（中古品）を、質問の文で言う
    expect(ask.clarifyingQuestions![0]).toContain('竹');
    expect(ask.clarifyingQuestions![1]).toContain('used = 中古品');
    expect(ask.clarifyingQuestions![1]).toContain('none');
    expect(status('4419.90.00', { usesCommodity: true })).toBe('needs_confirmation');
    expect(checkEudr({ cnCode: '4419.90.00', usesCommodity: true }).missingInputs).toEqual(['exclusion']);
    expect(status('4419.90.00', { usesCommodity: true, exclusion: 'none' })).toBe('in_scope');
    expect(status('4419.90.00', { usesCommodity: false })).toBe('out_of_scope');
    expect(status('4419.90.00', { exclusion: 'used' })).toBe('out_of_scope');
  });

  test('除外の無い ex の行（新品のタイヤ・牛肉）は、除外を聞かない', () => {
    expect(checkEudr({ cnCode: '4011.10.00' }).missingInputs).toEqual(['usesCommodity']);
    expect(status('4011.10.00', { usesCommodity: true })).toBe('in_scope');
    expect(status('0202.30.90', { usesCommodity: true })).toBe('in_scope');
  });

  test('ex でない行に除外があれば（カカオの殻の廃棄物）、除外だけを聞く', () => {
    expect(checkEudr({ cnCode: '1802.00.00' }).missingInputs).toEqual(['exclusion']);
  });

  test('どの行にもかかる除外（見本など）は聞かずに注で伝え、答えがあれば対象外にする', () => {
    expect(checkEudr({ cnCode: '0901.21.00' }).notes.join('')).toContain('見本');
    expect(status('0901.21.00', { exclusion: 'sample' })).toBe('out_of_scope');
  });

  test('附属書 I に無い番号と、2026-09-18 の改正で消えた品（牛革・コンベヤベルト・4016・播種用の大豆・更生タイヤ）は載っていない', () => {
    for (const code of ['6912.00.29.90', '4104.11.10', '4107.11.11', '4010.12.00', '4016.99.97', '1201.10.00', '4012.11.00', '9401.99.90', '0206.80.10']) {
      const out = checkEudr({ cnCode: code });
      expect({ code, status: out.status, matches: out.matches }).toEqual({ code, status: 'not_listed', matches: [] });
    }
  });

  test('行の番号の末尾の 00 は「そこから先に分かれない」なので、6 桁でも同じ行に当たる', () => {
    for (const code of ['0206.21', '0206.21.00', '0206.21.00.00']) expect(checkEudr({ cnCode: code }).matches.map((m) => m.code), code).toEqual(['0206 21 00']);
    expect(checkEudr({ cnCode: '1518.00.95' }).matches.map((m) => m.code)).toEqual(['1518 00']);
    expect(checkEudr({ cnCode: '4703.21' }).matches.map((m) => m.code)).toEqual(['47']);
  });

  test('番号が行より粗いときは、対象とも対象外とも言わず、細かい番号を聞く', () => {
    for (const [code, rows] of [['4012.90', ['4012 90 30']], ['4012', ['4012 90 30']], ['2916.19', ['2916 19 10']], ['9401.91', ['9401 91 90']], ['1513', ['1513 21', '1513 29']]] as const) {
      const out = checkEudr({ cnCode: code });
      expect(out.status, code).toBe('needs_confirmation');
      expect(out.missingInputs, code).toEqual(['cnCode']);
      expect(out.matches, code).toEqual([]);
      expect(out.narrowerRows!.map((r) => r.code), code).toEqual([...rows]);
      for (const r of rows) expect(out.clarifyingQuestions!.join(''), code).toContain(r);
    }
    // 産品を使っていないと分かっていれば、細かい番号が無くても対象外
    expect(status('4012.90', { usesCommodity: false })).toBe('out_of_scope');
    // 産品を使っていても、番号が粗いままでは決めない
    expect(status('4012.90', { usesCommodity: true, exclusion: 'none' })).toBe('needs_confirmation');
  });

  test('行に無い除外を答えても、対象外にしない（除外は行ごとに違う）。全体の除外はどの行でも効く', () => {
    // 医薬品の除外は 2905 17 00 にはあり、2905 16 には無い。中古品の除外は 4407 にはあり、4408（突板）には無い
    expect(status('2905.17.00', { usesCommodity: true, exclusion: 'medicinal' })).toBe('out_of_scope');
    for (const [code, exclusion] of [['2905.16.00', 'medicinal'], ['4408.10.15', 'used'], ['4011.10.00', 'used']] as const) {
      const out = checkEudr({ cnCode: code, usesCommodity: true, exclusion });
      expect(out.status, code).toBe('in_scope');
      expect(out.impactExplanation, code).toContain('この行の除外ではない');
    }
    for (const exclusion of ['sample', 'waste_only', 'produced_before_2023_06_29'] as const) {
      expect(status('4011.10.00', { usesCommodity: true, exclusion }), exclusion).toBe('out_of_scope');
    }
    // 番号が粗いと、どの行の除外か決まらないので、番号を聞く
    expect(checkEudr({ cnCode: '2905', usesCommodity: true, exclusion: 'medicinal' })).toMatchObject({ status: 'needs_confirmation', missingInputs: ['cnCode'] });
    expect(status('2905', { exclusion: 'sample' })).toBe('out_of_scope');
    // 旧木材規則の木材は、古い品でも旧規則が残る
    expect(checkEudr({ cnCode: '4407.11.90', usesCommodity: true, exclusion: 'produced_before_2023_06_29' }).impactExplanation).toContain('995/2010');
  });

  test('古紙の除外は「だけから作った品」と聞く（新しいパルプが混ざれば、その分は対象）', () => {
    const question = checkEudr({ cnCode: '4819.10.00' }).clarifyingQuestions![1];
    expect(question).toMatch(/recovered = 回収した古紙・くず（waste and scrap）だけから作った品（新しいパルプなどが混ざれば、その分は対象）/);
  });

  test('申告する人: EU の消費者へ直接売るときは売り手だと言う。生産の日は原料の収穫などの日だと言う', () => {
    const out = checkEudr({ cnCode: '0901.21.00' });
    expect(out.nextActions.join('')).toMatch(/消費者へ直接売るときは、.*売り手/);
    expect(out.nextActions.join('')).toContain('第 7 条');
    expect(out.notes.join('')).toMatch(/生産は、原料の栽培・収穫・伐採・飼育/);
  });

  test('附属書 I に無くても、同じ 4 桁に行があれば、古い番号・米国の番号でないかを確かめさせる', () => {
    // 9403 90 30 は 2022 年より前の番号（今の 9403 91）。9401.91.15 は米国の 8 桁
    for (const [code, row] of [['9403.90.30', '9403 91'], ['9401.91.15', '9401 91 90'], ['0102.31.00', '0102 21']] as const) {
      const out = checkEudr({ cnCode: code });
      expect(out.status, code).toBe('not_listed');
      expect(out.impactExplanation, code).toContain(row);
      expect(out.impactExplanation, code).toContain('今の CN の番号か');
    }
    expect(checkEudr({ cnCode: '6912.00.29' }).impactExplanation).not.toContain('今の CN の番号か');
  });

  test('生きた牛（0102）は、注 1 のとおり 0102 21・0102 29 だけ（水牛・そのほかの牛は載っていない）', () => {
    expect(status('0102.21.10', { usesCommodity: true })).toBe('in_scope');
    expect(status('0102.29.91', { usesCommodity: true })).toBe('in_scope');
    for (const code of ['0102.31.00', '0102.39.10', '0102.90.20']) expect(status(code, { usesCommodity: true }), code).toBe('not_listed');
    expect(checkEudr({ cnCode: '0102' }).narrowerRows!.map((r) => r.code)).toEqual(['0102 21', '0102 29']);
  });

  test('適用日: 2027-12-30 からの行は、規則の適用日でなくその日を言う。小さい事業者の日は、旧木材規則の品だけ早い', () => {
    const coffee = checkEudr({ cnCode: '2101.11.00' });
    expect(coffee.matches[0].appliesFrom).toBe('2027-12-30');
    expect(coffee.matches[0].appliesFromSmall).toBe('2027-12-30');
    expect(coffee.impactExplanation).toContain('2027-12-30');
    expect(coffee.impactExplanation).not.toContain('2026-12-30');
    const beans = checkEudr({ cnCode: '0901.11.00' });
    expect(beans.matches[0]).toMatchObject({ appliesFrom: '2026-12-30', appliesFromSmall: '2027-06-30' });
    // 旧木材規則 (EU) No 995/2010 の附属書の品は、小さい事業者も 2026-12-30 から（第 38 条 3）。同じ木材でも、附属書に無い 4419・9401 は 2027-06-30
    for (const [code, small] of [['4407.11.90', '2026-12-30'], ['4819.10.00', '2026-12-30'], ['9403.60.10', '2026-12-30'], ['4419.90.00', '2027-06-30'], ['9401.61.00', '2027-06-30']] as const) {
      expect(checkEudr({ cnCode: code }).matches[0], code).toMatchObject({ appliesFrom: '2026-12-30', appliesFromSmall: small });
    }
  });

  test('対象か、対象かもしれないときだけ、要ることを挙げる', () => {
    expect(checkEudr({ cnCode: '0901.21.00' }).nextActions.join('')).toContain('デューデリジェンス申告書');
    expect(checkEudr({ cnCode: '6912.00.29' }).nextActions.join('')).not.toContain('デューデリジェンス申告書');
  });

  test('点・空白・全角の番号は同じ答え。読めない番号は、判定せず入力の誤り', () => {
    const base = checkEudr({ cnCode: '44199000' });
    for (const code of ['4419.90.00', '4419 90 00', '４４１９．９０．００', ' 4419-90-00 ']) expect(checkEudr({ cnCode: code }), code).toEqual(base);
    for (const code of ['', 'abc', '44', '441', '44199', '4419900', '44199000001', 'CN2026: 4419', '4419 / 4421']) expect(() => checkEudr({ cnCode: code }), code).toThrow(TradeInputError);
  });

  test('表のどの行も、自分の番号で当たり、質問の文が作れる（訳の無い除外・産品が無い）', () => {
    for (const row of EUDR_ANNEX_ROWS.filter((r) => r.code.length >= 4 && r.code !== '0102')) {
      const out = checkEudr({ cnCode: row.code });
      expect(out.matches.map((m) => m.description), row.code).toContain(row.text);
      expect(JSON.stringify(out), row.code).not.toContain('undefined');
      expect(checkEudr({ cnCode: row.code, usesCommodity: true, exclusion: 'none' }).status, row.code).toBe('in_scope');
    }
  });
});
