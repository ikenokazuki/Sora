import { describe, expect, test } from 'bun:test';
import { cleanMarkdownTokens } from './enrichment.js';
import { condenseMarkdown, MD_DEST, markdownLinkChars, removeJsLinks, replaceDataImages, replaceMarkdownImages, stripMarkdownLinks } from './markdown_links.js';

// 前の正規表現（二乗の時間）。今の形は、当たらないときにラベルを読み飛ばすだけで、結果は同じになるはず
const MD_ALT = String.raw`([^\]\\]*(?:\\.[^\]\\]*)*)`;
const OLD = {
  jsLink: new RegExp(String.raw`(?=\[)(?<!(?<!\\)(?:\\\\)*\\)\[([^\]]+)\]\(javascript:${MD_DEST}\)`, 'gi'),
  dataImage: new RegExp(String.raw`!\[${MD_ALT}\]\(data:image\/${MD_DEST}\)`, 'g'),
  image: new RegExp(String.raw`!\[${MD_ALT}\]\(${MD_DEST}\)`, 'g'),
};
const alt = (_m: string, a: string) => (a.trim() ? `[画像: ${a.trim()}]` : '');
const oldStripLinks = (s: string) => s.replace(/(?<!!)\[([^\]]+)\]\([^)]+\)/g, '$1');
const oldLinkChars = (s: string) => (s.match(/\[([^\]]+)\]\([^)]+\)/g) || []).reduce((n, m) => n + m.length, 0);

// 記法の部品を乱数で並べる（種を固定して、同じ入力を毎回作る）
const PIECES = ['[', ']', '(', ')', '!', '![', '](', '\\', '\\[', '\\]', '\\\\', 'a', ' ', '\n', '　', 'x y', 'javascript:', 'JavaScript:', 'data:image/', 'http://u', '"t"', '[a](b)', '![c](d)'];
function* inputs(count: number): Generator<string> {
  let seed = 20261126;
  const random = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 0x1_0000_0000);
  for (let i = 0; i < count; i++) {
    const length = 1 + Math.floor(random() * 24);
    yield Array.from({ length }, () => PIECES[Math.floor(random() * PIECES.length)]).join('');
  }
}

describe('前の正規表現と同じ結果', () => {
  test('乱数の 40,000 通りで、5 つとも同じ', () => {
    let changed = 0;
    for (const s of inputs(40_000)) {
      const pairs: Array<[string, unknown, unknown]> = [
        ['removeJsLinks', removeJsLinks(s), s.replace(OLD.jsLink, '$1')],
        ['replaceDataImages', replaceDataImages(s), s.replace(OLD.dataImage, alt)],
        ['replaceMarkdownImages', replaceMarkdownImages(s), s.replace(OLD.image, alt)],
        ['stripMarkdownLinks', stripMarkdownLinks(s), oldStripLinks(s)],
        ['markdownLinkChars', markdownLinkChars(s), oldLinkChars(s)],
      ];
      for (const [name, now, before] of pairs) {
        if (now !== before) throw new Error(`食い違い（${name}）: 入力=${JSON.stringify(s)} 今=${JSON.stringify(now)} 前=${JSON.stringify(before)}`);
      }
      if (removeJsLinks(s) !== s || replaceMarkdownImages(s) !== s || stripMarkdownLinks(s) !== s) changed++;
    }
    // 入力が、記法の当たる形を十分に含む（どれにも当たらない入力ばかりだと、比べる意味がない）
    expect(changed).toBeGreaterThan(5000);
  });

  test('入れ子の括弧・逃がした字・閉じない記法', () => {
    expect(removeJsLinks('[a[b](javascript:x(1)) \\[c](javascript:y) \\\\[d](JAVASCRIPT:z)')).toBe('a[b \\[c](javascript:y) \\\\d');
    expect(replaceDataImages('![x [y](data:image/png;base64,AA) ![開いたまま')).toBe('[画像: x [y] ![開いたまま');
    expect(replaceMarkdownImages('![a\\]b](u(1).png) ![](v)')).toBe('[画像: a\\]b] ');
    expect(stripMarkdownLinks('![img](i) [t](u) [[1]](#n) [x](')).toBe('![img](i) t [[1]](#n) [x](');
  });
});

