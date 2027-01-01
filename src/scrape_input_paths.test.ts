import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as browserEngine from './browser_engine.js';
import { resolveChromiumPath } from './browser_engine.js';
import { ResourceBusyError } from './errors.js';
import { pdfSlots } from './pdf.js';
import * as browserStealth from './browser_stealth.js';
import * as cache from './cache.js';
import * as htmlConvert from './html_convert.js';
import * as scraper from './scraper.js';
import { scrapeBatchUrls, scrapeUrl } from './scraper.js';
import { cookieAppliesTo } from './http_fetcher.js';
import { scrapeRoutes } from './routes/scrape.js';
import { formatCompactScrapeResult } from './response_cleaner.js';
import { installFakePdfLauncher } from './test_fixtures/pdf_launcher.js';
import { waitFor } from './test_fixtures/wait.js';

// 手元のサーバーで、scrape（url・urls）の入力が取得の経路ごとにどう効くかを確かめる（外へは出ない）
const filler = '静的に取れる、十分に長い本文の文です。'.repeat(20);
const mail = 'contact@example.com';
const phone = '03-1234-5678';
const pdfText = 'Sora PDF body text for screenshot test';

/** 1 ページに英字を 1 行書いただけの、最小の PDF。pad は、頭の行のあとに足す注（% で始まる行。大きさを変える） */
function minimalPdf(text: string, pad = ''): string {
  const stream = `BT /F1 18 Tf 20 80 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = `%PDF-1.4\n${pad}`;
  const offsets = objects.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

describe('scrape（url・urls）の入力の経路（手元のサーバー）', () => {
  let server: ReturnType<typeof Bun.serve>;
  let other: ReturnType<typeof Bun.serve>;
  const seen: Array<{ path: string; headers: Headers }> = [];
  /** /held.pdf・/held-html.pdf の本体の残りを送るのを、これが終わるまで止める */
  let heldGate: Promise<void> = Promise.resolve();
  const otherSeen: Array<{ path: string; headers: Headers }> = [];
  const prevAllow = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  const html = (body: string) => new Response(`<!doctype html><html><head><title>${mail} の案内</title></head><body><main><h1>案内</h1><p>${body}</p></main></body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });

  beforeAll(() => {
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    other = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) => {
        const path = new URL(req.url).pathname;
        otherSeen.push({ path, headers: req.headers });
        if (path === '/landing') return html(`${filler} 転送先のページです。`);
        if (path === '/other.pdf') return new Response(minimalPdf(pdfText), { headers: { 'content-type': 'application/pdf' } });
        return new Response('window.__other = 1;', { headers: { 'content-type': 'text/javascript' } });
      },
    });
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) => {
        const path = new URL(req.url).pathname;
        seen.push({ path, headers: req.headers });
        if (path === '/redirect') return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${other.port}/landing` } });
        if (path === '/og') {
          return new Response(`<!doctype html><html><head><title>案内</title><meta property="og:image" content="https://example.com/og.png"></head><body><main><h1>案内</h1><p>${filler}</p></main></body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
        }
        if (path === '/pii') {
          return new Response(
            `<!doctype html><html><head><title>店の案内</title><meta name="author" content="${mail}">
<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'Organization', name: '店', url: 'https://example.com/', email: mail, telephone: phone })}</script></head>
<body><main><h1>案内</h1><p>${filler}</p>
<p><a href="mailto:${mail}">メールで問い合わせ</a> <a href="tel:${phone}">電話で問い合わせ</a> <a href="https://example.com/items/42">商品</a></p>
<p><img src="https://example.com/map.png" alt="連絡先 ${mail} ${phone}"></p></main></body></html>`,
            { headers: { 'content-type': 'text/html; charset=utf-8' } },
          );
        }
        // .pdf の URL の HTML（404 の画面・閲覧用のページ）と、型が PDF でない PDF
        if (path === '/missing.pdf') return new Response(`<!doctype html><html><head><title>見つかりません</title></head><body><main><h1>見つかりません</h1><p>${filler}</p></main></body></html>`, { status: 404, headers: { 'content-type': 'text/html; charset=utf-8' } });
        if (path === '/viewer.pdf') return html(`${filler} 閲覧用のページです。`);
        if (path === '/octet.pdf') return new Response(minimalPdf(pdfText), { headers: { 'content-type': 'application/octet-stream' } });
        // 型が PDF でない .pdf の URL の本体を、先頭（1.5KB）だけ送り、残りは heldGate が終わってから送る
        if (path === '/held.pdf' || path === '/held-html.pdf') {
          const body = new TextEncoder().encode(path === '/held.pdf' ? minimalPdf(pdfText, `%${'x'.repeat(2048)}\n`) : `<!doctype html><html><head><title>閲覧</title></head><body><main><h1>閲覧</h1><!--${'x'.repeat(2048)}--><p>${filler} 末尾の文です。</p></main></body></html>`);
          const gate = heldGate;
          return new Response(
            new ReadableStream({
              start: (controller) => controller.enqueue(body.slice(0, 1500)),
              pull: async (controller) => {
                await gate;
                controller.enqueue(body.slice(1500));
                controller.close();
              },
            }),
            { headers: { 'content-type': path === '/held.pdf' ? 'application/octet-stream' : 'text/html; charset=utf-8' } },
          );
        }
        // パスが .pdf でない PDF と、.pdf へ転送する URL
        if (path === '/pdf-doc') return new Response(minimalPdf(pdfText), { headers: { 'content-type': 'application/pdf' } });
        if (path === '/to-pdf') return new Response(null, { status: 302, headers: { location: '/moved.pdf' } });
        // 本文が無く、JavaScript で .pdf へ移すページ
        if (path === '/js-to-pdf') return new Response(`<!doctype html><html><body><script>location.replace('/moved.pdf')</script></body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
        if (path === '/js-to-other-pdf') return new Response(`<!doctype html><html><body><script>location.replace('http://127.0.0.1:${other.port}/other.pdf')</script></body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
        if (path.endsWith('.pdf')) return new Response(minimalPdf(pdfText), { headers: { 'content-type': 'application/pdf' } });
        if (path.endsWith('.png')) return new Response(PNG_1X1, { headers: { 'content-type': 'image/png' } });
        if (path === '/clip') {
          return new Response(`<!doctype html><html><body><p>${filler}</p><div id="box" style="width:200px;height:100px;background:#c00"></div></body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
        }
        // 静的な取得では本文が取れ、ブラウザでは JavaScript で 403 の画面に飛ばされる（ボット対策のページの形）
        if (path === '/bounce') {
          return new Response(`<!doctype html><html><head><title>案内</title><script>location.replace('/blocked')</script></head><body><main><h1>案内</h1><p>${filler}</p></main></body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
        }
        if (path === '/blocked') {
          return new Response('<!doctype html><html><head><title>Access Denied</title></head><body><h1>Access Denied</h1><p>You do not have permission to access this page.</p></body></html>', { status: 403, headers: { 'content-type': 'text/html; charset=utf-8' } });
        }
        // 本文が 50 字未満の SPA の殻（静的な取得では本文が取れず、ブラウザで描画する形）
        if (path === '/spa-shell') {
          return new Response('<!doctype html><html><head><title>アプリ</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
        }
        if (path === '/with-script') {
          return new Response(`<!doctype html><html><head><title>t</title></head><body><main><p>${filler}</p><script src="http://127.0.0.1:${other.port}/other.js"></script></main></body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
        }
        return html(`${filler} 連絡先: ${mail}`);
      },
    });
  });
  afterAll(() => {
    server.stop(true);
    other.stop(true);
    if (prevAllow === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prevAllow;
  });

  const base = () => `http://127.0.0.1:${server.port}`;

  describe('PDF の解析の順番（scrape が、呼んだ利用者の分で数える）', () => {
    const SAVED = process.env.SORA_ISOLATION;
    /** strict の PDF の解析は、別の uid に落とせないと失敗する。本番（root のイメージ）と同じ経路を、偽の起動用バイナリで通す */
    let fakeLauncher: ReturnType<typeof installFakePdfLauncher>;
    beforeEach(() => {
      fakeLauncher = installFakePdfLauncher();
    });
    afterEach(() => {
      fakeLauncher.restore();
      if (SAVED === undefined) delete process.env.SORA_ISOLATION;
      else process.env.SORA_ISOLATION = SAVED;
    });
    /** 同時 2 件を握り、tenant の待ちを、strict の上限（20 件）まで埋める。返す関数で、全部を放す */
    async function fill(tenantId: string): Promise<() => Promise<void>> {
      process.env.SORA_ISOLATION = 'strict';
      // strict では 1 人が持てる枠は 1 つなので、別々の利用者で埋める
      const leases = [await pdfSlots.acquire('name:S1'), await pdfSlots.acquire('name:S2')];
      const waiting = Array.from({ length: 20 }, () => pdfSlots.acquire(tenantId).then((release) => release(), () => undefined));
      return async () => {
        for (const release of leases) release();
        await Promise.all(waiting);
      };
    }

    test('混み合っていたら、scrapeUrl は、呼んだ利用者の分の上限で、ResourceBusyError（PDF の資源）で断る。ほかの利用者は待てる', async () => {
      const drain = await fill('name:A');
      try {
        const error = await scrapeUrl({ tenantId: 'name:A', url: `${base()}/doc.pdf`, formats: ['markdown'], noCache: true }).then(() => undefined, (e: unknown) => e);
        expect(error).toBeInstanceOf(ResourceBusyError);
        expect(error).toMatchObject({ resource: 'pdf', reason: 'tenant_queue_full' });
        const other = scrapeUrl({ tenantId: 'name:B', url: `${base()}/doc.pdf`, formats: ['markdown'], noCache: true });
        await drain();
        expect((await other).content).toContain(pdfText);
      } finally {
        await drain();
      }
    }, 60_000);

    test('REST の /scrape は、429 と Retry-After（RESOURCE_BUSY）', async () => {
      const drain = await fill('legacy');
      try {
        const res = await scrapeRoutes.request('/scrape', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: `${base()}/doc.pdf`, noCache: true }) });
        expect(res.status).toBe(429);
        expect(res.headers.get('retry-after')).toBe('5');
        expect(await res.json()).toMatchObject({ code: 'RESOURCE_BUSY', retryable: true });
      } finally {
        await drain();
      }
    }, 60_000);
  });

  describe('.pdf の URL', () => {
    test('HTML の応答（404 の画面・閲覧用のページ）は PDF として読まない（404 は unavailable）。型が PDF でない PDF は、中身（%PDF-）で PDF と分かる', async () => {
      const missing = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/missing.pdf`, mode: 'fast', noCache: true });
      expect([missing.contentType, missing.contentStatus]).toEqual(['text/html', 'unavailable']);
      const viewer = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/viewer.pdf`, mode: 'fast', noCache: true });
      expect(viewer.contentType).toBe('text/html');
      expect(viewer.content).toContain('閲覧用のページです。');
      const octet = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/octet.pdf`, mode: 'fast', noCache: true });
      expect(octet.contentType).toBe('application/pdf');
      expect(octet.content).toContain(pdfText);
    });

    test('型が PDF でない .pdf の URL は、先頭だけを読んで決める。PDF なら、本体の残りは解析の順番が来てから読む（待っている間に、本体を読み切って持たない）', async () => {
      const leases = [await pdfSlots.acquire('name:hold1'), await pdfSlots.acquire('name:hold2')];
      let open!: () => void;
      heldGate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const run = scrapeUrl({ tenantId: 'legacy', url: `${base()}/held.pdf`, mode: 'fast', noCache: true });
      try {
        // 本体の残りが届く前に、PDF の解析の順番を待ち始める
        await waitFor(() => pdfSlots.pendingCount === 1, 3000);
      } finally {
        open();
        for (const release of leases) release();
      }
      const pdf = await run;
      expect(pdf.contentType).toBe('application/pdf');
      expect(pdf.content).toContain(pdfText);
    });

    test('先頭を読んだ .pdf の URL が HTML なら、先頭と残りをつないで、ふつうのページとして読む', async () => {
      heldGate = Promise.resolve();
      const page = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/held-html.pdf`, mode: 'fast', noCache: true });
      expect(page.contentType).toBe('text/html');
      expect(page.title).toBe('閲覧');
      expect(page.content).toContain('末尾の文です。');
    });

    test('mode: "browser"・renderJs でも、PDF は PDF として読み、ブラウザを使わなかったことを warnings に書く（ブラウザでは本文が空になる）', async () => {
      const render = spyOn(browserStealth, 'fetchWithStealthBrowser');
      try {
        for (const options of [{ mode: 'browser' as const }, { renderJs: true }]) {
          const result = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/browser-doc.pdf`, noCache: true, ...options });
          expect(result.contentType).toBe('application/pdf');
          expect(result.content).toContain(pdfText);
          expect(result.warnings?.join('\n')).toContain('PDF はブラウザで描画できない');
        }
        expect(render).not.toHaveBeenCalled();
      } finally {
        render.mockRestore();
      }
    });

    const browserTest = resolveChromiumPath() ? test : test.skip;
    browserTest('ブラウザが PDF に着いたら（パスが .pdf でない URL・.pdf へ移す URL）、ブラウザを使わずに、PDF として読み直す', async () => {
      for (const [path, options] of [['/pdf-doc', { mode: 'browser' }], ['/to-pdf', { mode: 'browser' }], ['/js-to-pdf', { renderJs: true }], ['/js-to-pdf', {}]] as const) {
        const result = await scrapeUrl({ tenantId: 'legacy', url: `${base()}${path}`, noCache: true, ...options });
        expect(result.contentType, path).toBe('application/pdf');
        expect(result.content, path).toContain(pdfText);
        // ブラウザを頼まれたときだけ、使わなかったことを知らせる
        expect(result.warnings?.join('\n'), path).toEqual('mode' in options || 'renderJs' in options ? expect.stringContaining('PDF はブラウザで描画できない') : undefined);
      }
      // 別の origin へ移ったら、呼び出し側のヘッダーと Cookie は送らない
      otherSeen.length = 0;
      const moved = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/js-to-other-pdf`, noCache: true, headers: { Authorization: 'Bearer secret' }, cookies: [{ name: 'sid', value: 'secret' }] });
      expect(moved.content).toContain(pdfText);
      expect(otherSeen.filter((r) => r.path === '/other.pdf').map((r) => [r.headers.get('authorization'), r.headers.get('cookie')]).at(-1)).toEqual([null, null]);
      // HTML のページには付けない
      const page = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/plain-page`, mode: 'browser', noCache: true });
      expect(page.warnings).toBeUndefined();
    }, 60_000);

    test('ブラウザが PDF に着いたあとの読み直しが PDF でなければ、途中の結果を完了として知らせない（done は 1 回、最後の結果だけ）', async () => {
      const url = `${base()}/plain-page`;
      const render = spyOn(browserStealth, 'fetchWithStealthBrowser').mockResolvedValue({ html: '<html><head><title>閲覧の画面</title></head><body><main><p>ブラウザで開いた画面の文です。</p></main></body></html>', title: '閲覧の画面', finalUrl: url, status: 200, contentType: 'application/pdf' } as never);
      try {
        const done: unknown[] = [];
        const result = await scrapeUrl({ tenantId: 'legacy', url, mode: 'browser', noCache: true, onProgress: (event) => { if (event.stage === 'done') done.push(event.data); } });
        expect(result.title).toBe('閲覧の画面');
        expect(done).toEqual([result]);
      } finally {
        render.mockRestore();
      }
    });

    browserTest('mode: "browser" で、.pdf の URL が HTML を返したら、ブラウザで描画する', async () => {
      const result = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/viewer.pdf`, mode: 'browser', noCache: true });
      expect(result.renderedWithBrowser).toBe(true);
      expect(result.content).toContain('閲覧用のページです。');
      expect(result.warnings).toBeUndefined();
    }, 60_000);
  });

  describe('cookies', () => {
    const browserTest = resolveChromiumPath() ? test : test.skip;

    test('静的な取得も、Cookie の属性に従って送る（secure は https だけ、domain が覆わないホストと path の外には送らない）', async () => {
      const path = '/cookie-attrs/page';
      await scrapeUrl({ tenantId: 'legacy', url: `${base()}${path}`, mode: 'fast', noCache: true, cookies: [
        { name: 'plain', value: '1' },
        { name: 'sec', value: '2', secure: true },
        { name: '__Secure-p', value: '3' },
        { name: '__Host-p', value: '4' },
        { name: 'other', value: '5', domain: 'other.example' },
        { name: 'ip-suffix', value: '6', domain: '0.0.1' },
        { name: 'mine', value: '7', domain: '.127.0.0.1' },
        { name: 'in-path', value: '8', path: '/cookie-attrs' },
        { name: 'out-path', value: '9', path: '/cookie-at' },
      ] });
      const header = seen.findLast((s) => s.path === path)?.headers.get('cookie') ?? '';
      expect(header.split('; ').sort()).toEqual(['in-path=8', 'mine=7', 'plain=1']);
    });

    test('https なら secure の Cookie も送る。__Host- は domain のホストと path / だけ', () => {
      const at = (url: string) => new URL(url);
      expect(cookieAppliesTo({ name: 'sec', secure: true }, at('https://example.com/a'))).toBe(true);
      expect(cookieAppliesTo({ name: '__Secure-p', domain: 'example.com' }, at('https://www.example.com/'))).toBe(true);
      expect(cookieAppliesTo({ name: '__Host-p', path: '/x' }, at('https://example.com/'))).toBe(true);
      expect(cookieAppliesTo({ name: '__Host-p', domain: 'example.com' }, at('https://www.example.com/'))).toBe(false);
      expect(cookieAppliesTo({ name: 'sec', secure: true }, at('http://example.com/a'))).toBe(false);
    });

    browserTest('domain を省いた cookies は、取得先のホストに送る（ブラウザでも。静的な取得と同じ）', async () => {
      for (const mode of ['fast', 'browser'] as const) {
        const path = `/cookie-${mode}`;
        const result = await scrapeUrl({ tenantId: 'legacy', url: `${base()}${path}`, mode, cookies: [{ name: 'sid', value: 'abc' }], noCache: true });
        expect(result.content, mode).toContain('静的に取れる');
        expect(seen.findLast((s) => s.path === path)?.headers.get('cookie'), mode).toContain('sid=abc');
      }
    }, 60_000);

    browserTest('__Secure-・__Host- で始まる Cookie は、secure を省いても、ブラウザで送る（ブラウザは secure なしの名前を受け付けない）', async () => {
      for (const name of ['__Secure-sid', '__Host-sid']) {
        const path = `/cookie-prefixed-${name}`;
        const result = await scrapeUrl({ tenantId: 'legacy', url: `${base()}${path}`, mode: 'browser', cookies: [{ name, value: 'abc' }], noCache: true });
        expect(result.content, name).toContain('静的に取れる');
        expect(seen.findLast((s) => s.path === path)?.headers.get('cookie'), name).toContain(`${name}=abc`);
      }
    }, 60_000);
  });

  describe('結果が欠けていないことを知らせる警告は、キャッシュを短くしない', () => {
    let setSpy: ReturnType<typeof spyOn<typeof cache, 'setToCache'>>;
    let convertSpy: ReturnType<typeof spyOn<typeof htmlConvert, 'convertPage'>>;
    beforeEach(() => {
      setSpy = spyOn(cache, 'setToCache');
      // 変換の子がメモリの上限で止められ、本体で変換し直したときの警告を足す（子の上限を本当に超えさせるのは重いので、変換は本物のまま、警告だけ足す）
      const realConvert = htmlConvert.convertPage;
      convertSpy = spyOn(htmlConvert, 'convertPage').mockImplementation(async (input, options) => {
        const converted = await realConvert(input, options);
        return { ...converted, warnings: [...converted.warnings, htmlConvert.CONVERTED_IN_PROCESS_WARNING] };
      });
    });
    afterEach(() => {
      setSpy.mockRestore();
      convertSpy.mockRestore();
    });
    const ttlsFor = (url: string) => setSpy.mock.calls.filter(([key]) => String(key).startsWith(`scrape:v12:${url}:`)).map(([, , ttl]) => ttl);

    test('本体で変換し直した結果（結果は変わらない）と、PDF をブラウザを使わずに読んだ結果は、ふつうの時間（30 分）置く', async () => {
      const pageUrl = `${base()}/ttl-converted-${Date.now()}`;
      const page = await scrapeUrl({ tenantId: 'legacy', url: pageUrl, mode: 'fast' });
      expect(page.warnings).toEqual([htmlConvert.CONVERTED_IN_PROCESS_WARNING]);
      const pdfUrl = `${base()}/ttl-doc-${Date.now()}.pdf`;
      const pdf = await scrapeUrl({ tenantId: 'legacy', url: pdfUrl, mode: 'browser' });
      expect(pdf.warnings?.join('\n')).toContain('PDF はブラウザで描画できない');
      expect([...ttlsFor(pageUrl), ...ttlsFor(pdfUrl)]).toEqual([cache.CACHE_TTL_DEFAULT, cache.CACHE_TTL_DEFAULT]);
    });

    test('ほかの警告も付いた結果は、これまでどおり短く（1 分）置く', async () => {
      // fast では画像を撮れない（警告が付く）
      const url = `${base()}/ttl-shot-${Date.now()}`;
      const shot = await scrapeUrl({ tenantId: 'legacy', url, mode: 'fast', formats: ['markdown', 'screenshot'] });
      expect(shot.contentStatus).not.toBe('unavailable');
      expect(shot.warnings?.length).toBe(2);
      expect(ttlsFor(url)).toEqual([cache.CACHE_TTL_EMPTY]);
    });
  });

  describe('maskPii', () => {
    test('html・rawHtml・title・description にもかかる（静的な取得）', async () => {
      const result = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/mask`, mode: 'fast', formats: ['markdown', 'html', 'rawHtml'], maskPii: true, noCache: true });
      expect(result.content).not.toContain(mail);
      expect(result.title).toBe('[EMAIL] の案内');
      expect(result.html).toContain('[EMAIL]');
      expect(result.rawHtml).toContain('[EMAIL]');
      expect(JSON.stringify(formatCompactScrapeResult(result))).not.toContain(mail);
    });

    test('jsonLd・images の alt・author・evidence・mailto:/tel: のリンクにもかかる', async () => {
      const options = { tenantId: 'legacy', url: `${base()}/pii`, mode: 'fast' as const, formats: ['markdown', 'html', 'rawHtml', 'jsonLd', 'links', 'images'] as Array<'markdown' | 'html' | 'rawHtml' | 'jsonLd' | 'links' | 'images'>, verbose: true, noCache: true };
      const plain = await scrapeUrl(options);
      // 元のページには、どの項目にもメールと電話番号がある（マスクで消えたと言えるように）
      expect(JSON.stringify(plain.jsonLd)).toContain(mail);
      expect(plain.rawHtml).toContain(`mailto:${mail}`);
      expect(plain.rawHtml).toContain(`tel:${phone}`);
      expect(plain.images?.[0]?.alt).toContain(mail);
      expect(plain.author).toContain(mail);

      const masked = await scrapeUrl({ ...options, maskPii: true });
      const json = JSON.stringify(masked);
      expect(json).not.toContain(mail);
      expect(json).not.toContain(phone);
      expect(json).not.toContain('0312345678');
      expect(JSON.stringify(masked.jsonLd)).toContain('[EMAIL]');
      expect(JSON.stringify(masked.jsonLd)).toContain('[PHONE]');
      expect(masked.rawHtml).toContain('mailto:[EMAIL]');
      expect(masked.links).toContain('https://example.com/items/42');
      expect(masked.images?.[0]?.alt).toBe('連絡先 [EMAIL] [PHONE]');
      expect(masked.images?.[0]?.url).toBe('https://example.com/map.png');
    });

    test('maskPii を付けなければ、そのまま返す', async () => {
      const result = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/mask`, mode: 'fast', formats: ['rawHtml'], noCache: true });
      expect(result.rawHtml).toContain(mail);
    });
  });

  describe('formats の screenshot', () => {
    const chromium = resolveChromiumPath();
    const browserTest = chromium ? test : test.skip;

    browserTest('既定の auto で静的に取れるページでも、ブラウザで画像を取る（本文は静的な取得のまま）', async () => {
      const result = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/shot`, formats: ['markdown', 'screenshot'], noCache: true });
      expect(result.renderedWithBrowser).toBe(false);
      expect(result.content).toContain('静的に取れる、十分に長い本文の文です。');
      expect(result.screenshot?.length).toBeGreaterThan(100);
      expect(result.warnings).toBeUndefined();
    }, 60_000);

    browserTest('urls（scrapeBatchUrls）も同じ', async () => {
      const batch = await scrapeBatchUrls({ tenantId: 'legacy', urls: [`${base()}/shot-batch`], formats: ['screenshot'], noCache: true });
      expect(batch.results[0].screenshot?.length).toBeGreaterThan(100);
    }, 60_000);

    browserTest('ブラウザだけが 403 の画面に飛ばされても、本文と HTTP の状態は静的な取得のまま（ブラウザからは画像だけ）', async () => {
      const plain = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/bounce`, formats: ['markdown'], noCache: true });
      expect(plain.content).toContain('静的に取れる、十分に長い本文の文です。');
      const shot = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/bounce`, formats: ['markdown', 'screenshot'], noCache: true });
      expect(shot.content).toBe(plain.content);
      expect(shot.title).toBe(plain.title);
      expect(shot.contentStatus).toBe(plain.contentStatus);
      expect(shot.contentStatus).not.toBe('unavailable');
      expect(shot.renderedWithBrowser).toBe(false);
      expect(shot.screenshot?.length).toBeGreaterThan(100);
      expect(shot.warnings).toBeUndefined();
    }, 60_000);

    browserTest('画像を撮れず警告が付いた結果は、短い時間だけキャッシュする（一時的な失敗を 30 分残さない）', async () => {
      const spy = spyOn(browserStealth, 'fetchWithStealthBrowser').mockRejectedValue(new Error('browser down'));
      const setSpy = spyOn(cache, 'setToCache');
      try {
        const url = `${base()}/shot-ttl-${Date.now()}`;
        const result = await scrapeUrl({ tenantId: 'legacy', url, formats: ['markdown', 'screenshot'] });
        expect(result.warnings?.join('\n')).toContain('screenshot');
        expect(setSpy.mock.calls.filter(([key]) => String(key).startsWith(`scrape:v12:${url}:`)).map(([, , ttl]) => ttl)).toEqual([cache.CACHE_TTL_EMPTY]);
      } finally {
        spy.mockRestore();
        setSpy.mockRestore();
      }
    }, 60_000);

    browserTest('clipSelector は、screenshot があるとき要素だけの画像を返す（auto でもブラウザで撮る）', async () => {
      const result = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/clip`, formats: ['screenshot'], clipSelector: '#box', noCache: true });
      const png = Buffer.from(result.screenshot ?? '', 'base64');
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([200, 100]);
    }, 60_000);

    test('PDF は、screenshot を求めても本文のまま（画像は付けず、警告を付ける）', async () => {
      const plain = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/doc.pdf`, formats: ['markdown'], noCache: true });
      expect(plain.content).toContain(pdfText);
      const result = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/doc.pdf`, formats: ['markdown', 'screenshot'], noCache: true });
      expect(result.content).toBe(plain.content);
      expect(result.contentType).toBe('application/pdf');
      expect(result.screenshot).toBeUndefined();
      expect(result.warnings?.join('\n')).toContain('screenshot');
    }, 60_000);

    test('画像のファイルも、種類と大きさの本文のまま（画像は付けず、警告を付ける）', async () => {
      const result = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/pic.png`, formats: ['markdown', 'screenshot'], noCache: true });
      expect(result.contentType).toBe('image/png');
      expect(result.content).toContain('種類: image/png');
      expect(result.content).toContain('大きさ: 70 バイト');
      expect(result.screenshot).toBeUndefined();
      expect(result.warnings?.join('\n')).toContain('screenshot');
    }, 60_000);

    browserTest('ブラウザが失敗したときは、静的に取れた本文を警告つきで返す', async () => {
      const spy = spyOn(browserStealth, 'fetchWithStealthBrowser').mockRejectedValue(new Error('browser down'));
      try {
        const result = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/shot-fallback`, formats: ['markdown', 'screenshot'], noCache: true });
        expect(spy).toHaveBeenCalledTimes(1);
        expect(result.renderedWithBrowser).toBe(false);
        expect(result.content).toContain('静的に取れる、十分に長い本文の文です。');
        expect(result.screenshot).toBeUndefined();
        expect(result.warnings?.join('\n')).toContain('screenshot');
      } finally {
        spy.mockRestore();
      }
    }, 60_000);

    browserTest('本文が 50 字未満の SPA でブラウザが失敗しても、screenshot を求めていれば静的な結果に警告を付けて返す', async () => {
      const spy = spyOn(browserStealth, 'fetchWithStealthBrowser').mockRejectedValue(new Error('browser down'));
      try {
        const result = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/spa-shell`, formats: ['markdown', 'screenshot'], noCache: true });
        expect(spy).toHaveBeenCalledTimes(1);
        expect(result.renderedWithBrowser).toBe(false);
        expect(result.title).toBe('アプリ');
        expect(result.screenshot).toBeUndefined();
        expect(result.warnings?.join('\n')).toContain('screenshot');
        // screenshot を求めていない SPA の失敗は、今までどおり例外。expect(...).rejects には渡さずに待つ（Bun 1.4.2 では、渡した処理の中の
        // 同じ送り先への 2 回目の取得で本文の読み出しが進まず、取得の時間切れになる。ふつうに待てば進む）
        const error = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/spa-shell`, formats: ['markdown'], noCache: true }).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain('browser down');
      } finally {
        spy.mockRestore();
      }
    }, 60_000);

    test('mode に fast を明示したときはブラウザに切り替えず、画像を取れない旨の警告を付ける', async () => {
      for (const options of [{ mode: 'fast' as const }, { fastOnly: true }]) {
        const result = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/shot-fast`, formats: ['markdown', 'screenshot'], noCache: true, ...options });
        expect(result.renderedWithBrowser).toBe(false);
        expect(result.screenshot).toBeUndefined();
        expect(result.warnings?.join('\n')).toContain('screenshot');
        expect(formatCompactScrapeResult(result).warnings).toEqual(result.warnings);
      }
    });

    test('screenshot を求めていなければ、警告は付けない', async () => {
      const result = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/shot-fast`, mode: 'fast', noCache: true });
      expect(result.warnings).toBeUndefined();
      expect('warnings' in formatCompactScrapeResult(result)).toBe(false);
    });
  });

  describe('REST: ?verbose=true と null の項目（/scrape・/scrape/stream・/scrape/batch で同じ扱い）', () => {
    const post = (path: string, body: unknown) => scrapeRoutes.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    test('?verbose=true は、本文の verbose が無いとき scrapeUrl・scrapeBatchUrls に verbose: true で渡る（本文の verbose が優先）', async () => {
      const urlSpy = spyOn(scraper, 'scrapeUrl');
      const batchSpy = spyOn(scraper, 'scrapeBatchUrls');
      try {
        const url = `${base()}/verbose-query`;
        for (const path of ['/scrape', '/scrape/stream']) {
          urlSpy.mockClear();
          const res = await post(`${path}?verbose=true`, { url, mode: 'fast', noCache: true });
          expect(res.status, path).toBe(200);
          await res.text();
          expect(urlSpy.mock.calls[0][0].verbose, path).toBe(true);

          urlSpy.mockClear();
          await (await post(path, { url, mode: 'fast', noCache: true })).text();
          expect(urlSpy.mock.calls[0][0].verbose, `${path} クエリなし`).toBeFalsy();

          urlSpy.mockClear();
          await (await post(`${path}?verbose=true`, { url, mode: 'fast', verbose: false, noCache: true })).text();
          expect(urlSpy.mock.calls[0][0].verbose, `${path} 本文が優先`).toBe(false);
        }
        const batch = await post('/scrape/batch?verbose=true', { urls: [url], mode: 'fast', noCache: true });
        expect(batch.status).toBe(200);
        expect(batchSpy.mock.calls[0][0].verbose).toBe(true);
      } finally {
        urlSpy.mockRestore();
        batchSpy.mockRestore();
      }
    });

    test('/scrape: null の項目は未指定として扱う（必須の url が null なら 400）', async () => {
      const ok = await post('/scrape', { url: `${base()}/null-scrape`, mode: 'fast', maxChars: null, query: null, formats: null, headers: null, noCache: null });
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as any).content).toContain('静的に取れる');
      expect((await post('/scrape', { url: null })).status).toBe(400);
    });

    test('/scrape/stream: null の項目は未指定として扱う（必須の url が null なら 400）', async () => {
      const ok = await post('/scrape/stream', { url: `${base()}/null-stream`, mode: 'fast', maxChars: null, query: null, formats: null, noCache: null });
      expect(ok.status).toBe(200);
      expect(await ok.text()).toContain('event: done');
      expect((await post('/scrape/stream', { url: null })).status).toBe(400);
    });

    // scrapeUrl が done を送らずに返す経路（PDF・画像・動画のページ・ブラウザの失敗からの切り替え）でも、ストリームは結果の done で終える
    const sseEvents = (text: string) => [...text.matchAll(/^event: (\w+)\ndata: (.*)$/gm)].map(([, event, data]) => ({ event, data: JSON.parse(data) }));
    const browserTest = resolveChromiumPath() ? test : test.skip;

    test('/scrape/stream: PDF も結果の done で終える。scrapeUrl が done を送る経路でも done は 1 回だけ', async () => {
      for (const [path, text] of [['/stream-doc.pdf', pdfText], ['/stream-page', '静的に取れる']] as const) {
        const events = sseEvents(await (await post('/scrape/stream', { url: `${base()}${path}`, mode: 'fast', noCache: true })).text());
        expect(events.filter((e) => e.event !== 'progress').map((e) => e.event), path).toEqual(['done']);
        expect(events.at(-1)?.event, path).toBe('done');
        expect(events.at(-1)?.data.data.content, path).toContain(text);
      }
    });

    browserTest('/scrape/stream: 本文が 50 字未満の SPA でブラウザが失敗しても、screenshot を求めていれば警告つきの結果を done で送る', async () => {
      const spy = spyOn(browserStealth, 'fetchWithStealthBrowser').mockRejectedValue(new Error('browser down'));
      try {
        const events = sseEvents(await (await post('/scrape/stream', { url: `${base()}/spa-shell`, formats: ['markdown', 'screenshot'], noCache: true })).text());
        expect(spy).toHaveBeenCalledTimes(1);
        expect(events.filter((e) => e.event !== 'progress').map((e) => e.event)).toEqual(['done']);
        expect(events.at(-1)?.data.data.title).toBe('アプリ');
        expect(events.at(-1)?.data.data.warnings.join('\n')).toContain('screenshot');
      } finally {
        spy.mockRestore();
      }
    }, 60_000);

    test('/scrape/stream の done は /scrape と同じ整形（verbose のときだけ元の結果）', async () => {
      const url = `${base()}/stream-compact`;
      const plain = await (await post('/scrape', { url, mode: 'fast', noCache: true })).json();
      const done = sseEvents(await (await post('/scrape/stream', { url, mode: 'fast', noCache: true })).text()).at(-1)!;
      expect(done.event).toBe('done');
      expect(done.data.data).toEqual(plain);
      const verbose = sseEvents(await (await post('/scrape/stream', { url, mode: 'fast', verbose: true, noCache: true })).text()).at(-1)!;
      expect(verbose.data.data.contentType).toBe('text/html');
    });

    test('formats に markdown が無ければ content を省く（/scrape・/scrape/stream・/scrape/batch・/crawl・/crawl/stream）。formats を省けば今までどおり', async () => {
      const url = `${base()}/formats-links`;
      const body = { url, mode: 'fast', formats: ['links'], noCache: true };
      const outs: Array<[string, any]> = [
        ['/scrape', await (await post('/scrape', body)).json()],
        ['/scrape/stream', sseEvents(await (await post('/scrape/stream', body)).text()).at(-1)!.data.data],
        ['/scrape/batch', ((await (await post('/scrape/batch', { ...body, url: undefined, urls: [url] })).json()) as any).results[0]],
        ['/crawl', ((await (await post('/crawl', { url, formats: ['links'], maxPages: 1, noCache: true })).json()) as any).pages[0]],
        ['/crawl/stream', sseEvents(await (await post('/crawl/stream', { url, formats: ['links'], maxPages: 1, noCache: true })).text()).find((e) => e.event === 'page')!.data.page],
      ];
      for (const [path, out] of outs) {
        expect(out.title, path).toBe(`${mail} の案内`);
        expect('content' in out, path).toBe(false);
      }
      expect(((await (await post('/scrape', { ...body, formats: ['markdown', 'links'] })).json()) as any).content).toContain('静的に取れる');
      expect(((await (await post('/scrape', { url, mode: 'fast', noCache: true })).json()) as any).content).toContain('静的に取れる');
      expect(((await (await post('/crawl', { url, maxPages: 1, noCache: true })).json()) as any).pages[0].content).toContain('静的に取れる');
    });

    test('ogImage は includeMedia のとき返し、キャッシュから返した結果には cachedAt・ageSeconds も付ける', async () => {
      const url = `${base()}/og`;
      expect(((await (await post('/scrape', { url, mode: 'fast', noCache: true })).json()) as any).ogImage).toBe('https://example.com/og.png');
      expect('ogImage' in ((await (await post('/scrape', { url, mode: 'fast', includeMedia: false, noCache: true })).json()) as any)).toBe(false);
      await (await post('/scrape', { url: `${base()}/cached-meta`, mode: 'fast' })).json();
      const second = await (await post('/scrape', { url: `${base()}/cached-meta`, mode: 'fast' })).json();
      expect(second).toMatchObject({ cached: true, cachedAt: expect.any(String), ageSeconds: expect.any(Number) });
    });

    test('/scrape/batch: null の項目は未指定として扱う（必須の urls が null なら 400）', async () => {
      const ok = await post('/scrape/batch', { urls: [`${base()}/null-batch`], mode: 'fast', maxChars: null, concurrency: null, webhookUrl: null, formats: null, noCache: null });
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as any).successful).toBe(1);
      expect((await post('/scrape/batch', { urls: null })).status).toBe(400);
    });
  });

  describe('headers', () => {
    const chromium = resolveChromiumPath();
    const browserTest = chromium ? test : test.skip;
    const headers = { 'X-Test-Header': 'sora-1', 'Accept-Language': 'fr' };

    test('静的な取得では届く（今までどおり）', async () => {
      seen.length = 0;
      await scrapeUrl({ tenantId: 'legacy', url: `${base()}/static-headers`, mode: 'fast', headers, noCache: true });
      expect(seen.at(-1)?.headers.get('x-test-header')).toBe('sora-1');
    });

    for (const [name, options] of [['mode: browser', { mode: 'browser' as const }], ['renderJs: true', { renderJs: true }]] as const) {
      browserTest(`ブラウザの経路（${name}）でも、取得先と同じオリジンへの要求に届く。ほかのオリジンへは付けない`, async () => {
        seen.length = 0;
        otherSeen.length = 0;
        await scrapeUrl({ tenantId: 'legacy', url: `${base()}/with-script`, ...options, headers: { ...headers, Authorization: 'Bearer secret-token' }, noCache: true });
        const page = seen.find((entry) => entry.path === '/with-script');
        expect(page?.headers.get('x-test-header')).toBe('sora-1');
        expect(page?.headers.get('accept-language')).toBe('fr');
        expect(page?.headers.get('authorization')).toBe('Bearer secret-token');
        // 別のオリジン（ポートが違う）のスクリプトの要求には、資格情報もほかのヘッダーも付けない
        const script = otherSeen.find((entry) => entry.path === '/other.js');
        expect(script).toBeDefined();
        expect(script?.headers.get('x-test-header')).toBeNull();
        expect(script?.headers.get('authorization')).toBeNull();
      }, 60_000);
    }

    browserTest('別のオリジンへの転送には、資格情報でないヘッダーだけが付いてくる（Authorization は付かない）', async () => {
      seen.length = 0;
      otherSeen.length = 0;
      const result = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/redirect`, mode: 'browser', headers: { ...headers, Authorization: 'Bearer secret-token', 'X-API-Key': 'k-1' }, noCache: true });
      expect(result.content).toContain('転送先のページです。');
      const landing = otherSeen.find((entry) => entry.path === '/landing');
      expect(landing).toBeDefined();
      expect(landing?.headers.get('accept-language')).toBe('fr');
      expect(landing?.headers.get('x-test-header')).toBe('sora-1');
      expect(landing?.headers.get('authorization')).toBeNull();
      expect(landing?.headers.get('x-api-key')).toBeNull();
      // 転送の前のオリジンには、全部付く
      const first = seen.find((entry) => entry.path === '/redirect');
      expect(first?.headers.get('authorization')).toBe('Bearer secret-token');
      expect(first?.headers.get('x-api-key')).toBe('k-1');
    }, 60_000);

    browserTest('User-Agent はブラウザでは送らない（navigator.userAgent と食い違うため）。静的な取得では送る', async () => {
      seen.length = 0;
      const ua = { 'User-Agent': 'caller-agent/1.0', 'X-Test-Header': 'sora-1' };
      await scrapeUrl({ tenantId: 'legacy', url: `${base()}/ua-browser`, mode: 'browser', headers: ua, noCache: true });
      const page = seen.find((entry) => entry.path === '/ua-browser');
      expect(page?.headers.get('x-test-header')).toBe('sora-1');
      expect(page?.headers.get('user-agent')).not.toBe('caller-agent/1.0');
      await scrapeUrl({ tenantId: 'legacy', url: `${base()}/ua-static`, mode: 'fast', headers: ua, noCache: true });
      expect(seen.find((entry) => entry.path === '/ua-static')?.headers.get('user-agent')).toBe('caller-agent/1.0');
    }, 60_000);

    const unsendable = { Host: 'other.example', TE: 'trailers', 'Proxy-Authorization': 'Basic c2VjcmV0LXZhbHVl' };

    browserTest('ブラウザが送れないヘッダー（Host・TE など）は外して開き、warnings で名前を知らせる（値は書かない）', async () => {
      seen.length = 0;
      const result = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/unsendable-browser`, mode: 'browser', headers: { ...headers, ...unsendable }, noCache: true });
      expect(result.renderedWithBrowser).toBe(true);
      expect(result.content).toContain('静的に取れる');
      const page = seen.find((entry) => entry.path === '/unsendable-browser');
      expect(page?.headers.get('x-test-header')).toBe('sora-1');
      expect(page?.headers.get('host')).toBe(`127.0.0.1:${server.port}`);
      expect(page?.headers.get('te')).toBeNull();
      expect(result.warnings).toHaveLength(1);
      for (const name of Object.keys(unsendable)) expect(result.warnings?.[0]).toContain(`"${name}"`);
      expect(result.warnings?.[0]).not.toContain('c2VjcmV0LXZhbHVl');
    }, 60_000);

    test('静的な取得は、これまでどおり送るので、警告を付けない', async () => {
      seen.length = 0;
      const result = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/unsendable-static`, mode: 'fast', headers: { Host: 'other.example' }, noCache: true });
      expect(seen.find((entry) => entry.path === '/unsendable-static')?.headers.get('host')).toBe('other.example');
      expect(result.warnings).toBeUndefined();
    });

    test('ブラウザで本文を取ったとき・静的な本文に画像だけを足したときの、どちらも知らせる（偽の描画）', async () => {
      const chromiumPath = spyOn(browserEngine, 'resolveChromiumPath').mockReturnValue('/test/chromium');
      const browser = spyOn(browserStealth, 'fetchWithStealthBrowser').mockImplementation((async (target: string) => ({
        html: `<!doctype html><html><head><title>描画</title></head><body><main><h1>描画</h1><p>${filler}</p></main></body></html>`, title: '描画', finalUrl: target, status: 200, screenshot: 'c2hvdA==',
      })) as typeof browserStealth.fetchWithStealthBrowser);
      try {
        const rendered = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/unsendable-render`, mode: 'browser', headers: { TE: 'trailers' }, noCache: true });
        expect(rendered.renderedWithBrowser).toBe(true);
        expect(rendered.warnings).toEqual([expect.stringContaining('"TE"')]);
        const shot = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/unsendable-shot`, formats: ['markdown', 'screenshot'], headers: { TE: 'trailers' }, noCache: true });
        expect(shot.renderedWithBrowser).toBe(false);
        expect(shot.screenshot).toBe('c2hvdA==');
        expect(shot.warnings).toEqual([expect.stringContaining('"TE"')]);
        const sendable = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/sendable-render`, mode: 'browser', headers, noCache: true });
        expect(sendable.warnings).toBeUndefined();
        // 画像を撮れなかったら、ブラウザを使っていないので、画像の警告だけ
        browser.mockImplementation((async () => {
          throw new Error('描画の失敗');
        }) as typeof browserStealth.fetchWithStealthBrowser);
        const noShot = await scrapeUrl({ tenantId: 'legacy', url: `${base()}/unsendable-noshot`, formats: ['markdown', 'screenshot'], headers: { TE: 'trailers' }, noCache: true });
        expect(noShot.screenshot).toBeUndefined();
        expect(noShot.warnings).toEqual([expect.stringContaining('formats に screenshot')]);
      } finally {
        browser.mockRestore();
        chromiumPath.mockRestore();
      }
    });

    browserTest('headers を渡さない取得は、今までどおり（Accept-Language は日本語）', async () => {
      seen.length = 0;
      await scrapeUrl({ tenantId: 'legacy', url: `${base()}/no-headers`, mode: 'browser', noCache: true });
      const page = seen.find((entry) => entry.path === '/no-headers');
      expect(page?.headers.get('x-test-header')).toBeNull();
      expect(page?.headers.get('accept-language')?.startsWith('ja')).toBe(true);
    }, 60_000);
  });
});

