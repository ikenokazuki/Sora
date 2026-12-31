import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConvertLimitError, CONVERTED_IN_PROCESS_WARNING, convertChildConcurrency, convertChildLimits, convertChildMemoryMb, convertPage, convertSlots, convertsInChild, countTagsUpTo, rememberLast, resetConvertWarnings, RS_UNAVAILABLE_WARNINGS, STANDARD_CHILD_MIN_TAGS } from './html_convert.js';
import { convertHtmlToMarkdown } from './html_parser.js';
import { detectMemoryLimitBytes } from './memory_limit.js';
import { failureClass } from './routes/utils.js';
import { getSecurityMetrics } from './security/metrics.js';

const GB = 1024 ** 3;
const MB = 1024 ** 2;

describe('機械のメモリから決める値（cgroup の上限と搭載メモリの小さい方）', () => {
  test('同時に動かす変換の子は、4GB 以上なら 2、それ未満と分からないときは 1（今のやり方〔本体で 1 件ずつ〕よりメモリの最大を増やさない）', () => {
    expect(convertChildConcurrency(undefined)).toBe(1);
    expect(convertChildConcurrency(1 * GB)).toBe(1);
    expect(convertChildConcurrency(4 * GB - 1)).toBe(1);
    expect(convertChildConcurrency(4 * GB)).toBe(2);
    expect(convertChildConcurrency(64 * GB)).toBe(2);
  });

  test('1 件の子のメモリの上限は、機械のメモリの 25%（256〜1,024 MB に丸める）。分からないときは 1,024 MB', () => {
    expect(convertChildMemoryMb(undefined)).toBe(1024);
    expect(convertChildMemoryMb(512 * MB)).toBe(256);
    expect(convertChildMemoryMb(1 * GB)).toBe(256);
    expect(convertChildMemoryMb(1.5 * GB)).toBe(384);
    expect(convertChildMemoryMb(2 * GB)).toBe(512);
    expect(convertChildMemoryMb(4 * GB)).toBe(1024);
    expect(convertChildMemoryMb(16 * GB)).toBe(1024);
  });
});

describe('要素（開きタグ）の数え方', () => {
  test('`<` の直後が英字のものだけを数える（閉じタグ・`<!--`・`<!doctype`・数字・空白は数えない。コメントやスクリプトの中の `<x>` は数える〔多めに数える側にだけずれる〕）', () => {
    expect(countTagsUpTo('<!doctype html><html><body><p>a < b</p><!-- <x> --></body></html>', 100)).toBe(4);
    expect(countTagsUpTo('<a><B><1><-></a>', 100)).toBe(2);
    expect(countTagsUpTo('', 100)).toBe(0);
  });

  test('上限を超えたら数えるのをやめ、上限 + 1 を返す（大きいページの全体を数えない）', () => {
    expect(countTagsUpTo('<p>'.repeat(50), 10)).toBe(11);
    expect(countTagsUpTo('<p>'.repeat(10), 10)).toBe(10);
  });
});

describe('変換をどこでするか', () => {
  test('strict は、小さなページでも子で変換する（全員の要求を処理するメインスレッドを止めない）', () => {
    expect(convertsInChild('<p>x</p>', 'strict')).toBe(true);
  });

  test('standard は、要素が 1 万を超えるページだけ子で変換する（境界: 1 万ちょうどは本体の中）', () => {
    expect(STANDARD_CHILD_MIN_TAGS).toBe(10_000);
    expect(convertsInChild('<p>'.repeat(10_000), 'standard')).toBe(false);
    expect(convertsInChild('<p>'.repeat(10_001), 'standard')).toBe(true);
    expect(convertsInChild('<p>x</p>', 'standard')).toBe(false);
  });
});

// ==========================================
// convertPage（本体の中か、別プロセスかを決めて変換する）
// ==========================================

const PARAGRAPH = '<p>これは本文の段落です。<a href="/next">次の記事</a>への案内と、ふつうの長さの文章が続きます。</p>';
const ARTICLE = `<html><head><title>題名</title></head><body><main>${PARAGRAPH.repeat(10)}</main></body></html>`;
/** 要素が 1 万を超えるページ（p と b で 1 段落 2 つ × 5,001） */
const BIG = `<html><head><title>大きい</title></head><body><main>${'<p>段落の <b>太字</b> の文です。</p>'.repeat(5001)}</main></body></html>`;
const URL_A = 'https://example.com/a';
const inline = (html: string) => convertHtmlToMarkdown(html, URL_A, 10_000, false, true);

