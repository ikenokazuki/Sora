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
    expect(text.length).toBeLessThan(1600);
    for (const line of text.split('\n')) expect(line.startsWith('|')).toBe(line.endsWith('|') && line !== '');
  });

  test('節の 2 つめの表の行には、その表の見出しの行を付ける', () => {
    const text = pick(`# 金利\n\n${table('支店', rows(120))}\n\n出張所の金利です。\n\n${table('出張所', rows(120, 500))}`, '金利 577支店');
    expect(text).toContain('| 出張所 | 金利 | 備考 |\n| --- | --- | --- |\n');
    expect(text.indexOf('| 出張所 | 金利 | 備考 |')).toBeLessThan(text.indexOf('| 第577支店 |'));
    expect(text.length).toBeLessThan(1600);
  });

  test('1,500 字以下の表と、| のある短いコードは、丸ごと入れる', () => {
    const short = table('支店', rows(30));
    expect(short.length).toBeLessThan(1500);
    expect(pick(`# 金利\n\n${short}`, '金利')).toContain(short);
    const code = `\`\`\`sql\n${Array.from({ length: 50 }, (_, i) => `SELECT rate | ${i} FROM loans; --- 金利`).join('\n')}\n\`\`\``;
    expect(pick(`# 金利\n\n${code}`, '金利')).toContain(code);
  });
});

describe('ハイライトの中の、コードのある長い節', () => {
  const step = (name: string, command: string) => `${name}の準備です。${'画面の案内のとおりに進めます。'.repeat(8)}\n\n\`\`\`bash\n${command}\n\n${command} --check\n\`\`\``;
  const page = (steps: string[]) => `# 導入\n\n最初に読んでください。\n\n${steps.join('\n\n')}\n\n以上です。`;
  const many = Array.from({ length: 20 }, (_, i) => (i === 14 ? step('バックアップ', 'sora backup --all') : step(`部品${i}`, `sora add part${i}`)));

  test('2,000 字を超えたら、書き出しと、検索語に合う説明とそのコードだけにする。コードは途中で切らない', () => {
    const text = pick(page(many), '導入 バックアップ');
    expect(text).toStartWith('## 導入\n\n最初に読んでください。');
    expect(text).toContain('```bash\nsora backup --all\n\nsora backup --all --check\n```');
    expect(text).toContain('\n...\n');
    expect(text.length).toBeLessThan(2100);
    for (const [block] of text.matchAll(/```bash\n[\s\S]*?\n```/g)) expect(page(many)).toContain(block);
    expect(text.match(/```/g)!.length % 2).toBe(0);
  });

  test('2,000 字以下なら、丸ごと入れる', () => {
    const short = page(many.slice(0, 9));
    expect(short.length).toBeGreaterThan(1500);
    expect(short.length).toBeLessThan(2000);
    expect(pick(short, '導入')).toContain(short.slice('# 導入\n\n'.length));
  });

  test('1 つで 2,000 字を超えるコードは、検索語に合う行のまとまりだけにし、囲みの行を付ける', () => {
    const fn = (name: string) => `// ${name}を計算する\nfunction ${name}(数) {\n  const 元 = 読む(数);\n\n  return 元 * 2; // ${name}の結果\n}`;
    const names = Array.from({ length: 120 }, (_, i) => (i === 70 ? '送料' : `部品${i}`));
    const code = `\`\`\`js\n${names.map(fn).join('\n\n')}\n\`\`\``;
    const text = pick(`# 計算の例\n\n送料の計算の見本です。\n\n${code}\n\n以上です。`, '送料 計算');
    expect(text).toStartWith('## 計算の例\n\n送料の計算の見本です。');
    expect(text).toContain('```js\n');
    expect(text).toContain('function 送料(数) {');
    expect(text).toContain('\n...\n');
    expect(text.match(/^```/gm)).toEqual(['```', '```']);
    expect(text.length).toBeLessThan(2100);
  });

  test('長いコードは、! や ? のある行も途中で切らない（行の途中で切るのは、1 行だけで長すぎるときだけ）', () => {
    // 空行の無い 1 つながりの関数。! と ? は、文の終わりではない
    const lines = Array.from({ length: 160 }, (_, i) => (i === 90 ? "  if (!送料) throw new Error('送料がありません! 計算できません');" : `  const v${i} = !a${i} ? b${i} !== 0 ? '${i}!' : x?.y${i} : z${i} ?? 0;`));
    const page = `# 計算の例\n\n送料の計算の見本です。\n\n\`\`\`js\nfunction f() {\n${lines.join('\n')}\n}\n\`\`\`\n\n以上です。`;
    const text = pick(page, '送料 計算');
    expect(text).toContain("  if (!送料) throw new Error('送料がありません! 計算できません');");
    const whole = new Set(page.split('\n'));
    expect(text.split('\n').slice(1).filter((line) => line !== '...' && !whole.has(line))).toEqual([]);
    // 閉じる囲みの行は、最後のまとまりを選ばないときも付ける
    expect(text).toContain('\n...\n```\n');
    expect(text.length).toBeLessThan(2100);
    // 1 行が 10 万字のコード（圧縮した JavaScript）は、行で分けられないので、行の中で分ける
    const minified = `# 計算の例\n\n\`\`\`js\n${'if(!a)b();'.repeat(10_000)}送料();\n\`\`\``;
    expect(pick(minified, '送料 計算').length).toBeLessThan(4000);
  });

  test('書き出しの字数がコードの途中に当たるときは、コードの前で止める', () => {
    const text = pick(`# 導入\n\n最初に実行します。\n\n\`\`\`bash\n${Array.from({ length: 40 }, (_, i) => `echo ${i} 番め`).join('\n')}\n\`\`\`\n\n${many.join('\n\n')}`, 'バックアップ 準備');
    expect(text).toStartWith('## 導入\n\n最初に実行します。\n...\n');
    expect(text.match(/```/g)!.length % 2).toBe(0);
  });
});
