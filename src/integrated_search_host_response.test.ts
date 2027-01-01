import { describe, expect, test } from 'bun:test';
import {
  formatIntegratedSearchHostResponse,
  projectIntegratedSearchEvidenceItem,
  serializeIntegratedSearchMcpResponse,
} from './integrated_search_host_response.js';
import { SNIPPET_EVIDENCE_PREFIX } from './highlight_surface.js';
import { formatCompactIntegratedSearchResponse } from './search_compact.js';

/** 短いページは全文を返すので、ハイライトを返すページはこの長さを足す */
const LONG = `\n\n## 沿革\n\n${'この施設は長い歴史を持ちます。'.repeat(150)}`;

function baseItem() {
  return {
    title: 'Fixture',
    url: 'https://example.com/article',
    source: 'web',
    snippet: 'search snippet',
    description: 'page description',
    markdown: `# Full source\n\n## Target\nAnswer evidence\n\n## Other\nNon-query detail${LONG}`,
    highlights: ['## Target\nAnswer evidence'],
    publishedTime: '2026-09-16T12:00:00Z',
    siteName: 'Fixture Site',
    pageType: 'article',
    cached: false,
  };
}

function response() {
  return {
    query: 'Target answer',
    source: 'integrated',
    count: 1,
    cached: false,
    results: [baseItem()],
    realtime: {
      source: 'x',
      sort: 'recent',
      count: 0,
      effectiveQuery: 'Target answer',
      isFallback: false,
      items: [],
    },
  };
}

