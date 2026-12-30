import { afterAll, describe, expect, test } from 'bun:test';
import { closeSharedBrowser, getBrowser, resolveChromiumPath } from './browser_engine.js';
import { inlineShadowDomContent, waitForDomStable } from './browser_stealth.js';
import { scrapeUrl } from './scraper.js';
import { withEnv } from './test_fixtures/env.js';

afterAll(closeSharedBrowser);

describe.skipIf(!resolveChromiumPath())('browser content readiness', () => {
  test('refreshes shadow content without duplicating it across captures', async () => {
    const { browser } = await getBrowser();
    const page = await browser.newPage();
    try {
      await page.setContent('<div id="host"></div><script>document.querySelector("#host").attachShadow({mode:"open"}).innerHTML = "<p>First schedule</p>"</script>');
      await inlineShadowDomContent(page);
      await page.evaluate(() => { document.querySelector('#host')!.shadowRoot!.innerHTML = '<p>Updated schedule</p>'; });
      await inlineShadowDomContent(page);
      expect(await page.evaluate(() => document.querySelectorAll('#host > [data-sora-shadow-copy]').length)).toBe(1);
      expect(await page.evaluate(() => document.querySelector('#host > [data-sora-shadow-copy]')?.textContent)).toBe('Updated schedule');
    } finally {
      await page.close();
    }
  });

  test('waits for a text-only loader without loading class names', async () => {
    const { browser } = await getBrowser();
    const page = await browser.newPage();
    try {
      await page.setContent('<main>Loading…</main><script>setTimeout(() => document.querySelector("main").textContent = "Concert 2026-10-07 15:00", 750)</script>');
      await waitForDomStable(page, 200, 2000);
      expect(await page.content()).toContain('<main>Concert 2026-10-07 15:00</main>');
    } finally {
      await page.close();
    }
  });

  test('waits for late SPA content on a single navigation', async () => {
    let navigations = 0;
    const server = Bun.serve({ port: 0, fetch(req) {
      if (new URL(req.url).pathname !== '/calendar') return new Response('', { status: 404 });
      navigations++;
      return new Response('<html><head><title>Calendar</title></head><body><main>Loading…</main><script>setTimeout(() => document.querySelector("main").innerHTML = "<h1>Concert schedule</h1><p>2026-10-07 Concert at 15:00. Meet and greet at 15:35.</p>", 3500)</script></body></html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }});
    const previous = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    try {
      const result = await scrapeUrl({ tenantId: 'legacy', url: `http://127.0.0.1:${server.port}/calendar`, mode: 'browser', timeoutMs: 6500, noCache: true });
      expect(result.contentStatus).toBe('body');
      expect(result.content).toContain('2026-10-07');
      expect(result.content).toContain('15:35');
      expect(navigations).toBe(1);
    } finally {
      if (previous === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
      else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = previous;
      server.stop(true);
    }
  }, 16000);

  test('does not wait for networkidle when the page never goes idle', async () => {
    const server = Bun.serve({ port: 0, fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === '/hang') return new Promise<Response>(() => {});
      return new Response('<html><head><title>Event</title></head><body><main><h1>Live schedule</h1><p>2026-10-17 Doors 15:00. Meet and greet at 15:35.</p></main><script>for (let i = 0; i < 3; i++) fetch("/hang?" + i)</script></body></html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }});
    const previous = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    try {
      const started = Date.now();
      const result = await scrapeUrl({ tenantId: 'legacy', url: `http://127.0.0.1:${server.port}/`, mode: 'browser', timeoutMs: 15000, noCache: true });
      expect(result.content).toContain('15:35');
      expect(Date.now() - started).toBeLessThan(9000);
    } finally {
      if (previous === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
      else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = previous;
      server.stop(true);
    }
  }, 20000);

  test('does not wait for attribute-only DOM churn once the visible text is stable', async () => {
    const server = Bun.serve({ port: 0, fetch() {
      return new Response('<html><head><title>Event</title></head><body><main><h1>Live schedule</h1><p>2026-10-17 Doors 15:00. Meet and greet at 15:35.</p><p>' + 'detail '.repeat(80) + '</p></main><img id="i" alt="a" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="><script>let n = 0; setInterval(() => { n++; const i = document.getElementById("i"); i.setAttribute("alt", "a" + n); i.setAttribute("data-x", String(n)); }, 30)</script></body></html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }});
    const previous = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    try {
      const started = Date.now();
      const result = await scrapeUrl({ tenantId: 'legacy', url: `http://127.0.0.1:${server.port}/`, mode: 'browser', timeoutMs: 15000, noCache: true });
      expect(result.content).toContain('15:35');
      expect(Date.now() - started).toBeLessThan(3500);
    } finally {
      if (previous === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
      else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = previous;
      server.stop(true);
    }
  }, 20000);

  test('waits for a transient challenge to clear on the same page', async () => {
    let navigations = 0;
    const server = Bun.serve({ port: 0, fetch(req) {
      if (new URL(req.url).pathname !== '/challenge') return new Response('', { status: 404 });
      navigations++;
      return new Response('<html><head><title>Challenge</title></head><body><main>Just a moment...</main><script>setTimeout(() => document.querySelector("main").innerHTML = "<h1>Concert schedule</h1><p>2026-10-07 Concert at 15:00. Meet and greet at 15:35.</p>", 2800)</script></body></html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }});
    const previous = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    try {
      const result = await scrapeUrl({ tenantId: 'legacy', url: `http://127.0.0.1:${server.port}/challenge`, mode: 'browser', timeoutMs: 6500, noCache: true });
      expect(result.contentStatus).toBe('body');
      expect(result.content).toContain('15:35');
      expect(navigations).toBe(1);
    } finally {
      if (previous === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
      else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = previous;
      server.stop(true);
    }
  }, 16000);

  test('does not count content hidden by a CSS class as ready or destroy the live DOM while waiting', async () => {
    let navigations = 0;
    const server = Bun.serve({ port: 0, fetch(req) {
      if (new URL(req.url).pathname !== '/hidden') return new Response('', { status: 404 });
      navigations++;
      return new Response(`<html><head><title>Calendar</title><style>.hidden { display: none; }</style></head><body>
        <main class="hidden"><p>${'Hidden placeholder content with information that is not visible. '.repeat(8)}</p></main>
        <div id="schedule">Fetching calendar</div><script>setTimeout(() => {
          document.querySelector('main').className = '';
          document.querySelector('main').innerHTML = '<h1>Concert schedule</h1><p>Concert 2026-10-07 at 15:00. Meet and greet starts at 15:35.</p>';
          document.querySelector('#schedule').remove();
        }, 2800)</script></body></html>`, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }});
    const previous = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    try {
      const result = await scrapeUrl({ tenantId: 'legacy', url: `http://127.0.0.1:${server.port}/hidden`, mode: 'browser', timeoutMs: 6500, noCache: true });
      expect(result.content).toContain('15:35');
      expect(result.content).not.toContain('Hidden placeholder');
      expect(navigations).toBe(1);
    } finally {
      if (previous === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
      else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = previous;
      server.stop(true);
    }
  }, 16000);

  /** 下までスクロールすると、続きの段を取りに行くページ。more は、その応答（/more・/chunk.js） */
  const scrollPage = (onVisible: string) =>
    `<html><head><meta charset="utf-8"><title>一覧</title></head><body><main><h1>上の段</h1>${'<p style="height:160px">最初の応答に入っている本文です。スクロールしないと、続きは出ません。</p>'.repeat(14)}<div id="end" style="height:10px"></div><section id="more"></section></main><script>
      const show = (text) => { document.getElementById('more').innerHTML = text; };
      new IntersectionObserver((entries, observer) => { if (entries[0].isIntersecting) { observer.disconnect(); ${onVisible} } }).observe(document.getElementById('end'));
    </script></body></html>`;
  async function scrapeLocal(routes: (pathname: string) => Response | Promise<Response>): Promise<{ content: string; ms: number }> {
    const server = Bun.serve({ port: 0, idleTimeout: 30, fetch: (req) => routes(new URL(req.url).pathname) });
    try {
      return await withEnv({ SORA_FETCH_ALLOW_PRIVATE_NETWORK: 'true' }, async () => {
        const started = Date.now();
        const result = await scrapeUrl({ tenantId: 'legacy', url: `http://127.0.0.1:${server.port}/`, mode: 'browser', timeoutMs: 15000, noCache: true });
        return { content: result.content ?? '', ms: Date.now() - started };
      });
    } finally {
      server.stop(true);
    }
  }
  const html = (body: string) => new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  const later = async (ms: number, response: () => Response) => {
    await Bun.sleep(ms);
    return response();
  };

  test('スクロールで始まった取得が遅れて届く段も、本文に入る', async () => {
    const { content } = await scrapeLocal((path) =>
      path === '/more' ? later(900, () => html('<h2>下の段</h2><p>遅れて届いた続きの本文です。</p>')) : html(scrollPage(`fetch('/more').then((r) => r.text()).then(show);`)),
    );
    expect(content).toContain('遅れて届いた続きの本文です。');
  }, 30000);

  test('スクロールで読み込んだスクリプトが、そのあとで取りに行く段も、本文に入る', async () => {
    const { content } = await scrapeLocal((path) => {
      if (path === '/chunk.js') return later(500, () => new Response(`fetch('/more').then((r) => r.text()).then(show);`, { headers: { 'Content-Type': 'text/javascript' } }));
      if (path === '/more') return later(500, () => html('<h2>下の段</h2><p>スクリプトが取りに行った続きの本文です。</p>'));
      return html(scrollPage(`document.head.append(Object.assign(document.createElement('script'), { src: '/chunk.js' }));`));
    });
    expect(content).toContain('スクリプトが取りに行った続きの本文です。');
  }, 30000);

  test('スクロールの前に始まって、本文を読むころにまだ続いている取得も、始まってから少しの間は待つ', async () => {
    const { content } = await scrapeLocal((path) =>
      path === '/more' ? later(1700, () => html('<p>開いてすぐ取りに行った続きの本文です。</p>')) : html(scrollPage('') + `<script>fetch('/more').then((r) => r.text()).then(show);</script>`),
    );
    expect(content).toContain('開いてすぐ取りに行った続きの本文です。');
  }, 30000);

  test('前から長く続く取得（ロングポーリングなど）と、枠（iframe。中身は本文に入らない）の中の取得は待たず、スクロールで始まって終わらない取得も、上限で打ち切る', async () => {
    const hang = () => new Promise<Response>(() => {});
    await scrapeLocal(() => html(scrollPage(''))); // ブラウザの起動の時間を、比べる時間に入れない
    const quiet = await scrapeLocal(() => html(scrollPage('')));
    const before = await scrapeLocal((path) => (path === '/hang' ? hang() : html(scrollPage('') + `<script>fetch('/hang')</script>`)));
    const during = await scrapeLocal((path) => (path === '/hang' ? hang() : html(scrollPage(`fetch('/hang');`))));
    const framed = await scrapeLocal((path) => {
      if (path === '/hang') return hang();
      if (path === '/frame') return html(`<script>fetch('/hang')</script>`);
      return html(scrollPage(`document.body.append(Object.assign(document.createElement('iframe'), { src: '/frame' }));`));
    });
    for (const { content } of [quiet, before, framed, during]) expect(content).toContain('最初の応答に入っている本文です。');
    expect(before.ms - quiet.ms).toBeLessThan(1500);
    expect(framed.ms - quiet.ms).toBeLessThan(1500);
    expect(during.ms - quiet.ms).toBeLessThan(4000);
  }, 60000);
});
