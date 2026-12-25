import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as enrichment from '../enrichment.js';
import { closeDb, dbGetWatchTarget, dbListWatchTargets, setDbOpenHookForTest } from '../db.js';
import { installWatchSeqGuard } from '../test_fixtures/watch_seq_guard.js';
import { ScrapeInputError } from '../errors.js';
import { checkAllWatchTargets, checkWatchTarget, computeContentHash, registerWatchTarget, WatchSelectorNotFoundError } from './watch.js';

const TENANT = 'name:watch-test';

let directory: string;
let previousPath: string | undefined;

// 前回値（last_hash）を確認の順番（stored_seq）を進めずに書く書き込みを、試験の DB の TRIGGER で止める（src/services/watch_order.test.ts）
beforeAll(() => {
  closeDb();
  setDbOpenHookForTest(installWatchSeqGuard);
});
afterAll(() => {
  setDbOpenHookForTest(undefined);
  closeDb();
});
beforeEach(() => {
  closeDb();
  previousPath = process.env.SORA_DB_PATH;
  directory = mkdtempSync(join(tmpdir(), 'watch-f7-'));
  process.env.SORA_DB_PATH = join(directory, 'test.db');
});
afterEach(() => {
  closeDb();
  if (previousPath === undefined) delete process.env.SORA_DB_PATH;
  else process.env.SORA_DB_PATH = previousPath;
  rmSync(directory, { recursive: true, force: true });
});

const matchScrape = (content: string) => async (_opts?: unknown) => ({ content: 'fallback:' + content, extracted: { content } });
const missScrape = (content: string) => async (_opts?: unknown) => ({ content, extracted: { content: null } });

describe('F7 selector presence', () => {
  test('missing selector rejects without touching baseline', async () => {
    const { target } = await registerWatchTarget({ tenantId: TENANT, url: 'https://example.com/page', selector: '#status', initialFetch: false });
    const base = await checkWatchTarget(target.id, TENANT, matchScrape('version one text here') as never);
    expect(base.changed).toBe(false);
    const before = dbGetWatchTarget(target.id, TENANT);
    let error: unknown;
    try {
      await checkWatchTarget(target.id, TENANT, missScrape('entirely different full page body') as never);
    } catch (e) { error = e; }
    expect(error).toBeInstanceOf(WatchSelectorNotFoundError);
    expect((error as WatchSelectorNotFoundError).code).toBe('WATCH_SELECTOR_NOT_FOUND');
    const after = dbGetWatchTarget(target.id, TENANT);
    expect(after?.last_hash).toBe(before?.last_hash);
    expect(after?.last_content).toBe(before?.last_content);
    expect(after?.last_checked_at).toBe(before?.last_checked_at);
    const recovered = await checkWatchTarget(target.id, TENANT, matchScrape('version one text here') as never);
    expect(recovered.changed).toBe(false);
  });
  test('empty-string match is valid empty content, not not-found', async () => {
    const { target } = await registerWatchTarget({ tenantId: TENANT, url: 'https://example.com/empty', selector: '#blank', initialFetch: false });
    const r = await checkWatchTarget(target.id, TENANT, matchScrape('') as never);
    expect(r.changed).toBe(false);
    expect(typeof r.currentHash).toBe('string');
  });
  test('initial selector miss returns initialError with no baseline', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    let warned: string[];
    let registered: Awaited<ReturnType<typeof registerWatchTarget>>;
    try {
      registered = await registerWatchTarget(
        { tenantId: TENANT, url: 'https://example.com/gone', selector: '#nope' }, missScrape('full page') as never);
      warned = warn.mock.calls.map((c) => String(c[0]));
    } finally {
      warn.mockRestore();
    }
    const { target, initialResult, initialError } = registered;
    expect(warned).toEqual([expect.stringContaining('Initial fetch for watch target')]);
    expect(initialResult).toBeUndefined();
    expect(initialError?.code).toBe('WATCH_SELECTOR_NOT_FOUND');
    expect(dbGetWatchTarget(target.id, TENANT)?.last_hash ?? undefined).toBeUndefined();
  });
  test('batch check keeps errorCode and continues with others', async () => {
    const a = await registerWatchTarget({ tenantId: TENANT, url: 'https://example.com/a', selector: '#x', initialFetch: false });
    const b = await registerWatchTarget({ tenantId: TENANT, url: 'https://example.com/b', initialFetch: false });
    const scrape = async (opts: any) => opts.selectors ? missScrape('page')(opts) : matchScrape('b body')(opts);
    const results = await checkAllWatchTargets(TENANT, scrape as never);
    const byId = new Map(results.map((r) => [r.targetId, r]));
    expect(byId.get(a.target.id)?.errorCode).toBe('WATCH_SELECTOR_NOT_FOUND');
    expect(byId.get(b.target.id)?.errorCode).toBeUndefined();
  });
});