describe('integrated search Host response', () => {
  test('full is exact legacy object by identity', () => {
    const input = response();
    expect(formatIntegratedSearchHostResponse(input)).toBe(input);
    expect(
      formatIntegratedSearchHostResponse(input, { responseMode: 'full' }),
    ).toBe(input);
  });

  test('verbose forces exact full object even if evidence is requested', () => {
    const input = response();
    expect(
      formatIntegratedSearchHostResponse(input, {
        responseMode: 'evidence',
        verbose: true,
      }),
    ).toBe(input);
  });

  test('evidence keeps the envelope, the source of each result and its highlights, and removes the markdown', () => {
    const input = response();
    const before = structuredClone(input);
    const output = formatIntegratedSearchHostResponse(input, {
      responseMode: 'evidence',
    });

    expect(output.responseMode).toBe('evidence');
    expect(output.query).toBe(input.query);
    expect(output.source).toBe(input.source);
    expect(output.count).toBe(input.count);
    expect(output.cached).toBe(input.cached);
    expect(output.realtime).toEqual(input.realtime);

    const item = output.results[0];
    const source = input.results[0];
    expect(item.markdown).toBeUndefined();
    expect(item.highlights).toEqual(source.highlights);
    expect(item.title).toBe(source.title);
    expect(item.url).toBe(source.url);
    expect(item.snippet).toBe(source.snippet);
    expect(item.publishedTime).toBe(source.publishedTime);
    expect(item.siteName).toBe(source.siteName);
    expect(item.pageType).toBe(source.pageType);
    expect(item.cached).toBe(source.cached);

    // Source object must never be mutated.
    expect(input).toEqual(before);
    expect(typeof input.results[0].markdown).toBe('string');
  });

  test('explicit formats:["markdown"] preserves markdown', () => {
    const item = baseItem();
    const output = projectIntegratedSearchEvidenceItem(item, {
      responseMode: 'evidence',
      explicitFormats: ['markdown'],
    });
    expect(output.markdown).toBe(item.markdown);
    expect(output.highlights).toEqual(item.highlights);
  });

  test('responseMode: full preserves markdown', () => {
    const input = response();
    const output = formatIntegratedSearchHostResponse(input, { responseMode: 'full' });
    expect(output.results[0].markdown).toBe(input.results[0].markdown);
    expect(output.results[0].highlights).toEqual(input.results[0].highlights);
  });

  test('highlights nearly as long as markdown: markdown kept instead of highlights', () => {
    const item = { ...baseItem(), markdown: '## Target\nAnswer evidence', highlights: ['## Target\nAnswer evidence'] };
    const output = projectIntegratedSearchEvidenceItem(item, { responseMode: 'evidence' });
    expect(output.markdown).toBe(item.markdown);
    expect(output.highlights).toBeUndefined();
    // maxTotalChars があると本文は切り詰められうるので、ハイライトを残す
    const budgeted = projectIntegratedSearchEvidenceItem(item, { responseMode: 'evidence', maxTotalChars: 1000 });
    expect(budgeted.highlights).toEqual(item.highlights);
    expect(budgeted.markdown).toBeUndefined();
    // 本文の 0.8 倍のハイライトは、本文を省いて返す
    const shorter = { ...baseItem(), markdown: 'a'.repeat(2500), highlights: ['a'.repeat(2000)] };
    const kept = projectIntegratedSearchEvidenceItem(shorter, { responseMode: 'evidence' });
    expect(kept.highlights).toEqual(shorter.highlights);
    expect(kept.markdown).toBeUndefined();
  });

  describe('短いページ（画像とリンクの URL を外して 2,000 字以下）は、ハイライトの代わりに全文を返す', () => {
    const page = '# 図書館の案内\n\n![外観の写真](https://example.com/images/library-exterior-2026-large.jpg)\n\n[トップページ](https://example.com/top/index.html?from=guide) へ戻る\n\n## 開館時間\n\n平日は9時から20時までです。\n\n## 休館日\n\n毎週月曜日と年末年始は休みます。\n\n[開館時間の変更](https://example.com/news/hours)';
    const whole = '# 図書館の案内\n[画像: 外観の写真]\nトップページ へ戻る\n## 開館時間\n平日は9時から20時までです。\n## 休館日\n毎週月曜日と年末年始は休みます。\n[開館時間の変更](https://example.com/news/hours)';
    const item = { ...baseItem(), markdown: page, highlights: ['## 開館時間\n平日は9時から20時までです。'] };
    const project = (over: Record<string, unknown> = {}, options = {}) =>
      formatIntegratedSearchHostResponse({ ...response(), query: '図書館 開館時間', results: [{ ...item, ...over }] }, { responseMode: 'evidence', ...options }).results[0];

    test('選ばなかった節も残り、URL は検索語を含むリンクだけ残る', () => {
      expect(project().markdown).toBe(whole);
      expect(project().highlights).toBeUndefined();
    });

    test('2,000 字ちょうどのページまで', () => {
      const long = (chars: number) => `# 開館時間\n${'あ'.repeat(chars - 7)}`;
      expect(long(2000)).toHaveLength(2000);
      expect(project({ markdown: long(2000) }).markdown).toBe(long(2000));
      expect(project({ markdown: long(2001) }).markdown).toBeUndefined();
    });

    test('URL を外すと 2,000 字以下になるページも同じ', () => {
      const links = Array.from({ length: 30 }, (_, i) => `- [支店${i}](https://example.com/branches/detail/index.html?branch=${i}&lang=ja&utm_source=list)`).join('\n');
      const long = `${page}\n\n${links}`;
      expect(long.length).toBeGreaterThan(2000);
      expect(project({ markdown: long }).markdown).toContain('- 支店29');
      expect(project({ markdown: long }).markdown).not.toContain('utm_source');
    });

    test('結果の欄と同じ行だけの先頭のメタデータは外し、価格などがあれば残す', () => {
      expect(project({ markdown: `---\npublishedTime: "2026-09-16T12:00:00Z"\nsiteName: "Fixture Site"\n---\n\n${page}` }).markdown).toBe(whole);
      const priced = '---\nsiteName: "Fixture Site"\nprice: "5000 JPY"\n---\n';
      expect(project({ markdown: `${priced}\n${page}` }).markdown).toBe(priced + whole);
    });

    test('長いページ・切れたページ・合計の上限（maxTotalChars）があるとき・full では、今までどおり', () => {
      for (const [over, options] of [[{ markdown: page + LONG }, {}], [{ isTruncated: true }, {}], [{}, { maxTotalChars: 5000 }]] as const) {
        expect(project(over, options).highlights).toEqual(item.highlights);
        expect(project(over, options).markdown).toBeUndefined();
      }
      expect(project({}, { responseMode: 'full' }).markdown).toBe(page);
      expect(project({}, { explicitFormats: ['markdown'] }).markdown).toBe(page);
    });
  });

  test('a truncated page keeps its highlights even when they are longer than the markdown (they come from beyond the cut)', () => {
    // 本文は maxChars で切れて答えが無く、ハイライトは切れたところより後ろの節から選んでいる（答えは 17:00）
    const markdown = `# 前書き\n${'関係のない文が続きます。'.repeat(200)}`.slice(0, 2000);
    const highlight = `## 当日の案内\n開場時間は 17:00、開演は 18:00 です。${'補足の説明です。'.repeat(400)}`.slice(0, 2500);
    const truncated = { ...baseItem(), markdown, highlights: [highlight], isTruncated: true };

    const kept = projectIntegratedSearchEvidenceItem(truncated, { responseMode: 'evidence' });
    expect(kept.highlights).toEqual([highlight]);
    expect(kept.markdown).toBeUndefined();
    expect(JSON.stringify(kept)).toContain('17:00');
    const evidence = formatIntegratedSearchHostResponse({ ...response(), results: [truncated] }, { responseMode: 'evidence' });
    expect(JSON.stringify(evidence.results[0])).toContain('17:00');

    // 切れていない結果は今のまま: ハイライトが本文の 0.85 倍以上なら、本文を返してハイライトを消す
    for (const isTruncated of [false, undefined]) {
      const whole = projectIntegratedSearchEvidenceItem({ ...truncated, isTruncated }, { responseMode: 'evidence' });
      expect(whole.markdown).toBe(markdown);
      expect(whole.highlights).toBeUndefined();
    }
  });

  test('highlights nearly as long as markdown but pointed to by highlightsSameAs: highlights kept for the duplicate', () => {
    const shortPage = { ...baseItem(), markdown: '## Target\nAnswer evidence', highlights: ['## Target\nAnswer evidence'] };
    const compact: Record<string, any> = formatCompactIntegratedSearchResponse({
      query: 'Target answer',
      results: [shortPage, { ...shortPage, url: 'https://m.example.com/article' }],
    } as Record<string, any>);
    expect(compact.results[1].highlightsSameAs).toBe(shortPage.url);
    const output = formatIntegratedSearchHostResponse(compact, { responseMode: 'evidence' });
    // 参照先のハイライトを消さない（消すと重複側の根拠がどこにも無い参照になる）
    expect(output.results[0].highlights).toEqual(shortPage.highlights);
    expect(output.results[0].markdown).toBeUndefined();
    expect(output.results[1].highlights).toBeUndefined();
    expect(output.results[1].markdown).toBeUndefined();
    expect(output.results[1].highlightsSameAs).toBe(shortPage.url);
  });

  test('no highlights preserves markdown', () => {
    const item = { ...baseItem(), highlights: [] };
    const output = projectIntegratedSearchEvidenceItem(item, {
      responseMode: 'evidence',
    });
    expect(output.markdown).toBe(item.markdown);
  });

  test('a duplicate pointing to the same highlights elsewhere drops markdown like a highlighted item', () => {
    const { highlights: _h, ...rest } = baseItem();
    const item = { ...rest, highlightsSameAs: 'https://example.com/original' };
    const output = projectIntegratedSearchEvidenceItem(item, { responseMode: 'evidence' });
    expect(output.markdown).toBeUndefined();
    expect(output.highlightsSameAs).toBe('https://example.com/original');
  });

  test('scrape error and snippet fallback preserve markdown', () => {
    const errorItem = { ...baseItem(), scrapeError: 'blocked' };
    const fallbackItem = { ...baseItem(), isSnippetFallback: true };

    expect(
      projectIntegratedSearchEvidenceItem(errorItem, {
        responseMode: 'evidence',
      }).markdown,
    ).toBe(errorItem.markdown);

    expect(
      projectIntegratedSearchEvidenceItem(fallbackItem, {
        responseMode: 'evidence',
      }).markdown,
    ).toBe(fallbackItem.markdown);
  });

  test('X items preserve markdown', () => {
    for (const item of [
      { ...baseItem(), source: 'x' },
      {
        ...baseItem(),
        source: 'web',
        url: 'https://x.com/example/status/123',
      },
      {
        ...baseItem(),
        source: 'web',
        url: 'https://twitter.com/example/status/123',
      },
    ]) {
      expect(
        projectIntegratedSearchEvidenceItem(item, {
          responseMode: 'evidence',
        }).markdown,
      ).toBe(item.markdown);
    }
  });

  describe('X timeline page whose posts are already in realtime.items', () => {
    const timelineUrl = 'https://x.com/TokyoSunrockers/all';
    const timeline = () => ({ ...baseItem(), source: 'web', url: timelineUrl });
    const withRealtime = (results: Record<string, any>[], items: Record<string, any>[], extra: Record<string, any> = {}) => ({
      ...response(),
      results,
      realtime: { ...response().realtime, count: items.length, items },
      ...extra,
    });
    const evidence = (input: Record<string, any>, options: Record<string, any> = {}) =>
      formatIntegratedSearchHostResponse(input, { responseMode: 'evidence', ...options });

    test('drops the markdown and keeps the highlights when realtime has a post by the same account (case-insensitive)', () => {
      for (const url of [
        timelineUrl,
        'https://twitter.com/tokyosunrockers',
        'https://x.com/TOKYOSUNROCKERS/with_replies?lang=ja',
        'https://x.com/TokyoSunrockers/',
        'https://mobile.twitter.com/TokyoSunrockers',
        'https://mobile.twitter.com/TokyoSunrockers/',
      ]) {
        const input = withRealtime([{ ...timeline(), url }], [{ author_handle: 'tokyoSunrockers', text: 'post' }]);
        const item = evidence(input).results[0];
        expect(item.markdown).toBeUndefined();
        expect(item.highlights).toEqual(timeline().highlights);
      }
    });

    test('keeps the highlights even when they are nearly as long as the markdown', () => {
      const short = { ...timeline(), markdown: '## Target\nAnswer evidence', highlights: ['## Target\nAnswer evidence'] };
      const item = evidence(withRealtime([short], [{ author_handle: 'TokyoSunrockers' }])).results[0];
      expect(item.markdown).toBeUndefined();
      expect(item.highlights).toEqual(short.highlights);
    });

    test('keeps the markdown for another account, a single post, no realtime items, or no highlights', () => {
      const mine = { author_handle: 'TokyoSunrockers' };
      const cases: [string, Record<string, any>][] = [
        ['another account', withRealtime([timeline()], [{ author_handle: 'someone_else' }])],
        ['a handle that only starts with the same letters', withRealtime([timeline()], [{ author_handle: 'TokyoSunrockers2' }])],
        ['a single post URL', withRealtime([{ ...timeline(), url: 'https://x.com/TokyoSunrockers/status/123' }], [mine])],
        ['a legacy single post URL', withRealtime([{ ...timeline(), url: 'https://twitter.com/TokyoSunrockers/statuses/123' }], [mine])],
        ['a single post URL with a capitalized segment', withRealtime([{ ...timeline(), url: 'https://x.com/TokyoSunrockers/Status/123' }], [mine])],
        ['a legacy single post URL in capitals', withRealtime([{ ...timeline(), url: 'https://mobile.twitter.com/TokyoSunrockers/STATUSES/123' }], [mine])],
        ['a trailing-slash timeline of another account', withRealtime([{ ...timeline(), url: 'https://x.com/someone_else/' }], [mine])],
        ['a mobile timeline of another account', withRealtime([{ ...timeline(), url: 'https://mobile.twitter.com/someone_else' }], [mine])],
        ['no realtime items', withRealtime([timeline()], [])],
        ['realtime item without a handle', withRealtime([timeline()], [{ text: 'post' }])],
        ['no realtime at all', { ...response(), results: [timeline()], realtime: undefined }],
        ['no highlights', withRealtime([{ ...timeline(), highlights: [] }], [mine])],
        ['a root URL', withRealtime([{ ...timeline(), url: 'https://x.com/' }], [mine])],
      ];
      for (const [name, input] of cases) {
        expect([name, evidence(input).results[0].markdown]).toEqual([name, input.results[0].markdown]);
      }
    });

    test('keeps the markdown when formats explicitly asks for markdown, and in full mode', () => {
      const input = withRealtime([timeline()], [{ author_handle: 'TokyoSunrockers' }]);
      expect(evidence(input, { explicitFormats: ['markdown'] }).results[0].markdown).toBe(timeline().markdown);
      expect(formatIntegratedSearchHostResponse(input, { responseMode: 'full' }).results[0].markdown).toBe(timeline().markdown);
    });

    test('does not change non-timeline results or the source object', () => {
      const web = baseItem();
      const input = withRealtime([timeline(), web], [{ author_handle: 'TokyoSunrockers' }]);
      const before = structuredClone(input);
      const out = evidence(input);
      expect(out.results[1].markdown).toBeUndefined();
      expect(out.results[1].highlights).toEqual(web.highlights);
      expect(input).toEqual(before);
    });
  });

  test('markdown is never overwritten with highlight text', () => {
    const item = baseItem();
    const output = projectIntegratedSearchEvidenceItem(item, {
      responseMode: 'evidence',
      explicitFormats: ['markdown'],
    });
    expect(output.markdown).toBe(item.markdown);
    expect(output.markdown).not.toBe(item.highlights[0]);
  });

  test('MCP serialization is compact JSON; verbose stays pretty for debugging', () => {
    const input = response();
    const full = serializeIntegratedSearchMcpResponse(input, {
      responseMode: 'full',
    });
    const evidence = serializeIntegratedSearchMcpResponse(input, {
      responseMode: 'evidence',
    });
    const verbose = serializeIntegratedSearchMcpResponse(input, {
      responseMode: 'full',
      verbose: true,
    });

    expect(full).not.toContain('\n');
    expect(evidence).not.toContain('\n  "query"');
    expect(verbose).toContain('\n  "query"');
    expect(JSON.parse(full).results[0].markdown).toBeDefined();
    expect(JSON.parse(evidence).results[0].markdown).toBeUndefined();
    expect(JSON.parse(evidence).results[0].highlights).toEqual(
      input.results[0].highlights,
    );
  });

  test('known lossiness remains visible: evidence is not full-source equivalent', () => {
    const input = response();
    const output = formatIntegratedSearchHostResponse(input, {
      responseMode: 'evidence',
    });

    expect(input.results[0].markdown).toContain('Non-query detail');
    expect(JSON.stringify(output.results[0].highlights)).not.toContain(
      'Non-query detail',
    );
  });

  describe('maxTotalChars budget', () => {
    const page = (n: number) => ({ ...baseItem(), markdown: ('段落。'.repeat(20) + '\n\n').repeat(n) });
    const total = (r: Record<string, any>) =>
      r.results.reduce((a: number, it: any) => a + (it.markdown?.length ?? 0), 0);
    const mk = () => ({ ...response(), results: [page(100), page(100), page(100)] });

    test('no budget returns the original object by identity', () => {
      const input = mk();
      expect(formatIntegratedSearchHostResponse(input, {})).toBe(input);
    });

    test('keeps total markdown within budget, favors higher-ranked results, marks truncation', () => {
      const out = formatIntegratedSearchHostResponse(mk(), { maxTotalChars: 6000 });
      expect(total(out)).toBeLessThanOrEqual(6000);
      const [a, b, c] = out.results.map((it: any) => it.markdown.length);
      expect(a).toBeGreaterThan(b);
      expect(b).toBeGreaterThan(c);
      expect(out.results[0].markdownTruncated.totalChars).toBeGreaterThan(out.results[0].markdown.length);
      expect(out.results[0].highlights).toEqual(baseItem().highlights);
    });

    test('surplus from short pages flows to later pages; untouched items are not marked', () => {
      const short = { ...baseItem(), markdown: 'short' };
      const out = formatIntegratedSearchHostResponse(
        { ...response(), results: [short, page(100)] },
        { maxTotalChars: 4000 },
      );
      expect(out.results[0].markdown).toBe('short');
      expect(out.results[0].markdownTruncated).toBeUndefined();
      expect(out.results[1].markdown.length).toBeGreaterThan(3000);
    });

    test('nothing is truncated when the total already fits, regardless of order', () => {
      const short = { ...baseItem(), markdown: 'short page' };
      const input = { ...response(), results: [page(100), short, short] };
      const len = total(input as any);
      const out = formatIntegratedSearchHostResponse(input, { maxTotalChars: len });
      expect(total(out)).toBe(len);
      expect(out.results.some((it: any) => it.markdownTruncated)).toBe(false);
    });

    test('stays within the budget even when a code block has to be closed', () => {
      const code = { ...baseItem(), markdown: '```js\n' + 'const x = 1;\n'.repeat(400) + '```' };
      const out = formatIntegratedSearchHostResponse({ ...response(), results: [code] }, { maxTotalChars: 1000 });
      expect(out.results[0].markdown.length).toBeLessThanOrEqual(1000);
      expect((out.results[0].markdown.match(/```/g) ?? []).length % 2).toBe(0);
    });

    test('truncates at a paragraph boundary', () => {
      const out = formatIntegratedSearchHostResponse(mk(), { maxTotalChars: 3000 });
      for (const it of out.results) expect(it.markdown.endsWith('段落。')).toBe(true);
    });
  });
});

describe('schedule and the markdown budget', () => {
  test('maxTotalChars は schedule に影響しない', () => {
    const schedule = [{ name: '公演', startDate: '2026-10-15', sources: ['https://a.example/'] }];
    const out: any = formatIntegratedSearchHostResponse(
      { query: 'q', schedule, results: [{ url: 'https://a.example/', markdown: 'あ'.repeat(5000) }] },
      { maxTotalChars: 1000 },
    );
    expect(out.schedule).toEqual(schedule);
    expect(out.results[0].markdownTruncated).toBeDefined();
  });
});

describe('navigation blocks are cut first', () => {
  test('本文が空同然しか残らない場合は、従来どおり先頭側を残して切る（空の応答にしない）', () => {
    const banner = '-   [![バナー](https://a.example/bnr.jpg)](https://example.com/)';
    const tail = '本文の続きです。' + 'あいうえおかきくけこさしすせそたちつてとなにぬねの。'.repeat(10);
    const md = `---\nsiteName: "test"\n---\n\n${banner}\n\nあい\n\n${tail}`;
    const r = (formatIntegratedSearchHostResponse({ results: [{ url: 'https://a.example/', markdown: md }] }, { maxTotalChars: 150 }) as any).results[0];
    // 本文だけでは「あい」の2字しか残らないため、従来どおり先頭側を残して切る
    expect(r.markdown.startsWith('---')).toBe(true);
    expect(r.markdown).toContain('[![バナー]');
    expect(r.markdownTruncated.totalChars).toBe(md.length);
  });

  const nav = '-   [HOME](https://equal-love.jp/)\n-   [NEWS](https://equal-love.jp/news)\n-   [SCHEDULE](https://equal-love.jp/schedule)\n-   [PROFILE](https://equal-love.jp/feature/profile)';
  const front = '---\nsiteName: "＝LOVE（イコールラブ） オフィシャルサイト"\n---';
  const prose = Array.from({ length: 30 }, (_, i) => `10月${i + 1}日 ライブの予定です。開演は18時で、会場は東京の大きなホールです。`).join('\n\n');
  const run = (markdown: string, maxTotalChars: number) =>
    (formatIntegratedSearchHostResponse({ results: [{ url: 'https://a.example/', markdown }] }, { maxTotalChars }) as any).results[0];

  test('取り分が小さいとき、本文を残し、先頭のナビは先頭切り取りで先に落とす', () => {
    const md = `${front}\n\n${nav}\n\n${prose}`;
    const r = run(md, 400);
    expect(r.markdown.startsWith(front)).toBe(true);
    expect(r.markdown).toContain('10月1日');
    // 先頭のナビは動かさず残すが、残せなかった分（本文の続き）は後ろから落とすため、
    // 取り分の小さい2件目のようなページでナビだけが残ることはない
    expect(r.markdown).toContain('10月4日');
    expect(r.markdown).not.toContain('10月30日');
    expect(r.markdownTruncated.totalChars).toBe(md.length);
  });

  test('全文が収まるときは並びを変えない', () => {
    const md = `${front}\n\n${nav}\n\nライブの予定です。`;
    const r = run(md, 5000);
    expect(r.markdown).toBe(md);
    expect(r.markdownTruncated).toBeUndefined();
  });

  test('ラベルが長いリンク一覧（ニュース・予定）は本文として動かさない', () => {
    const news = '-   [2026.10.15 ＝LOVE 9th ANNIVERSARY PREMIUM CONCERT 開催決定](https://a.example/1)\n-   [2026.10.10 新曲のミュージックビデオ公開のお知らせ](https://a.example/2)';
    const md = `${news}\n\n${prose}`;
    expect(run(md, 400).markdown.startsWith('-   [2026.10.15')).toBe(true);
  });

  test('ナビしかないページ、コードフェンスを含むページは変えない', () => {
    expect(run(`${front}\n\n${nav}`, 100).markdown.includes('[HOME]')).toBe(true);
    const fenced = `${nav}\n\n\`\`\`\ncode\n\n${nav}\n\`\`\`\n\n${prose}`;
    expect(run(fenced, 300).markdown.startsWith('-   [HOME]')).toBe(true);
  });

  test('実データ(equal-love.jp 相当): 空ラベルの行と画像リンクが混じったナビが先に落ちる', () => {
    const imageIcon = '-   [![x](https://equal-love.jp/static/x.svg)](https://twitter.com/equal_love_12)';
    const md = `${front}\n\n${nav}\n-\n${imageIcon}\n-\n\n${prose}`;
    const r = run(md, 400);
    // 本文が残り、先頭のナビは先頭切り取りで落ちる分だけ落ちる
    expect(r.markdown).toContain('ライブの予定です');
    expect(r.markdown).toContain('10月2日');
    expect(r.markdownTruncated.totalChars).toBe(md.length);
  });
});

describe('evidence の応答（REST と MCP で同じ）は、回答に使わない欄と空白を外す', () => {
  const page = () => ({
    ...baseItem(),
    domain: 'example.com', directFetch: true, scrapeAttemptIndex: 3, twitterHandle: 'example', socialLinks: { twitter: 'https://x.com/example' },
    contentStatus: 'body', ogImage: 'https://example.com/og.png', media: { type: 'video', thumbnail: 'https://example.com/v.jpg' },
    textFragmentUrl: 'https://example.com/article#:~:text=Answer', author: 'Writer',
  });
  const input = (...results: Array<Record<string, any>>) => ({ ...response(), results, realtime: { items: [{ id: '1', text: '投稿', media: ['https://pbs.example/1.jpg'] }] } });
  const respond = (source: Record<string, any>, options = {}): any => {
    const rest = formatIntegratedSearchHostResponse(source, { responseMode: 'evidence', ...options });
    expect(JSON.parse(serializeIntegratedSearchMcpResponse(source, { responseMode: 'evidence', ...options }))).toEqual(rest);
    return rest;
  };

  test('取得の記録・URL と重なる値・いつも同じ値・説明文・ページの画像の URL を外し、ほかは残す', () => {
    const out = respond(input(page()));
    expect(out.results[0]).toEqual({
      title: 'Fixture', url: 'https://example.com/article', snippet: 'search snippet', highlights: ['## Target\nAnswer evidence'], publishedTime: '2026-09-16T12:00:00Z',
      siteName: 'Fixture Site', pageType: 'article', cached: false, textFragmentUrl: 'https://example.com/article#:~:text=Answer', author: 'Writer',
    });
    expect(out.realtime.items[0].media).toEqual(['https://pbs.example/1.jpg']);
    expect(respond(input({ ...page(), source: 'x', contentStatus: 'metadata_only' })).results[0]).toMatchObject({ source: 'x', contentStatus: 'metadata_only' });
  });

  test('includeMedia: true のときは、ページの画像の URL も返す', () => {
    expect(respond(input(page()), { includeMedia: true }).results[0]).toMatchObject({ ogImage: 'https://example.com/og.png', media: { type: 'video' } });
    expect(respond(input(page()), { includeMedia: false }).realtime.items[0].media).toBeUndefined();
  });

  test('説明文は、ページの根拠が無いとき（取得の失敗・本文を取っていない）は残す', () => {
    const { markdown: _markdown, highlights: _highlights, ...bare } = page();
    for (const item of [bare, { ...page(), scrapeError: 'timeout' }, { ...page(), isSnippetFallback: true }]) expect(respond(input(item)).results[0].description).toBe('page description');
  });

  test('説明文は、ハイライトや Markdown があっても、ページの本文でなければ残す', () => {
    const snippetOnly = { ...page(), highlights: [`${SNIPPET_EVIDENCE_PREFIX}search snippet`] };
    const { highlights: _highlights, ...headerOnly } = { ...page(), markdown: '---\nsiteName: "Fixture Site"\n---', contentStatus: 'metadata_only' };
    const blocked = { ...page(), highlights: undefined, markdown: 'HTTP 403 が返ったため、本文として扱いません。', contentStatus: 'unavailable' };
    for (const item of [snippetOnly, headerOnly, blocked]) expect(respond(input(item)).results[0].description).toBe('page description');
    expect(respond(input({ ...page(), contentStatus: 'structured_data' })).results[0].description).toBeUndefined();
  });

  test('空行と、表のマスの前後の空白を詰める。コードの中と、表のあとの空行は残す', () => {
    const text = '## 料金\n\n前の文です。\n\n\n| 種類 | 料金 |\n| --- | --- |\n| 大人 |  1,000 円 |\n\n| 時間 |\n| --- |\n\n```js\na | b\n\nc\n```\n\n- 後の文です。';
    const squeezed = '## 料金\n前の文です。\n|種類|料金|\n|---|---|\n|大人|1,000 円|\n\n|時間|\n|---|\n\n```js\na | b\n\nc\n```\n- 後の文です。';
    expect(respond(input({ ...page(), highlights: [text] })).results[0].highlights).toEqual([squeezed]);
    // 短いページで、ハイライトの代わりに返す全文も同じ
    expect(respond(input({ ...page(), markdown: text, highlights: ['前の文です。'] })).results[0].markdown).toBe(squeezed);
  });

  test('空行を外して意味が変わるところは残す: コードの見本の中、見出しの下線に見える --- の前、字下げした表のあと', () => {
    const squeeze = (text: string) => respond(input({ ...page(), highlights: [text] })).results[0].highlights[0];
    // 囲みの中の ```python は閉じる行でない（情報の付いた行では閉じない）。長い囲みは、短い囲みでは閉じない
    const sample = '```\n```python\na = 1\n\nb = 2\n```';
    const nested = '````md\n```\na\n\nb\n```\n\nc\n````';
    const tilde = '~~~\n```\n\na\n~~~';
    for (const code of [sample, nested, tilde]) expect(squeeze(`前の文です。\n\n${code}\n\n後の文です。`)).toBe(`前の文です。\n${code}\n後の文です。`);
    // 1 行の中で閉じた ``` は囲みでない
    expect(squeeze('```npm i```\n\n次の文です。\n\nその次です。')).toBe('```npm i```\n次の文です。\nその次です。');
    expect(squeeze('受付は 9 時です。\n\n---\n\n場所は 1 階です。')).toBe('受付は 9 時です。\n\n---\n場所は 1 階です。');
    expect(squeeze('- 持ち物\n\n    | 品 | 数 |\n    | --- | --- |\n    | 傘 | 1 |\n\n表のあとの文です。')).toBe('- 持ち物\n|品|数|\n|---|---|\n|傘|1|\n\n表のあとの文です。');
  });

  test('頼まれた Markdown・X の投稿・full・verbose は変えない', () => {
    const text = '# 本文\n\n| a | b |\n| --- | --- |';
    expect(respond(input({ ...page(), markdown: text }), { explicitFormats: ['markdown'] }).results[0].markdown).toBe(text);
    expect(respond(input({ ...page(), url: 'https://x.com/a/status/1', markdown: text })).results[0].markdown).toBe(text);
    const source = input(page());
    expect(respond(source, { responseMode: 'full' })).toEqual(source);
    expect(respond(source, { verbose: true })).toEqual(source);
  });
});

describe('includeMedia', () => {
  const response = () => ({
    query: 'q',
    results: [{
      url: 'https://a.example/',
      ogImage: 'https://a.example/og.png',
      media: { type: 'youtube', url: 'https://youtu.be/x' },
      images: [{ url: 'https://a.example/flyer.png' }],
      highlights: ['![画像](https://a.example/h.png) は触らない'],
      markdown: '# 見出し\n\n![ライブの写真](https://a.example/p.jpg)\n\n本文 ![](https://a.example/blank.png) 続き',
    }],
    realtime: { items: [{ id: '1', text: '投稿', media: ['https://pbs.example/1.jpg'] }] },
  });

  test('false のとき ogImage・media・本文の画像記法を省き、alt は残す', () => {
    const out: any = formatIntegratedSearchHostResponse(response(), { includeMedia: false });
    const r = out.results[0];
    expect(r.ogImage).toBeUndefined();
    expect(r.media).toBeUndefined();
    expect(r.markdown).toBe('# 見出し\n\n[画像: ライブの写真]\n\n本文  続き');
    expect(out.realtime.items[0].media).toBeUndefined();
    expect(out.realtime.items[0].text).toBe('投稿');
    // 明示要求の images・highlights は触らない
    expect(r.images).toEqual([{ url: 'https://a.example/flyer.png' }]);
    expect(r.highlights).toEqual(['![画像](https://a.example/h.png) は触らない']);
  });

  test('evidence でも verbose でも false なら省く', () => {
    expect((formatIntegratedSearchHostResponse(response(), { includeMedia: false, responseMode: 'evidence' }) as any).results[0].ogImage).toBeUndefined();
    expect((formatIntegratedSearchHostResponse(response(), { includeMedia: false, verbose: true }) as any).realtime.items[0].media).toBeUndefined();
  });

  test('未指定・true は従来どおり（full は同一オブジェクトのまま）', () => {
    const input = response();
    expect(formatIntegratedSearchHostResponse(input, {})).toBe(input);
    expect(formatIntegratedSearchHostResponse(input, { includeMedia: true })).toBe(input);
  });

  test('入力を書き換えない', () => {
    const input = response();
    const copy = JSON.parse(JSON.stringify(input));
    formatIntegratedSearchHostResponse(input, { includeMedia: false });
    expect(input).toEqual(copy);
  });

  test('maxTotalChars と併用すると、画像記法を除いた長さで配分される', () => {
    const md = `![写真](https://a.example/${'x'.repeat(900)}.jpg)\n\n本文`;
    const out: any = formatIntegratedSearchHostResponse({ results: [{ url: 'https://a.example/', markdown: md }] }, { includeMedia: false, maxTotalChars: 1000 });
    expect(out.results[0].markdownTruncated).toBeUndefined();
    expect(out.results[0].markdown).toBe('[画像: 写真]\n\n本文');
  });
});

describe('stripMedia and the markdown budget', () => {
  test('maxTotalChars と併用すると、画像記法を除いた長さで配分される', () => {
    const md = `![写真](https://a.example/${'x'.repeat(900)}.jpg)\n\n本文`;
    const out: any = formatIntegratedSearchHostResponse({ results: [{ url: 'https://a.example/', markdown: md }] }, { includeMedia: false, maxTotalChars: 1000 });
    expect(out.results[0].markdownTruncated).toBeUndefined();
    expect(out.results[0].markdown).toBe('[画像: 写真]\n\n本文');
  });
});
