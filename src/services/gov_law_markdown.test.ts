import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { convertLawJsonAstToMarkdown, getLawData } from './gov.js';
import { clearCache } from '../cache.js';
import { publicDataRoutes } from '../routes/public_data.js';

const el = (tag: string, children: unknown[] = [], attr: Record<string, string> = {}) => ({ tag, attr, children });
const sentence = (text: string) => el('Sentence', [text]);

describe('法令の本文の Markdown', () => {
  test('号の下の細分（イ・ロ・ハ、その下の（１）など）も、見出しつきで入れ子にして残す', () => {
    const law = el('Law', [
      el('LawBody', [
        el('LawTitle', ['テスト法']),
        el('MainProvision', [
          el('Article', [
            el('ArticleTitle', ['第一条']),
            el('Paragraph', [
              el('ParagraphSentence', [sentence('次に掲げる者をいう。')]),
              el('Item', [
                el('ItemTitle', ['一']),
                el('ItemSentence', [sentence('次のいずれかに当たる者')]),
                el('Subitem1', [
                  el('Subitem1Title', ['イ']),
                  el('Subitem1Sentence', [sentence('甲に当たる者')]),
                  el('Subitem2', [el('Subitem2Title', ['（１）']), el('Subitem2Sentence', [sentence('丙に当たる者')])]),
                ]),
                el('Subitem1', [el('Subitem1Title', ['ロ']), el('Subitem1Sentence', [sentence('乙に当たる者')])]),
              ]),
              el('Item', [el('ItemTitle', ['二']), el('ItemSentence', [sentence('そのほかの者')])]),
            ]),
          ], { Num: '1' }),
        ]),
      ]),
    ]);
    const { markdown } = convertLawJsonAstToMarkdown(law);
    expect(markdown).toContain(['- **一** 次のいずれかに当たる者', '  - **イ** 甲に当たる者', '    - **（１）** 丙に当たる者', '  - **ロ** 乙に当たる者', '- **二** そのほかの者'].join('\n'));
  });
});

describe('e-Gov の法令の本文（law_data の形の合成の見本）', () => {
  const fixture = JSON.parse(readFileSync(join(import.meta.dir, '../test_fixtures/egov_law_data_synthetic.json'), 'utf8'));
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;
  beforeEach(() => {
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () => new Response(JSON.stringify(fixture), { headers: { 'content-type': 'application/json' } })) as never);
  });
  afterEach(() => {
    fetchSpy.mockRestore();
  });

  test('項の番号・列記（Column）の区切り・号の中の表・項の中の表と備考・別表を落とさない', async () => {
    const { markdown, articleCount, title, lawNum } = await getLawData({ lawId: '508AC0000000999', noCache: true });
    expect([title, lawNum, articleCount]).toEqual(['見本法', '令和八年法律第九百九十九号', 2]);
    expect(markdown).toContain([
      'この法律において、次の各号に掲げる用語の意義は、当該各号に定めるところによる。',
      '- **一** 見本　試験のために作つたものをいう。',
      '- **二** 次の表の上欄に掲げる区分に応じ、それぞれ同表の下欄に定めるもの',
      '',
      '| 甲種 | 紙の見本 |',
      '| --- | --- |',
      '| 乙種 | 電子の見本 |',
      '',
      '２　前項第一号の見本には、写しを含むものとする。ただし、政令で定めるものは、この限りでない。',
    ].join('\n'));
    expect(markdown).toContain([
      '手数料の額は、次の表のとおりとする。',
      '',
      '| 区分 | 金額 |',
      '| --- | --- |',
      '| 登録の申請 | 千円 |',
      '',
      '備考',
      '金額には、消費税の額を含む。',
    ].join('\n'));
    expect(markdown).toContain([
      '## 別表第一',
      '',
      '（第二条関係）',
      '',
      '| 品目 | 割合 |',
      '| --- | --- |',
      '| 見本の紙\\|厚手 | 百分の五 |',
    ].join('\n'));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('法令の本文: 思わぬ 200 の本文は上流の失敗で、キャッシュしない。施行日を返す（再監査 N6）', () => {
  const fixture = JSON.parse(readFileSync(join(import.meta.dir, '../test_fixtures/egov_law_data_synthetic.json'), 'utf8'));
  let body: string;
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;
  beforeEach(() => {
    clearCache();
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () => new Response(body, { status: 200, headers: { 'content-type': body.startsWith('<') ? 'text/html' : 'application/json' } })) as never);
  });
  afterEach(() => {
    fetchSpy.mockRestore();
  });
  const lawText = (lawId: string) => publicDataRoutes.request('/gov/law-text', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lawId }) });

  test('保守のページ（HTML）と law_full_text の無い JSON は、偽の成功にせず 500 GOV_ERROR。あとの正しい応答を、偽の結果のキャッシュでふさがない', async () => {
    for (const unexpected of ['<html><body>メンテナンス中</body></html>', JSON.stringify({ law_info: fixture.law_info })]) {
      body = unexpected;
      const res = await lawText('508AC0000000999');
      expect(res.status).toBe(500);
      const json = await res.json() as { code: string; error: string };
      expect(json.code).toBe('GOV_ERROR');
      expect(json.error).toContain('508AC0000000999');
      body = JSON.stringify(fixture);
      const ok = await lawText('508AC0000000999');
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { title: string }).title).toBe('見本法');
      clearCache();
    }
  });

  test('施行日（enforcementDate）は、e-Gov の revision_info.amendment_enforcement_date', async () => {
    body = JSON.stringify(fixture);
    expect((await getLawData({ lawId: '508AC0000000999', noCache: true })).enforcementDate).toBe('2026-04-01');
  });
});