describe('webhookSent は送信の成否を表す', () => {
  const previousLocal = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  // 失敗の経路は想定どおり console.warn を出す。テストの出力に混ぜず、ここで受けて確かめる
  let warn: ReturnType<typeof spyOn<Console, 'warn'>>;
  const warned = () => warn.mock.calls.map((c) => c.map(String).join(' '));
  beforeEach(() => {
    warn = spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
    if (previousLocal === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = previousLocal;
  });

  // 手元の受け口。status で応答し、受け取った本文を残す
  const receiver = (status: number) => {
    const bodies: unknown[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        bodies.push(await req.json());
        return new Response('ok', { status });
      },
    });
    return { url: `http://127.0.0.1:${server.port}/hook`, bodies, stop: () => server.stop(true) };
  };

  // 初回で基準を作り、2 回目で差分を出して、2 回目の結果を返す
  const changeOnce = async (webhookUrl: string) => {
    const { target } = await registerWatchTarget({ tenantId: TENANT, url: 'https://example.com/hook', webhookUrl, initialFetch: false });
    await checkWatchTarget(target.id, TENANT, matchScrape('version one text here') as never);
    return checkWatchTarget(target.id, TENANT, matchScrape('version two text here') as never);
  };

  test('2xx で受け取られたときだけ true', async () => {
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    const hook = receiver(200);
    try {
      const res = await changeOnce(hook.url);
      expect(res.changed).toBe(true);
      expect(res.webhookSent).toBe(true);
      expect(warned()).toEqual([]);
      expect(hook.bodies).toHaveLength(1);
      expect((hook.bodies[0] as { data: { event: string } }).data.event).toBe('watch.diff_detected');
    } finally {
      hook.stop();
    }
  });

  test('受け口が 5xx を返したら false', async () => {
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    const hook = receiver(500);
    try {
      const res = await changeOnce(hook.url);
      expect(res.changed).toBe(true);
      expect(res.webhookSent).toBe(false);
      expect(warned()).toEqual([expect.stringContaining('HTTP 500')]);
      expect(hook.bodies).toHaveLength(1);
    } finally {
      hook.stop();
    }
  });

  test('つながらない先は false', async () => {
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    const res = await changeOnce('http://127.0.0.1:1/hook');
    expect(res.changed).toBe(true);
    expect(res.webhookSent).toBe(false);
    expect(warned()).toEqual([expect.stringContaining('Error sending webhook')]);
  });

  test('SSRF の判定で止められた先は false（送っていない）', async () => {
    delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    const hook = receiver(200);
    try {
      const res = await changeOnce(hook.url);
      expect(res.changed).toBe(true);
      expect(res.webhookSent).toBe(false);
      expect(warned()).toEqual([expect.stringContaining('Blocked SSRF')]);
      expect(hook.bodies).toHaveLength(0);
    } finally {
      hook.stop();
    }
  });

  test('Webhook の無い監視や、差分の無い確認では webhookSent を返さない', async () => {
    const { target } = await registerWatchTarget({ tenantId: TENANT, url: 'https://example.com/none', initialFetch: false });
    await checkWatchTarget(target.id, TENANT, matchScrape('version one text here') as never);
    const changed = await checkWatchTarget(target.id, TENANT, matchScrape('version two text here') as never);
    expect(changed.changed).toBe(true);
    expect(changed.webhookSent).toBeUndefined();
  });

  test('checkAllWatchTargets（全件の check）は変化のあった対象の Webhook をまとめて送り、結果は対象ごと', async () => {
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    // 受け口は、3 件の通知がそろうまでどれにも応答しない。時間に頼らず、同時に来た数で確かめる（1 件ずつ送る作りは止まり、テストの時間切れで落ちる）
    let inFlight = 0;
    let maxInFlight = 0;
    const storedBeforeSend: boolean[] = [];
    const held: Array<() => void> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const { data } = (await req.json()) as { data: { targetId: string } };
        storedBeforeSend.push(dbGetWatchTarget(data.targetId, TENANT)?.last_content?.includes('version two') === true);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const released = new Promise<void>((resolve) => held.push(resolve));
        if (held.length === 3) for (const release of held) release();
        await released;
        inFlight -= 1;
        return new Response('ok', { status: new URL(req.url).pathname === '/bad' ? 500 : 200 });
      },
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const a = await registerWatchTarget({ tenantId: TENANT, url: 'https://example.com/a', webhookUrl: `${base}/ok`, initialFetch: false });
      const b = await registerWatchTarget({ tenantId: TENANT, url: 'https://example.com/b', webhookUrl: `${base}/bad`, initialFetch: false });
      const c = await registerWatchTarget({ tenantId: TENANT, url: 'https://example.com/c', webhookUrl: `${base}/ok`, initialFetch: false });
      await checkAllWatchTargets(TENANT, matchScrape('version one text here') as never);
      const results = await checkAllWatchTargets(TENANT, matchScrape('version two text here') as never);
      expect(maxInFlight).toBe(3);
      // ログには、ホスト名とポートだけを出す（URL のパス・クエリに、通知先のトークンが入りやすいため）。どの対象が失敗したかは結果の webhookSent で分かる
      expect(warned()).toEqual([expect.stringContaining(`${new URL(base).host}: HTTP 500`)]);
      expect(warned().join('\n')).not.toContain('/bad');
      expect(storedBeforeSend).toEqual([true, true, true]);
      const sent = new Map(results.map((r) => [r.targetId, r.webhookSent]));
      expect(sent.get(a.target.id)).toBe(true);
      expect(sent.get(b.target.id)).toBe(false);
      expect(sent.get(c.target.id)).toBe(true);
      // 結果の並びは、一覧 (DB) の並びのまま
      expect(results.map((r) => r.targetId)).toEqual(dbListWatchTargets(TENANT).map((t) => t.id));
    } finally {
      server.stop(true);
    }
  });

  test('同時に送る Webhook は 5 件まで。残りは空きを待ち、保存・結果の並び・対象ごとの webhookSent は変わらない', async () => {
    for (let i = 0; i < 8; i += 1) {
      await registerWatchTarget({ tenantId: TENANT, url: `https://example.com/t${i}`, webhookUrl: `http://127.0.0.1:1/t${i}`, initialFetch: false });
    }
    await checkAllWatchTargets(TENANT, matchScrape('version one text here') as never);
    // 送信はすべて門で止める。8 件目の対象を確かめ始めたとき、前の 7 件の通知は、送っているか空きを待っているかが決まっているので、
    // 送っている数を数えてから門を開ける。時間に頼らない（1 件ずつ送る作りは門が開かずに止まり、テストの時間切れで落ちる）
    let open = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const state = { inFlight: 0, maxInFlight: 0, atLast: -1, storedBeforeSend: [] as boolean[] };
    const deliver = spyOn(enrichment, 'deliverWebhook').mockImplementation(async (_url?: string, payload?: { targetId: string }) => {
      state.storedBeforeSend.push(dbGetWatchTarget(payload?.targetId ?? '', TENANT)?.last_content?.includes('version two') === true);
      state.inFlight += 1;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      await gate;
      state.inFlight -= 1;
      return true;
    });
    let scrapes = 0;
    try {
      const second = matchScrape('version two text here');
      const results = await checkAllWatchTargets(TENANT, (async (opts?: unknown) => {
        scrapes += 1;
        if (scrapes === 8) {
          state.atLast = state.inFlight;
          open();
        }
        return second(opts);
      }) as never);
      expect(state.atLast).toBe(5);
      expect(state.maxInFlight).toBe(5);
      expect(state.storedBeforeSend).toEqual(Array(8).fill(true));
      expect(results.map((r) => r.webhookSent)).toEqual(Array(8).fill(true));
      expect(results.map((r) => r.targetId)).toEqual(dbListWatchTargets(TENANT).map((t) => t.id));
    } finally {
      deliver.mockRestore();
    }
  });

  test('送信が例外を投げても、全件の結果は返り、その対象だけ webhookSent が false', async () => {
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    const targets = [] as string[];
    for (const name of ['a', 'b', 'c']) {
      const { target } = await registerWatchTarget({ tenantId: TENANT, url: `https://example.com/${name}`, webhookUrl: `http://127.0.0.1:1/${name}`, initialFetch: false });
      targets.push(target.id);
    }
    await checkAllWatchTargets(TENANT, matchScrape('version one text here') as never);
    const deliver = spyOn(enrichment, 'deliverWebhook').mockImplementation(async (url?: string) => {
      // 例外の文は宛先の URL（秘密を含みうる）を含む。警告には code だけを出す
      if (url?.endsWith('/b')) throw Object.assign(new Error(`UnexpectedRedirect fetching "${url}?token=secret-token-w"`), { code: 'UnexpectedRedirect' });
      return true;
    });
    try {
      const results = await checkAllWatchTargets(TENANT, matchScrape('version two text here') as never);
      expect(results).toHaveLength(3);
      expect(new Map(results.map((r) => [r.url.slice(-1), r.webhookSent]))).toEqual(new Map([['a', true], ['b', false], ['c', true]]));
      expect(results.every((r) => r.changed)).toBe(true);
      expect(warned()).toEqual([`[Sora/Watch] Webhook delivery for watch target ${targets[1]} threw: UnexpectedRedirect`]);
    } finally {
      deliver.mockRestore();
    }
  });
});