describe('コード（`…` と ``` の囲み）の中は変えない', () => {
  const fence = '```cpp\nstd::sort(a, b, [](int x, int y) { return x < y; });\nhandlers[name](event); // ![図](data:image/png;base64,AA) [x](javascript:y)\n```';

  test('C++ のラムダ式・配列の呼び出し・見本の記法を残し、外の記法だけを置き換える', () => {
    const page = (outside: string) => `${outside}\n\n${fence}\n\nインラインの \`[](int a) {}\` と \`f[i](x)\` も同じ。${outside}`;
    expect(cleanMarkdownTokens(page('[](https://example.com/)[押す](javascript:void(0)) 文'))).toBe(page('押す 文'));
    expect(stripMarkdownLinks(page('[題](https://example.com/) 文'))).toBe(page('題 文'));
    expect(replaceMarkdownImages(page('![写真](https://example.com/a.png) 文'))).toBe(page('[画像: 写真] 文'));
  });

  test('リンクの文字にコードがあっても、リンクは置き換える。閉じない ` は、コードにしない', () => {
    expect(removeJsLinks('[`run`](javascript:run()) と `a`')).toBe('`run` と `a`');
    expect(removeJsLinks('値は ` です。[押す](javascript:x)')).toBe('値は ` です。押す');
  });

  test('コードの中の括弧から始まっても、コードの後ろの記法は置き換える', () => {
    expect(removeJsLinks('`[` で開く。[ここ](javascript:alert(document.cookie)) を押す')).toBe('`[` で開く。ここ を押す');
    expect(stripMarkdownLinks('`[` で畳む。[手引き](https://example.com/guide) を見る')).toBe('`[` で畳む。手引き を見る');
    expect(cleanMarkdownTokens(`\`![\` は画像の記法。\n\n![](data:image/png;base64,${'A'.repeat(50_000)})\n\n本文`)).toBe('`![` は画像の記法。\n\n本文');
    expect(stripMarkdownLinks('[`a[0]` の説明](https://example.com/a)')).toBe('`a[0]` の説明');
  });

  test('コードが大量に並んでも、時間が長さに比例する', () => {
    for (const unit of ['`a[b](c)` [d](e) ', '` ``', '```\n[](a)\n```\n', '`[` ', '`![` [x](javascript:y) ']) {
      const s = unit.repeat(Math.ceil(200_000 / unit.length));
      const started = performance.now();
      cleanMarkdownTokens(s);
      stripMarkdownLinks(s);
      expect(performance.now() - started, unit).toBeLessThan(1000);
    }
  });
});

describe('前の正規表現が黙って当たらなくなる長い入力でも、正しく置き換える', () => {
  // JavaScriptCore は、戻り直しが多すぎると打ち切る。前の画像の正規表現は、`![` が 2 万個ほど並ぶと、後ろの本物の画像にも当たらなかった
  test('![ が 5 万個並んだ後ろの画像', () => {
    const s = `${'!['.repeat(50_000)}x](nothing ![本物](data:image/png;base64,AA) 末尾`;
    for (const replaced of [replaceDataImages(s), replaceMarkdownImages(s)]) {
      expect(replaced.endsWith('x](nothing [画像: 本物] 末尾')).toBe(true);
    }
  });
});