/** 偽の子（bun -e の台本）。標準入力は読まない */
const fakeChild = (body: string): string[] => [process.execPath, '--no-env-file', '-e', body];
const MIN_RESULT = { title: 't', markdown: 'm', fullMarkdown: 'm', contentStatus: 'body', isTruncated: false, links: [], estimatedTokens: 1 };
const printLine = (line: object): string => `console.log(${JSON.stringify(JSON.stringify(line))});`;

const spawned: number[] = [];
const onSpawn = (pid: number) => void spawned.push(pid);
afterEach(() => {
  spawned.length = 0;
  resetConvertWarnings();
});

describe('convertPage: どこで変換するか', () => {
  test('standard の小さなページは、今までどおり本体の中で変換する（子を起こさない）', async () => {
    const { parsed, warnings } = await convertPage({ html: ARTICLE, url: URL_A, maxChars: 10_000 }, { child: { level: 'standard', onSpawn } });
    expect(spawned).toHaveLength(0);
    expect(parsed.markdown).toBe(inline(ARTICLE).markdown);
    expect(warnings).toEqual([]);
  });

  test('standard でも、要素が 1 万を超えるページは子で変換し、本体の中と同じ結果を返す。終わったら順番の枠を返す', async () => {
    expect(countTagsUpTo(BIG, 20_000)).toBeGreaterThan(STANDARD_CHILD_MIN_TAGS);
    const { parsed } = await convertPage({ html: BIG, url: URL_A, maxChars: 10_000 }, { child: { level: 'standard', onSpawn } });
    expect(spawned).toHaveLength(1);
    expect(parsed.markdown).toBe(inline(BIG).markdown);
    expect(parsed.title).toBe('大きい');
    expect(convertSlots.activeCount).toBe(0);
  });

  test('strict は、小さなページも子で変換する', async () => {
    const { parsed } = await convertPage({ html: ARTICLE, url: URL_A, maxChars: 10_000 }, { child: { level: 'strict', onSpawn } });
    expect(spawned).toHaveLength(1);
    expect(parsed.markdown).toBe(inline(ARTICLE).markdown);
    expect(parsed.links).toEqual(inline(ARTICLE).links);
  });

  test('子で変換するとき、頼まれていない大きな欄は受け取らない（links は空・tables は無し）', async () => {
    const { parsed } = await convertPage({ html: ARTICLE, url: URL_A, maxChars: 10_000 }, { want: { links: false, tables: false }, child: { level: 'strict' } });
    expect(parsed.links).toEqual([]);
    expect(parsed.tables).toBeUndefined();
    expect(parsed.markdown).toBe(inline(ARTICLE).markdown);
  });

  test('入口が見つからないとき、standard は本体の中で変換し、そのことを 1 回だけ知らせる。strict は失敗する（本体の中で変換しない）', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'sora-no-entry-'));
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const first = await convertPage({ html: BIG, url: URL_A, maxChars: 10_000 }, { child: { level: 'standard', entryDir: empty, onSpawn } });
      await convertPage({ html: BIG, url: URL_A, maxChars: 10_000 }, { child: { level: 'standard', entryDir: empty, onSpawn } });
      expect(first.parsed.markdown).toBe(inline(BIG).markdown);
      expect(spawned).toHaveLength(0);
      expect(warn.mock.calls.filter(([text]) => String(text).includes('html_convert_child_main.ts'))).toHaveLength(1);
      await expect(convertPage({ html: ARTICLE, url: URL_A, maxChars: 10_000 }, { child: { level: 'strict', entryDir: empty } })).rejects.toThrow('html_convert_child_main.ts');
    } finally {
      warn.mockRestore();
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe('convertPage: 子の上限と約束', () => {
  const metric = (name: string) => getSecurityMetrics()[name] ?? 0;

  test('メモリの上限を超えた子は止め、上限を書いた失敗にする（それまでの結果は返さない）。止めたことを数える', async () => {
    const before = metric('sora_convert_child_killed_memory_total');
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const error = await convertPage({ html: ARTICLE, url: URL_A, maxChars: 10_000 }, { child: { level: 'strict', limits: { memoryMb: 1 } } }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConvertLimitError);
      expect((error as ConvertLimitError).reason).toBe('memory');
      expect((error as Error).message).toContain('メモリの上限（1 MB）');
    } finally {
      warn.mockRestore();
    }
    expect(metric('sora_convert_child_killed_memory_total')).toBe(before + 1);
    expect(convertSlots.activeCount).toBe(0);
  });

  test('standard は、メモリの上限で止めたページ・子を起動できなかったページを、本体の中で 1 回だけ変換し直し、警告を付ける（v4.2.0 と同じ経路）', async () => {
    const before = metric('sora_convert_child_killed_memory_total');
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const child of [{ limits: { memoryMb: 1 } }, { command: [join(tmpdir(), 'sora-no-such-convert-child')] }]) {
        const { parsed, warnings } = await convertPage({ html: BIG, url: URL_A, maxChars: 10_000 }, { child: { level: 'standard', onSpawn, ...child } });
        expect(parsed.markdown).toBe(inline(BIG).markdown);
        expect(warnings).toEqual([CONVERTED_IN_PROCESS_WARNING]);
        expect(convertSlots.activeCount).toBe(0);
      }
    } finally {
      warn.mockRestore();
    }
    expect(spawned).toHaveLength(1);
    expect(metric('sora_convert_child_killed_memory_total')).toBe(before + 1);
  });

  test('standard でも、時間の上限・約束違反で止めた子は、本体の中で変換し直さない（失敗のまま）', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const timedOut = await convertPage({ html: BIG, url: URL_A, maxChars: 10_000 }, { child: { level: 'standard', command: fakeChild('setInterval(() => {}, 1000);'), limits: { hardMs: 200 } } }).catch((e: unknown) => e);
      expect((timedOut as ConvertLimitError).reason).toBe('time');
      const broken = await convertPage({ html: BIG, url: URL_A, maxChars: 10_000 }, { child: { level: 'standard', command: fakeChild("console.log('not json');") } }).catch((e: unknown) => e);
      expect((broken as ConvertLimitError).reason).toBe('protocol');
    } finally {
      warn.mockRestore();
    }
  });

  test('strict は、子を起動できなくても失敗のまま（本体の中で変換しない）', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const error = await convertPage({ html: ARTICLE, url: URL_A, maxChars: 10_000 }, { child: { level: 'strict', command: [join(tmpdir(), 'sora-no-such-convert-child')] } }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConvertLimitError);
      expect((error as ConvertLimitError).reason).toBe('crashed');
    } finally {
      warn.mockRestore();
    }
  });

  test('子がシグナル（SIGKILL。カーネルの OOM killer の止め方）で終わったら、記録の行に、イメージの確認（convert-isolation-check の 6）が探す文言が出る。終了コードで終わったときは出ない', async () => {
    const phrase = /const KERNEL_KILLED = '([^']+)'/.exec(readFileSync(join(import.meta.dir, '../scripts/convert-isolation-check.ts'), 'utf8'))?.[1];
    expect(phrase).toBeString();
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const killed = await convertPage({ html: ARTICLE, url: URL_A, maxChars: 10_000 }, { child: { level: 'strict', command: fakeChild("process.kill(process.pid, 'SIGKILL');") } }).catch((e: unknown) => e);
      const exited = await convertPage({ html: ARTICLE, url: URL_A, maxChars: 10_000 }, { child: { level: 'strict', command: fakeChild('process.exit(3);') } }).catch((e: unknown) => e);
      expect([killed, exited].map((e) => e instanceof ConvertLimitError && e.reason)).toEqual(['crashed', 'crashed']);
      const lines = warn.mock.calls.map(([text]) => String(text)).filter((text) => text.includes('[Sora/変換]'));
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain(phrase!);
      expect(lines[1]).not.toContain(phrase!);
    } finally {
      warn.mockRestore();
    }
  });

  test('時間の上限を過ぎた子は止め、「タイムアウト」の失敗にする（REST は 408）', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const error = await convertPage({ html: ARTICLE, url: URL_A, maxChars: 10_000 }, { child: { level: 'strict', command: fakeChild('setInterval(() => {}, 1000);'), limits: { hardMs: 200 } } }).catch((e: unknown) => e);
      expect((error as ConvertLimitError).reason).toBe('time');
      expect((error as Error).message).toContain('タイムアウト');
      expect(failureClass(error)).toEqual({ code: 'TIMEOUT', status: 408, retryable: true });
    } finally {
      warn.mockRestore();
    }
  });

  test('形の合わない結果（乗っ取られた子など）は、約束違反として捨てて失敗にする', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const line of [{ t: 'done', result: { ...MIN_RESULT, markdown: 1 }, rsUnavailable: [], counters: {} }, { t: 'done', result: MIN_RESULT, rsUnavailable: [], counters: { sora_api_key_total: 1 } }, { t: 'other' }]) {
        const error = await convertPage({ html: ARTICLE, url: URL_A, maxChars: 10_000 }, { child: { level: 'strict', command: fakeChild(printLine(line)) } }).catch((e: unknown) => e);
        expect((error as ConvertLimitError).reason).toBe('protocol');
      }
    } finally {
      warn.mockRestore();
    }
  });

  test('子が返した変換の例外は、同じ名前・同じ文で投げ直す（上限の失敗にしない）', async () => {
    const error = await convertPage({ html: ARTICLE, url: URL_A, maxChars: 10_000 }, { child: { level: 'strict', command: fakeChild(printLine({ t: 'error', name: 'SyntaxError', message: 'セレクタが正しくありません' })) } }).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(ConvertLimitError);
    expect((error as Error).name).toBe('SyntaxError');
    expect((error as Error).message).toBe('セレクタが正しくありません');
  });

  test('子が数えた本文の抽出のカウンターは、本体の /metrics に足す。本文の抽出が使えなかったことは、利用者向けの警告の文にする', async () => {
    const before = metric('sora_main_content_rs_failed_total');
    const line = { t: 'done', result: MIN_RESULT, rsUnavailable: ['content'], counters: { sora_main_content_rs_failed_total: 2 } };
    const { parsed, warnings } = await convertPage({ html: ARTICLE, url: URL_A, maxChars: 10_000 }, { child: { level: 'strict', command: fakeChild(printLine(line)) } });
    expect(parsed.markdown).toBe('m');
    expect(warnings).toEqual([RS_UNAVAILABLE_WARNINGS.content]);
    expect(metric('sora_main_content_rs_failed_total')).toBe(before + 2);
  });

  test('子には、運用者の秘密を渡さない（PATH など bun を動かすのに要るものだけ）', async () => {
    process.env.SORA_API_KEY_FOR_TEST = 'sk-convert-secret';
    try {
      const script = `const leaked = process.env.SORA_API_KEY_FOR_TEST ?? ''; const path = process.env.PATH ? 'PATH' : ''; console.log(JSON.stringify({ t: 'done', result: { ...${JSON.stringify(MIN_RESULT)}, title: leaked + '|' + path }, rsUnavailable: [], counters: {} }));`;
      const { parsed } = await convertPage({ html: ARTICLE, url: URL_A, maxChars: 10_000 }, { child: { level: 'strict', command: fakeChild(script) } });
      expect(parsed.title).toBe('|PATH');
    } finally {
      delete process.env.SORA_API_KEY_FOR_TEST;
    }
  });
});

