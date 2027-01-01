import { describe, expect, test } from 'bun:test';
import { extractQueryHighlightDetails } from './enrichment.js';

const rows = (count: number, from = 0) => Array.from({ length: count }, (_, i) => `| 第${from + i}支店 | ${i % 9}.25% | 保証料は要りません。手数料は${from + i}00円です。 |`);
const table = (name: string, body: string[]) => [`| ${name} | 金利 | 備考 |`, '| --- | --- | --- |', ...body].join('\n');
const pick = (page: string, query: string) => extractQueryHighlightDetails(page, query).highlights.join('\n\n');

describe('ハイライトの中の長い表', () => {
  test('書き出し・見出しの行・検索語の行だけにし、間を ... でつなぐ', () => {
    const text = pick(`# 住宅ローン\n\n金利は毎月変わります。\n\n${table('支店', rows(200))}\n\n以上です。`, '住宅ローン 金利 150支店');
    expect(text).toStartWith('## 住宅ローン\n\n金利は毎月変わります。\n\n| 支店 | 金利 | 備考 |\n| --- | --- | --- |\n| 第0支店 | 0.25% |');
    expect(text).toContain('|\n...\n| 第');
    expect(text).toContain('| 第150支店 | 6.25% | 保証料は要りません。手数料は15000円です。 |');
    expect(text.length).toBeLessThan(3100);
    for (const line of text.split('\n')) expect(line.startsWith('|')).toBe(line.endsWith('|') && line !== '');
  });

  test('節の 2 つめの表の行には、その表の見出しの行を付ける', () => {
    const text = pick(`# 金利\n\n${table('支店', rows(120))}\n\n出張所の金利です。\n\n${table('出張所', rows(120, 500))}`, '金利 577支店');
    expect(text).toContain('| 出張所 | 金利 | 備考 |\n| --- | --- | --- |\n');
    expect(text.indexOf('| 出張所 | 金利 | 備考 |')).toBeLessThan(text.indexOf('| 第577支店 |'));
    expect(text.length).toBeLessThan(3100);
  });

  test('3,000 字以下の表と、コードのある節は、丸ごと入れる', () => {
    const short = table('支店', rows(60));
    expect(short.length).toBeLessThan(3000);
    expect(pick(`# 金利\n\n${short}`, '金利')).toContain(short);
    const code = `\`\`\`sql\n${Array.from({ length: 150 }, (_, i) => `SELECT rate | ${i} FROM loans; --- 金利`).join('\n')}\n\`\`\``;
    expect(pick(`# 金利\n\n${code}`, '金利')).toContain(code);
  });
});