describe('読めないページ（HTTP の誤り・中身の無いページ）は確認の失敗で、変化ではない', () => {
  // HTTP 503 などのとき、scrape は contentStatus: 'unavailable' と誤りの画面の文を返す
  const unavailableScrape = async (_opts?: unknown) => ({ content: 'HTTP 503 が返ったため、本文として扱いません。\n\n503 Service Unavailable', contentStatus: 'unavailable', extracted: { content: '503' } });
  let deliver: ReturnType<typeof spyOn<typeof enrichment, 'deliverWebhook'>>;
  let warn: ReturnType<typeof spyOn<Console, 'warn'>>;
  beforeEach(() => {
    deliver = spyOn(enrichment, 'deliverWebhook').mockImplementation(async () => true);
    warn = spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    deliver.mockRestore();
    warn.mockRestore();
  });

  test('1 件の確認は WATCH_PAGE_UNAVAILABLE で失敗し、基準を変えず、Webhook も送らない。戻ったあとも変化と言わない', async () => {
    const { target } = await registerWatchTarget({ tenantId: TENANT, url: 'https://example.com/status', webhookUrl: 'https://hooks.example.com/x', initialFetch: false });
    await checkWatchTarget(target.id, TENANT, matchScrape('Sales open soon') as never);
    const before = dbGetWatchTarget(target.id, TENANT);
    let error: unknown;
    try {
      await checkWatchTarget(target.id, TENANT, unavailableScrape as never);
    } catch (e) { error = e; }
    expect((error as { code?: string }).code).toBe('WATCH_PAGE_UNAVAILABLE');
    expect(String((error as Error).message)).toContain('HTTP 503');
    const after = dbGetWatchTarget(target.id, TENANT);
    expect(after?.last_hash).toBe(before?.last_hash);
    expect(after?.last_content).toBe(before?.last_content);
    const recovered = await checkWatchTarget(target.id, TENANT, matchScrape('Sales open soon') as never);
    expect(recovered.changed).toBe(false);
    expect(deliver).not.toHaveBeenCalled();
  });

  test('一括の確認は、その対象に errorCode を付けて続ける', async () => {
    const { target } = await registerWatchTarget({ tenantId: TENANT, url: 'https://example.com/status', webhookUrl: 'https://hooks.example.com/x', initialFetch: false });
    await checkWatchTarget(target.id, TENANT, matchScrape('Sales open soon') as never);
    const [result] = await checkAllWatchTargets(TENANT, unavailableScrape as never);
    expect(result.changed).toBe(false);
    expect(result.errorCode).toBe('WATCH_PAGE_UNAVAILABLE');
    expect(deliver).not.toHaveBeenCalled();
  });

  test('画像などのファイル（種類と大きさを本文にする）は、これまでどおり大きさの変化を変化と言う。HTTP の誤りのときだけ失敗', async () => {
    // 本物の scrape で、手元の 127.0.0.1 のファイルを読む（scrape が付ける印と、ウォッチの見方がずれないように）
    const previousLocal = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    let size = 1000;
    let status = 200;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response(new Uint8Array(size), { status, headers: { 'content-type': 'image/png', 'content-length': String(size) } }),
    });
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    try {
      const { target, initialResult } = await registerWatchTarget({ tenantId: TENANT, url: `http://127.0.0.1:${server.port}/flyer.png`, webhookUrl: 'https://hooks.example.com/x' });
      expect(initialResult?.diffSummary).toContain('Initial baseline');
      size = 2000;
      const changed = await checkWatchTarget(target.id, TENANT);
      expect([changed.changed, changed.webhookSent, changed.snapshotSnippet]).toEqual([true, true, expect.stringContaining('2,000 バイト')]);
      const before = dbGetWatchTarget(target.id, TENANT);
      status = 404;
      let error: unknown;
      try {
        await checkWatchTarget(target.id, TENANT);
      } catch (e) { error = e; }
      expect((error as { code?: string }).code).toBe('WATCH_PAGE_UNAVAILABLE');
      expect(dbGetWatchTarget(target.id, TENANT)?.last_hash).toBe(before?.last_hash);
      expect(deliver).toHaveBeenCalledTimes(1);
    } finally {
      server.stop(true);
      if (previousLocal === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
      else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = previousLocal;
    }
  });

  test('登録の最初の取得が読めないページなら、誤りの文を基準にせず（空の基準）、initialError で返す', async () => {
    const { target, initialError } = await registerWatchTarget({ tenantId: TENANT, url: 'https://example.com/down' }, unavailableScrape as never);
    expect(initialError?.code).toBe('WATCH_PAGE_UNAVAILABLE');
    const saved = dbGetWatchTarget(target.id, TENANT);
    expect(saved?.last_hash).toBe(computeContentHash(''));
    expect(saved?.last_content ?? undefined).toBeUndefined();
  });

  test('登録のときに読めなかったページ（公開前）が読めるようになったら、変化として Webhook を送る。誤りが続く間は送らない（再監査 N3）', async () => {
    // 本物の scrape で、手元の 127.0.0.1 のページを読む（404 の画面 → 公開）
    const previousLocal = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    let status = 404;
    // 本文が短いとブラウザで描き直すので、静的な取得で読める長さにする
    const page = (title: string, text: string) => `<html><head><title>${title}</title></head><body><main><h1>${title}</h1>${`<p>${text}</p>`.repeat(6)}</main></body></html>`;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => status === 404
        ? new Response(page('Not Found', 'The page you are looking for does not exist yet. Please check the address and try again later.'), { status, headers: { 'content-type': 'text/html' } })
        : new Response(page('Tickets', 'Tickets for the winter live are on sale now. Apply by December 20 from the official ticket page.'), { headers: { 'content-type': 'text/html' } }),
    });
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    try {
      const url = `http://127.0.0.1:${server.port}/tickets`;
      const { target, initialError } = await registerWatchTarget({ tenantId: TENANT, url, webhookUrl: 'https://hooks.example.com/x' });
      expect(initialError?.code).toBe('WATCH_PAGE_UNAVAILABLE');
      let error: unknown;
      try {
        await checkWatchTarget(target.id, TENANT);
      } catch (e) { error = e; }
      expect((error as { code?: string }).code).toBe('WATCH_PAGE_UNAVAILABLE');
      expect(deliver).not.toHaveBeenCalled();
      status = 200;
      const appeared = await checkWatchTarget(target.id, TENANT);
      expect([appeared.changed, appeared.webhookSent]).toEqual([true, true]);
      expect(appeared.snapshotSnippet).toContain('on sale now');
      expect(deliver).toHaveBeenCalledTimes(1);
      const again = await checkWatchTarget(target.id, TENANT);
      expect(again.changed).toBe(false);
      expect(deliver).toHaveBeenCalledTimes(1);
    } finally {
      server.stop(true);
      if (previousLocal === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
      else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = previousLocal;
    }
  });

  test('読めない確認の取得中に、別の確認が本物の基準を置いたら、空の基準で上書きしない（次の同じ内容は変化にしない）', async () => {
    const { target } = await registerWatchTarget({ tenantId: TENANT, url: 'https://example.com/p', webhookUrl: 'https://hooks.example.com/x', initialFetch: false });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slowUnavailable = async () => { await gate; return unavailableScrape(); };
    const pending = checkWatchTarget(target.id, TENANT, slowUnavailable as never).catch((e: unknown) => e);
    const first = await checkWatchTarget(target.id, TENANT, matchScrape('Tickets on sale now.') as never);
    release();
    expect((await pending as { code?: string }).code).toBe('WATCH_PAGE_UNAVAILABLE');
    expect(dbGetWatchTarget(target.id, TENANT)?.last_hash).toBe(first.currentHash);
    const next = await checkWatchTarget(target.id, TENANT, matchScrape('Tickets on sale now.') as never);
    expect(next.changed).toBe(false);
    expect(deliver).not.toHaveBeenCalled();
  });
});