describe('convertPage: 本文の抽出（rs-trafilatura）', () => {
  const rsDir = mkdtempSync(join(tmpdir(), 'sora-convert-rs-'));
  const listing = join(rsDir, 'listing');
  writeFileSync(listing, `#!/bin/sh\ncat > /dev/null\nprintf '%s' '{"page_type":"listing","content_html":"<ul>${'<li>抽出した予定の一覧です。今月の公演の予定をまとめました。</li>'.repeat(20)}</ul>"}'\n`);
  chmodSync(listing, 0o755);
  const saved = process.env.SORA_RS_TRAFILATURA_PATH;
  beforeAll(() => {
    process.env.SORA_RS_TRAFILATURA_PATH = listing;
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.SORA_RS_TRAFILATURA_PATH;
    else process.env.SORA_RS_TRAFILATURA_PATH = saved;
    rmSync(rsDir, { recursive: true, force: true });
  });

  test('子で変換するとき、本文の抽出も子の中でし、その本文で変換する（コマンドの場所は本体が渡す）', async () => {
    const { parsed, warnings } = await convertPage({ html: ARTICLE, url: URL_A, maxChars: 10_000 }, { mainContent: {}, child: { level: 'strict', onSpawn } });
    expect(spawned).toHaveLength(1);
    expect(parsed.markdown).toContain('抽出した予定の一覧です');
    expect(warnings).toEqual([]);
  });

  test('本体の中で変換するときも、今までどおり本文の抽出をして、その本文で変換する', async () => {
    const { parsed } = await convertPage({ html: ARTICLE, url: URL_A, maxChars: 10_000 }, { mainContent: {}, child: { level: 'standard', onSpawn } });
    expect(spawned).toHaveLength(0);
    expect(parsed.markdown).toContain('抽出した予定の一覧です');
  });

  test('本文の抽出を頼まなければ、抽出しない（ブラウザの描画を待つ間の確認など）', async () => {
    for (const level of ['strict', 'standard'] as const) {
      const { parsed } = await convertPage({ html: ARTICLE, url: URL_A, maxChars: 10_000 }, { child: { level } });
      expect(parsed.markdown).not.toContain('抽出した予定の一覧です');
      expect(parsed.markdown).toBe(inline(ARTICLE).markdown);
    }
  });
});