describe('長い並びでも、時間が長さに比例する', () => {
  const shapes = ['[', '![', '\\[', '\\\\[', '[a](', '[a](javascript:', '![a](data:image/', '![a](', '[a](javascript:()', '](', '[](', '!['];
  test.each(shapes)('%j の並び', (unit) => {
    const s = unit.repeat(Math.ceil(100_000 / unit.length));
    const started = performance.now();
    removeJsLinks(s);
    replaceDataImages(s);
    replaceMarkdownImages(s);
    stripMarkdownLinks(s);
    markdownLinkChars(s);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('condenseMarkdown（抜粋に入れる形にする）', () => {
  test('画像は alt だけ、リンクは文字だけにする', () => {
    expect(condenseMarkdown('![富士山](https://a.jp/f.jpg "題") と [公式サイト](https://a.jp/x "題") と ![](https://a.jp/i.png)。')).toBe('[画像: 富士山] と 公式サイト と 。');
    expect(condenseMarkdown('[ ![対局](https://a.jp/p.jpg?type=medium) 第3局 藤井竜王が3連勝 ](https://a.jp/s/39/)')).toBe('[画像: 対局] 第3局 藤井竜王が3連勝');
    expect(condenseMarkdown('[富士山 (山)](https://ja.wikipedia.org/wiki/富士山_(曖昧さ回避)) の [\\[1\\]](https://a.jp/#1)')).toBe('富士山 (山) の \\[1\\]');
    expect(condenseMarkdown('- [](https://a.jp/empty)\n- [ ![](https://a.jp/i.png) ](https://a.jp/)\n- 残る')).toBe('- 残る');
  });

  test('keepLink が選んだリンクだけ URL を残す（題は外す）', () => {
    const keep = (label: string, url: string) => label.includes('申請') && url.length < 40;
    expect(condenseMarkdown('[申請の手引き](https://a.jp/guide "題")・[お知らせ](https://a.jp/news)', keep)).toBe('[申請の手引き](https://a.jp/guide)・お知らせ');
    expect(condenseMarkdown(`[申請](https://a.jp/${'x'.repeat(60)})`, keep)).toBe('申請');
  });

  test('見出しで切れたリンクの、残った記法を外す', () => {
    expect(condenseMarkdown('最新のニュースです。\n\n](https://a.jp/news/1)\n\n次の本文。\n\n[\n')).toBe('最新のニュースです。\n\n次の本文。');
  });

  test('コードと、リンクでない括弧は変えない', () => {
    const code = '`handlers[name](req)` と\n\n```js\nhandlers[name](req);\n![x](y)\n```\n\n[音楽] 拍手 [1] (注) \\[a\\](b) 配列[i](引数 2 つ)';
    expect(condenseMarkdown(code)).toBe(code);
    expect(condenseMarkdown('``a[`](b)`` と [c](https://a.jp)')).toBe('``a[`](b)`` と c');
  });

  test('行き先が URL の形でない [x](y) は、リンクとみなさない（表のマスと PDF の本文は、括弧が逃がされていない）', () => {
    const text = '| 電圧[V](定格) | 100 |\n| 電圧[V](最大) | 110 |\n\nVoltage [V](min) 95、f[g](x) = 3、![図](あとで入れる)';
    expect(condenseMarkdown(text)).toBe(text);
    expect(condenseMarkdown('[a](/x)・[b](#y)・[c](?z=1)・[d](./e)・[f](mailto:g@h.jp)・[i](<https://a.jp/j k>)')).toBe('a・b・c・d・f・[i](<https://a.jp/j k>)');
  });

  test('隣り合うリンクの文字をくっつけない。リンクの中の改行は残す', () => {
    expect(condenseMarkdown('年度: [2026](https://a.jp/1)[2025](https://a.jp/2)[2024](https://a.jp/3)年')).toBe('年度: 2026 2025 2024年');
    expect(condenseMarkdown('[![地図](https://a.jp/m.png)](https://a.jp/m)[行き方](https://a.jp/w)は[こちら](https://a.jp/x)へ')).toBe('[画像: 地図] 行き方はこちらへ');
    const card = (name: string, price: string) => `[\n\n### ${name}\n\n1 泊 ${price}円\n\n](https://a.jp/${price})`;
    expect(condenseMarkdown(`宿の一覧${card('湖畔の宿', '18,000')}${card('芦ノ湖荘', '9,000')}`)).toBe('宿の一覧\n### 湖畔の宿\n\n1 泊 18,000円\n### 芦ノ湖荘\n\n1 泊 9,000円');
    // 後ろに改行があれば、足さない
    expect(condenseMarkdown(`${card('湖畔の宿', '18,000')}\n\n次の段落。`)).toBe('### 湖畔の宿\n\n1 泊 18,000円\n\n次の段落。');
  });

  test('\\ で終わるコードの後ろでも、コードを変えない（コードの中の \\ は、ただの字）', () => {
    const text = '場所は `C:\\Users\\` で、検査の式は `[a-z](\\d+)`、画像は `![説明](https://a.jp/i.png)` です。';
    expect(condenseMarkdown(text)).toBe(text);
    // 逃がしたバッククォートは、コードの始まりにならない
    expect(condenseMarkdown('\\`[a](https://a.jp)\\`')).toBe('\\`a\\`');
  });

  const n = 200_000;
  test.each([['['], [']('], ['[a]('], ['[]()'], ['![a]('], ['`'], ['``a`'], ['```\n'], ['(' ], ['[('], ['\\'], ['\\`'], ['[a](/b)'], ['[\n'], ['[ \n\n a \n](/b)']])('%j の長い並びでも、すぐ終わる', (unit) => {
    const text = unit.repeat(Math.ceil(n / unit.length));
    const nested = `${unit.repeat(n / 10)}${'x'.repeat(n / 2)}${'](https://a.jp)'.repeat(n / 20)}`;
    const start = performance.now();
    condenseMarkdown(text, () => true);
    condenseMarkdown(nested, () => true);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
