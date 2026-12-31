import { describe, expect, test } from 'bun:test';
import { splitFrontMatter } from './front_matter.js';
import { convertHtmlToMarkdown } from './html_parser.js';
import { parseMarkdownSections } from './extractor/markdown_sections.js';
import { isRenderStillBlockedOrBlank, isUsableScrape } from './scraper.js';
import { isUsefulArticleText } from './services/country_intel/providers/official_web.js';

describe('splitFrontMatter', () => {
  test('separates the metadata block from the body', () => {
    const front = '---\nsiteName: "市役所"\nauthor: "広報課"\n---\n\n';
    expect(splitFrontMatter(`${front}# 見出し\n\n本文`)).toEqual({ front, body: '# 見出し\n\n本文' });
    expect(splitFrontMatter('---\r\ntitle: a\r\n---\r\n本文')).toEqual({ front: '---\r\ntitle: a\r\n---\r\n', body: '本文' });
    expect(splitFrontMatter('---\nsiteName: "a"\n---')).toEqual({ front: '---\nsiteName: "a"\n---', body: '' });
  });

  test('keeps a body that starts with a horizontal rule', () => {
    for (const body of ['---\n\n本文\n\n---\n\n続き', '---\n\n本文\n\n| a | b |\n| --- | --- |\n| 1 | 2 |', '---\n本文\n---\n続き', '---', '']) {
      expect(splitFrontMatter(body)).toEqual({ front: '', body });
    }
  });

  test('takes linear time on many unclosed blocks', () => {
    const start = performance.now();
    splitFrontMatter(`---\na: ${'\n---x'.repeat(200_000)}`);
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe('a page whose body starts with a horizontal rule', () => {
  const text = '電子証明書の有効期限の3か月前から、市民課の窓口で更新の手続きができます。予約は要りません。';
  const html = `<html><head><title>電子証明書の更新</title><meta property="og:site_name" content="市役所"></head><body><div id="main"><hr><h1>電子証明書の更新</h1><p>${text}</p><p>${'手続きには、有効なカードと、登録した暗証番号が必要です。'.repeat(6)}</p><p>${'問い合わせ先は、市民課です。'.repeat(6)}</p><hr></div></body></html>`;

  test('keeps its body', () => {
    const page = convertHtmlToMarkdown(html, 'https://city.example.jp/page/1.html', 20_000);
    expect(page.markdown).toContain(text);
    expect(page.contentStatus).toBe('body');
    expect(isUsableScrape({ markdown: page.markdown })).toBe(true);
  });

  test('is not taken for a blank page, and its text stays searchable', () => {
    const body = `---\n\n## 電子証明書の更新\n\n${text}\n\n---\n\n問い合わせ先は、市民課です。`;
    expect(isRenderStillBlockedOrBlank({ html: '', bodyOnlyMarkdown: body })).toBe(false);
    expect(parseMarkdownSections(body).map((section) => section.fullText).join('\n')).toContain(text);
    expect(isUsefulArticleText(`---\n\n${text}\n\n---`)).toBe(true);
  });
});