describe('docs/reference.md のとおりの誤りの形', () => {
  test('重いセレクタの登録は ScrapeInputError で断り、保存しない', async () => {
    let error: unknown;
    try {
      await registerWatchTarget({ tenantId: TENANT, url: 'https://example.com/p', selector: 'div:has(p:has(a))' }, matchScrape('x') as never);
    } catch (e) { error = e; }
    expect(error).toBeInstanceOf(ScrapeInputError);
    expect(dbListWatchTargets(TENANT)).toHaveLength(0);
  });

  test('知らない id の確認は WATCH_NOT_FOUND', async () => {
    let error: unknown;
    try {
      await checkWatchTarget('wt_nothing', TENANT, matchScrape('x') as never);
    } catch (e) { error = e; }
    expect((error as { code?: string }).code).toBe('WATCH_NOT_FOUND');
    expect(String((error as Error).message)).toBe('Watch target not found: wt_nothing');
  });
});

describe('同時の確認: 確認を始めたあとに、ほかの確認が結果を保存していたら、上書きしない（再監査 4 回目 N3）', () => {
  const OLD = 'Old page text. '.repeat(5);
  const NEW = 'New page text, tickets on sale. '.repeat(5);
  const page = (text: string) => async () => ({ url: 'https://example.com/p', content: text, contentStatus: 'ok' });
  let deliver: ReturnType<typeof spyOn<typeof enrichment, 'deliverWebhook'>>;
  beforeEach(() => {
    deliver = spyOn(enrichment, 'deliverWebhook').mockImplementation(async () => true);
  });
  afterEach(() => {
    deliver.mockRestore();
  });

  /** 基準が OLD のウォッチで、遅い確認（取得は確認の始めに、返るのは release のあと）と、その間の確認 B（NEW）を走らせる */
  const race = async (slowText: string) => {
    const { target } = await registerWatchTarget({ tenantId: TENANT, url: 'https://example.com/p', webhookUrl: 'https://hooks.example.com/x', initialFetch: false });
    await checkWatchTarget(target.id, TENANT, page(OLD) as never);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow = async () => { const r = await page(slowText)(); await gate; return r; };
    const pending = checkWatchTarget(target.id, TENANT, slow as never);
    const b = await checkWatchTarget(target.id, TENANT, page(NEW) as never);
    release();
    return { target, b, a: await pending };
  };

  test('古いページを読んだ遅い「変化なし」の確認は、新しい基準を古いページで上書きしない（次の確認が偽の 2 回目の変化にならない）', async () => {
    const { target, b, a } = await race(OLD);
    expect(b.changed).toBe(true);
    expect(a.changed).toBe(false);
    expect(a.diffSummary).toContain('Not saved');
    expect(dbGetWatchTarget(target.id, TENANT)?.last_hash).toBe(b.currentHash);
    const c = await checkWatchTarget(target.id, TENANT, page(NEW) as never);
    expect(c.changed).toBe(false);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  test('同じ変化を見た遅い「変化あり」の確認は、保存も Webhook もしない（Webhook は 1 回だけ）', async () => {
    const { target, b, a } = await race(NEW);
    expect(b.webhookSent).toBe(true);
    expect(a.changed).toBe(true);
    expect(a.webhookSent).toBeUndefined();
    expect(a.diffSummary).toContain('Not saved');
    expect(dbGetWatchTarget(target.id, TENANT)?.last_hash).toBe(b.currentHash);
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});