describe('REST: 入力の誤りは 400 と retryable:false', () => {
  const post = (path: string, body: unknown) => scrapeRoutes.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  test('/scrape: renderJs と fastOnly の同時指定', async () => {
    const res = await post('/scrape', { url: 'https://example.com/', renderJs: true, fastOnly: true });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_INPUT', status: 400, retryable: false, error: expect.stringContaining('同時に指定できません') });
  });

  test('mode と食い違う renderJs・fastOnly は、/scrape・/scrape/stream で 400（取得の前に断る）', async () => {
    for (const conflict of [{ mode: 'fast', renderJs: true }, { mode: 'browser', fastOnly: true }]) {
      for (const path of ['/scrape', '/scrape/stream']) {
        const res = await post(path, { url: 'https://example.com/', ...conflict });
        expect(res.status, `${path} ${JSON.stringify(conflict)}`).toBe(400);
        expect(await res.json()).toMatchObject({ code: 'INVALID_INPUT', status: 400, retryable: false, error: expect.stringContaining('同時に指定できません') });
      }
    }
  });

  test('/scrape: 壊れた removeSelectors（取得の前に断る）', async () => {
    const res = await post('/scrape', { url: 'https://example.com/', removeSelectors: ['.ad', 'div['] });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_INPUT', status: 400, retryable: false, error: expect.stringContaining('div[') });
  });

  test('/scrape/stream: renderJs と fastOnly の同時指定は、ストリームを開く前に 400（SCRAPE_ERROR のイベントにしない）', async () => {
    const res = await post('/scrape/stream', { url: 'https://example.com/', renderJs: true, fastOnly: true });
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toMatchObject({ code: 'INVALID_INPUT', status: 400, retryable: false, error: expect.stringContaining('同時に指定できません') });
  });

  test('/scrape/stream: 壊れた removeSelectors も 400', async () => {
    const res = await post('/scrape/stream', { url: 'https://example.com/', removeSelectors: ['.ad', 'div['] });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_INPUT', status: 400, retryable: false, error: expect.stringContaining('div[') });
  });

  test('/scrape/batch: 壊れた removeSelectors', async () => {
    const res = await post('/scrape/batch', { urls: ['https://example.com/'], removeSelectors: ['div['] });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_INPUT', status: 400, retryable: false });
  });
});