describe('convertPage: 子の行の検査（つづき）', () => {
  test('JSON として読めない行・数えすぎたカウンターは、約束違反', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const script of ["console.log('not json');", printLine({ t: 'done', result: MIN_RESULT, rsUnavailable: [], counters: { sora_main_content_rs_failed_total: 11 } })]) {
        const error = await convertPage({ html: ARTICLE, url: URL_A, maxChars: 10_000 }, { child: { level: 'strict', command: fakeChild(script) } }).catch((e: unknown) => e);
        expect((error as ConvertLimitError).reason).toBe('protocol');
      }
    } finally {
      warn.mockRestore();
    }
  });

  test('子が返した例外の名前と文は、長さを切る（利用者に見える文になりうる）', async () => {
    const error = await convertPage({ html: ARTICLE, url: URL_A, maxChars: 10_000 }, { child: { level: 'strict', command: fakeChild(printLine({ t: 'error', name: 'N'.repeat(500), message: 'M'.repeat(5000) })) } }).catch((e: unknown) => e);
    expect((error as Error).name).toBe('N'.repeat(100));
    expect((error as Error).message).toBe('M'.repeat(300));
  });
});

describe('rememberLast（ブラウザの描画を待つ間の確認が、同じ HTML を続けて確かめるとき、変換を 1 回で済ませる）', () => {
  test('直前と同じ HTML と URL なら、覚えた答えを返す。違えば確かめ直す（覚えるのは直前の 1 件だけ）', async () => {
    const calls: string[] = [];
    const check = rememberLast(async (html: string, url: string) => {
      calls.push(`${url}|${html}`);
      return html.length > 3;
    });
    expect(await check('<p>a</p>', 'u1')).toBe(true);
    expect(await check('<p>a</p>', 'u1')).toBe(true);
    expect(calls).toHaveLength(1);
    expect(await check('<p>a</p>', 'u2')).toBe(true);
    expect(await check('ab', 'u2')).toBe(false);
    expect(await check('<p>a</p>', 'u1')).toBe(true);
    expect(calls).toEqual(['u1|<p>a</p>', 'u2|<p>a</p>', 'u2|ab', 'u1|<p>a</p>']);
  });

  test('確かめる関数が失敗したら、覚えない（次は確かめ直す）', async () => {
    let n = 0;
    const check = rememberLast(async () => {
      n++;
      if (n === 1) throw new Error('混み合っています');
      return true;
    });
    await expect(check('<p>a</p>', 'u')).rejects.toThrow('混み合っています');
    expect(await check('<p>a</p>', 'u')).toBe(true);
    expect(n).toBe(2);
  });
});

