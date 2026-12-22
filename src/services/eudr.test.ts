import { describe, expect, test } from 'bun:test';
import { checkEudr } from './eudr.js';
import { EUDR_ANNEX_ROWS } from './eudr_annex.js';
import { TradeInputError } from './trade.js';

const status = (cnCode: string, extra: { usesCommodity?: boolean; exclusionApplies?: boolean } = {}) => checkEudr({ cnCode, ...extra }).status;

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
    expect(ask).toMatchObject({ status: 'needs_confirmation', inputCompleteness: 'partial', missingInputs: ['usesCommodity', 'exclusionApplies'] });
    expect(ask.clarifyingQuestions).toHaveLength(2);
    // 何が産品でないか（竹・籐）と、除外の中身（中古品）を、質問の文で言う
    expect(ask.clarifyingQuestions![0]).toContain('竹');
    expect(ask.clarifyingQuestions![1]).toContain('中古');
    expect(status('4419.90.00', { usesCommodity: true })).toBe('needs_confirmation');
    expect(checkEudr({ cnCode: '4419.90.00', usesCommodity: true }).missingInputs).toEqual(['exclusionApplies']);
    expect(status('4419.90.00', { usesCommodity: true, exclusionApplies: false })).toBe('in_scope');
    expect(status('4419.90.00', { usesCommodity: false })).toBe('out_of_scope');
    expect(status('4419.90.00', { exclusionApplies: true })).toBe('out_of_scope');
  });

  test('除外の無い ex の行（新品のタイヤ・牛肉）は、除外を聞かない', () => {
    expect(checkEudr({ cnCode: '4011.10.00' }).missingInputs).toEqual(['usesCommodity']);
    expect(status('4011.10.00', { usesCommodity: true })).toBe('in_scope');
    expect(status('0202.30.90', { usesCommodity: true })).toBe('in_scope');
  });

  test('ex でない行に除外があれば（カカオの殻の廃棄物）、除外だけを聞く', () => {
    expect(checkEudr({ cnCode: '1802.00.00' }).missingInputs).toEqual(['exclusionApplies']);
  });

  test('どの行にもかかる除外（見本など）は聞かずに注で伝え、答えがあれば対象外にする', () => {
    expect(checkEudr({ cnCode: '0901.21.00' }).notes.join('')).toContain('見本');
    expect(status('0901.21.00', { exclusionApplies: true })).toBe('out_of_scope');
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
    expect(status('4012.90', { usesCommodity: true, exclusionApplies: false })).toBe('needs_confirmation');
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
    for (const code of ['', 'abc', '44', '441', '44199', '4419900', '44199000001']) expect(() => checkEudr({ cnCode: code }), code).toThrow(TradeInputError);
  });

  test('表のどの行も、自分の番号で当たり、質問の文が作れる（訳の無い除外・産品が無い）', () => {
    for (const row of EUDR_ANNEX_ROWS.filter((r) => r.code.length >= 4)) {
      const out = checkEudr({ cnCode: row.code });
      expect(out.matches.map((m) => m.description), row.code).toContain(row.text);
      expect(JSON.stringify(out), row.code).not.toContain('undefined');
      expect(checkEudr({ cnCode: row.code, usesCommodity: true, exclusionApplies: false }).status, row.code).toBe('in_scope');
    }
  });
});