describe('convertPage: 止めたときの運用者向けのログ', () => {
  test('ページはホスト名だけを書く（URL のパス・問い合わせの署名や鍵を、ログに出さない）', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await convertPage({ html: ARTICLE, url: 'https://example.com/private/path?token=sk-secret-token', maxChars: 10_000 }, { child: { level: 'strict', command: fakeChild("console.log('not json');") } }).catch(() => {});
      const logged = warn.mock.calls.map(([text]) => String(text)).join('\n');
      expect(logged).toContain('example.com');
      expect(logged).not.toContain('sk-secret-token');
      expect(logged).not.toContain('/private/path');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('convertPage: 子に渡す変換の引数', () => {
  // どの引数も、結果を変えるページ（消す要素・取り出す要素・リンク・data: の画像）
  const PAGE = `<html><head><title>引数</title></head><body><main>${PARAGRAPH.repeat(5)}<div class="ad">広告の文は消えるはずです</div><p id="price">価格は 1,200 円です</p><p><img src="data:image/png;base64,iVBORw0KGgo=" alt="小さな画像"></p></main></body></html>`;
  const args = { removeSelectors: ['.ad'], selectors: { price: '#price' }, stripLinks: true, keepDataImages: true };
  const inlineWith = (extra: Partial<typeof args>) => convertHtmlToMarkdown(PAGE, URL_A, 10_000, false, true, extra.selectors, extra.removeSelectors, extra.stripLinks, extra.keepDataImages ?? false);

  test('removeSelectors・selectors・stripLinks・keepDataImages を、本体の中の変換と同じに渡す（どれも、渡さないと結果が変わるページで）', async () => {
    const plain = inlineWith({});
    const expected = inlineWith(args);
    expect(expected.markdown).not.toBe(plain.markdown);
    expect(expected.markdown).not.toContain('広告の文');
    expect(plain.markdown).toContain('[次の記事](');
    expect(expected.markdown).not.toContain('[次の記事](');
    expect(expected.markdown).toContain('data:image/png');
    expect(expected.extracted).toEqual({ price: '価格は 1,200 円です' });
    const { parsed } = await convertPage({ html: PAGE, url: URL_A, maxChars: 10_000, ...args }, { child: { level: 'strict' } });
    expect(parsed.markdown).toBe(expected.markdown);
    expect(parsed.extracted).toEqual(expected.extracted);
  });
});

describe('convertChildLimits（子の上限）', () => {
  test('時間は水準の表（strict 30 秒・standard 60 秒）、メモリは機械のメモリから（convertChildMemoryMb）、出力量は 64MB', () => {
    const saved = process.env.SORA_ISOLATION;
    try {
      process.env.SORA_ISOLATION = 'strict';
      expect(convertChildLimits().hardMs).toBe(30_000);
      process.env.SORA_ISOLATION = 'standard';
      expect(convertChildLimits().hardMs).toBe(60_000);
    } finally {
      if (saved === undefined) delete process.env.SORA_ISOLATION;
      else process.env.SORA_ISOLATION = saved;
    }
    expect(convertChildLimits().memoryMb).toBe(convertChildMemoryMb(detectMemoryLimitBytes()));
    expect(convertChildLimits().maxOutputBytes).toBe(64 * MB);
    expect(convertChildLimits({ hardMs: 5 }).hardMs).toBe(5);
  });
});

describe('本文の抽出が動いている間に、結果を待たない読み取り（メタデータ・リンク・表など）を進める', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sora-overlap-'));
  const saved = process.env.SORA_RS_TRAFILATURA_PATH;
  afterEach(() => {
    if (saved === undefined) delete process.env.SORA_RS_TRAFILATURA_PATH;
    else process.env.SORA_RS_TRAFILATURA_PATH = saved;
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const HTML = '<html><head><title>題</title></head><body><nav><a href="/n">案内</a></nav><ul><li>予定その一です</li><li>予定その二です</li></ul></body></html>';
  const RS_JSON = '{"page_type":"listing","content_html":"<ul><li>予定その一です</li><li>予定その二です</li></ul>"}';
  const command = (name: string, body: string) => {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\ncat > /dev/null\n${body}\n`);
    chmodSync(path, 0o755);
    process.env.SORA_RS_TRAFILATURA_PATH = path;
    return path;
  };

  test('抽出のコマンドが終わる前に、読み取りが進む。結果は、抽出の結果を後から渡した変換と同じ', async () => {
    const go = join(dir, 'go');
    command('waits', `while [ ! -e "${go}" ]; do sleep 0.02; done\nprintf '%s' '${RS_JSON}'`);
    // selectors は読み取りの途中で読まれるので、読まれたらコマンドを終わらせる。順番に動かすと、コマンドは時間切れ（5 秒）になり、本文が変わる
    const selectors = {
      get title() {
        writeFileSync(go, '');
        return 'title';
      },
    };
    const { parsed, warnings } = await convertPage({ html: HTML, url: 'https://example.com/a', maxChars: 10_000, selectors }, { mainContent: {}, child: { level: 'standard' } });
    expect(warnings).toEqual([]);
    expect(parsed).toEqual(
      convertHtmlToMarkdown(HTML, 'https://example.com/a', 10_000, false, true, { title: 'title' }, undefined, undefined, false, { pageType: 'listing', contentHtml: '<ul><li>予定その一です</li><li>予定その二です</li></ul>' }),
    );
    expect(parsed.markdown).toContain('予定その二です');
    expect(parsed.markdown).not.toContain('案内');
  }, 15_000);

  test('読み取りの誤りは、抽出が終わってから投げる（抽出のコマンドと、借りた uid を残さない）', async () => {
    const done = join(dir, 'done');
    command('slow', `sleep 0.3\ntouch "${done}"\nprintf '%s' '${RS_JSON}'`);
    const selectors = {
      get title(): string {
        throw new Error('読み取りの誤り');
      },
    };
    await expect(convertPage({ html: HTML, url: 'https://example.com/a', maxChars: 10_000, selectors }, { mainContent: {}, child: { level: 'standard' } })).rejects.toThrow('読み取りの誤り');
    expect(existsSync(done)).toBe(true);
  }, 15_000);

  test('抽出のコマンドを起動できないときも、読み取りは 1 回だけして、Readability の本文を返す', async () => {
    process.env.SORA_RS_TRAFILATURA_PATH = join(dir, 'missing');
    let reads = 0;
    const selectors = {
      get title() {
        reads++;
        return 'title';
      },
    };
    const { parsed } = await convertPage({ html: ARTICLE, url: URL_A, maxChars: 10_000, selectors }, { mainContent: {}, child: { level: 'standard' } });
    expect(parsed).toEqual(convertHtmlToMarkdown(ARTICLE, URL_A, 10_000, false, true, { title: 'title' }));
    expect(reads).toBe(1);
  });

  // 種類の行（記事）のあとに本文を返すコマンド。呼ばれた回数を <name>.calls に残す
  const articleCommand = (name: string, seconds: string) =>
    command(name, `echo x >> "${join(dir, name)}.calls"\nprintf '{"page_type":"article"}\\n'\nsleep ${seconds}\nprintf '%s\\n' '{"main_content":"x","page_type":"article","content_html":"<p>抽出の本文</p>"}'`);
  const callsOf = (path: string) => readFileSync(`${path}.calls`, 'utf8').trim().split('\n').length;

  test('記事と分かったら、抽出の本文を待たずに Readability の本文で仕上げる。結果は、最後まで待ったときと同じ', async () => {
    const bin = articleCommand('article-long', '4');
    const started = performance.now();
    const { parsed, warnings } = await convertPage({ html: ARTICLE, url: URL_A, maxChars: 10_000 }, { mainContent: {}, child: { level: 'standard' } });
    expect(performance.now() - started).toBeLessThan(3000);
    expect(callsOf(bin)).toBe(1);
    expect(warnings).toEqual([]);
    expect(parsed).toEqual(convertHtmlToMarkdown(ARTICLE, URL_A, 10_000, false, true, undefined, undefined, undefined, false, { pageType: 'article', contentHtml: '<p>抽出の本文</p>' }));
    expect(parsed.markdown).not.toContain('抽出の本文');
  }, 15_000);

  test('記事でも、Readability の本文が短すぎるときは、抽出をやり直して、その本文を使う', async () => {
    const bin = articleCommand('article-short', '0');
    const { parsed } = await convertPage({ html: HTML, url: URL_A, maxChars: 10_000 }, { mainContent: {}, child: { level: 'standard' } });
    expect(callsOf(bin)).toBe(2);
    expect(parsed).toEqual(convertHtmlToMarkdown(HTML, URL_A, 10_000, false, true, undefined, undefined, undefined, false, { pageType: 'article', contentHtml: '<p>抽出の本文</p>' }));
    expect(parsed.markdown).toContain('抽出の本文');
  }, 15_000);
});
