import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { promises as dnsPromises } from 'dns';
import puppeteer, { type Browser } from 'puppeteer-core';
import { browserLocalNetworkArgs, closeSharedBrowser, getBrowser, guardBrowserDocuments, resolveChromiumPath, setupPageSecurity } from './browser_engine.js';
import { blockedNonLoopbackCidrs, isPrivateIp } from './net/ip_policy.js';

/**
 * 出口のゲートウェイを使わないブラウザ（standard）の、ページの要求の割り込み（setupPageSecurity）が届かない通信（設計の見直し、v5.0.0 の前の監査）。
 *  - ページが開いた新しいページ（ポップアップ）の文書の要求: ブラウザ全体の文書の割り込み（guardBrowserDocuments）が、ページと同じ検査で止める
 *  - Service Worker の fetch・WebSocket: Chromium のローカルネットワークの守りが止める。Sora は、断る範囲を、ローカルとして教える（browserLocalNetworkArgs）
 * 手元の 127.0.0.1 だけを使う。公開の名前（pub.example）は、Chromium の中では 127.0.0.1 に向け、Sora の検査（Node の DNS）には公開の IP を答える。
 * そのページは、Chromium にも公開の宛先として扱わせる（--ip-address-space-overrides）
 */
const chromePath = resolveChromiumPath();
const browserTest = chromePath ? test : test.skip;
/**
 * ローカルネットワークの守りの試験は、確かめた版（Chromium 148・156）以上でだけ回す。CI の Chrome 141 では、教えないときの対照
 * （公開の範囲とした 127.0.0.3 へ、Service Worker の fetch が届く）が成り立たない
 */
const chromiumMajor = chromePath ? Number(/(\d+)\./.exec(Bun.spawnSync([chromePath, '--version']).stdout.toString())?.[1] ?? 0) : 0;
const localNetworkTest = chromiumMajor >= 148 ? test : test.skip;
const touchedKeys = ['SORA_PROXY_URL', 'SORA_PROXY_LIST', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy', 'SORA_FETCH_ALLOW_PRIVATE_NETWORK', 'SORA_EGRESS_GATEWAY'];

let hits: string[] = [];
/** 公開のページの文書の要求に付いていた、呼び出し側のヘッダー（ブラウザ全体の割り込みと、ページの割り込みが、両方とも通すこと） */
let probeHeaders: (string | null)[] = [];
let internal: ReturnType<typeof Bun.serve>;
let origin: ReturnType<typeof Bun.serve>;
const browsers: Browser[] = [];
let saved: Record<string, string | undefined> = {};
let lookup: ReturnType<typeof spyOn>;

beforeAll(() => {
  // 内部の宛先の代わり（届いたパスを覚える。WebSocket も受ける）
  internal = Bun.serve({
    hostname: '127.0.0.3',
    port: 0,
    fetch(request, server) {
      const path = new URL(request.url).pathname;
      hits.push(path);
      if (path === '/ws' && server.upgrade(request, { data: undefined })) return;
      return new Response('internal', { headers: { 'access-control-allow-origin': '*' } });
    },
    websocket: { open: () => void hits.push('ws-open'), message() {} },
  });
  const target = `http://127.0.0.3:${internal.port}`;
  const sw = `self.addEventListener('install', (e) => { self.skipWaiting(); fetch('${target}/sw-install').catch(() => {}); });
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => { if (new URL(e.request.url).pathname === '/via-sw') e.respondWith(fetch('${target}/sw-fetch').then((r) => r.text()).catch(() => 'sw-fetch-failed')); });`;
  const page = `<!doctype html><a id="pop" href="${target}/popup" target="_blank">open</a><script>
window.probe = async () => {
  const out = {};
  out.ws = await new Promise((r) => { const s = new WebSocket('ws://127.0.0.3:${internal.port}/ws'); s.onopen = () => { r('open'); s.close(); }; s.onerror = () => r('error'); setTimeout(() => r('timeout'), 3000); });
  try {
    await navigator.serviceWorker.register('/sw.js'); await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r));
    out.viaSw = await (await fetch('/via-sw')).text();
  } catch (e) { out.sw = String(e); }
  return out;
};</script>`;
  origin = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === '/sw.js') return new Response(sw, { headers: { 'content-type': 'text/javascript' } });
      probeHeaders.push(request.headers.get('x-sora-probe'));
      return new Response(page, { headers: { 'content-type': 'text/html' } });
    },
  });
});

afterAll(async () => {
  await closeSharedBrowser();
  internal.stop(true);
  origin.stop(true);
});

beforeEach(() => {
  hits = [];
  probeHeaders = [];
  saved = Object.fromEntries(touchedKeys.map((key) => [key, process.env[key]]));
  for (const key of touchedKeys) delete process.env[key]; // 直接つなぐ場合の検査なので、テストの事前設定の架空のプロキシを外す
  lookup = spyOn(dnsPromises, 'lookup').mockImplementation((async (host: string) => (host === 'pub.example' ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }])) as never);
});

afterEach(async () => {
  lookup.mockRestore();
  for (const browser of browsers.splice(0)) await browser.close();
  for (const key of touchedKeys) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

/** 公開のページ（pub.example）を、Sora のページの検査つきで開く。overrides は、ページを公開の宛先として扱わせる指定の前に置く（先に一致したものが使われる） */
async function openPublicPage(options: { guard: boolean; overrides?: string[] }) {
  const pageOrigin = `http://pub.example:${origin.port}`;
  const browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: true,
    args: [
      '--no-sandbox',
      `--host-resolver-rules=MAP pub.example 127.0.0.1`,
      `--unsafely-treat-insecure-origin-as-secure=${pageOrigin}`,
      `--ip-address-space-overrides=${[...(options.overrides ?? []), `127.0.0.1:${origin.port}=public`, '127.0.0.0/8=public'].join(',')}`,
    ],
  });
  browsers.push(browser);
  if (options.guard) await guardBrowserDocuments(browser);
  const page = await browser.newPage();
  await setupPageSecurity(page, false, { origin: pageOrigin, headers: { 'X-Sora-Probe': '1' } });
  const response = await page.goto(`${pageOrigin}/`, { waitUntil: 'load', timeout: 15_000 });
  expect(response?.status()).toBe(200);
  expect(probeHeaders.at(-1)).toBe('1');
  return { browser, page };
}

describe('standard のブラウザの、ページの割り込みが届かない通信', () => {
  browserTest('ポップアップ（target=_blank のクリック）の文書の要求は、内部の宛先に届かない。対照: 割り込みが無ければ届く', async () => {
    for (const guard of [false, true]) {
      hits = [];
      const { browser, page } = await openPublicPage({ guard });
      await page.click('#pop');
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const pages = await browser.pages();
      if (guard) {
        expect(hits).toEqual([]);
        expect(pages.some((p) => p.url().includes('/popup'))).toBe(false);
      } else {
        expect(hits).toContain('/popup');
      }
    }
  }, 60_000);

  localNetworkTest('Sora が断る範囲として教えた宛先へは、公開のページの WebSocket・Service Worker の fetch が届かない。対照: 教えなければ届く', async () => {
    for (const told of [false, true]) {
      hits = [];
      // 127.0.0.3 を、Sora が断る範囲の 1 つとして、Sora と同じ書き方で教える（実際の範囲は、手元では立てられない）
      const overrides = told ? browserLocalNetworkArgs(['127.0.0.3/32'])[0].replace('--ip-address-space-overrides=', '').split(',') : [];
      const { page } = await openPublicPage({ guard: true, overrides });
      const out = await page.evaluate(() => (window as unknown as { probe: () => Promise<Record<string, string>> }).probe());
      if (told) {
        expect(out.ws).toBe('error');
        expect(hits).toEqual([]);
      } else {
        expect(out.ws).toBe('open');
        expect(hits).toContain('/sw-fetch');
      }
    }
  }, 60_000);
});

describe('Sora が起動するブラウザ（standard・ゲートウェイなし）', () => {
  browserTest('ページが開いたポップアップの文書の要求も、内部の宛先に届かない（ブラウザ全体の文書の割り込みが付いている）', async () => {
    const { browser } = await getBrowser();
    const page = await browser.newPage();
    try {
      await page.goto(`data:text/html,<a id="pop" href="http://127.0.0.3:${internal.port}/sora-popup" target="_blank">open</a>`);
      await page.click('#pop');
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(hits).toEqual([]);
    } finally {
      for (const opened of await browser.pages()) if (opened !== page) await opened.close().catch(() => {});
      await page.close();
    }
  }, 60_000);
});

describe('browserLocalNetworkArgs', () => {
  test('Sora が断る範囲を、ループバックのほか、すべてローカルとして渡す（IPv6 は角括弧つき）。範囲の両端は、Sora の判定でも断る', () => {
    const [flag] = browserLocalNetworkArgs();
    for (const entry of ['168.63.129.16/32=local', '100.64.0.0/10=local', '198.18.0.0/15=local', '0.0.0.0/8=local', '[64:ff9b::a9fe:0]/112=local', '[fc00::]/7=local']) expect(flag).toContain(entry);
    expect(flag).not.toContain('127.0.0.0/8');
    for (const cidr of blockedNonLoopbackCidrs()) {
      const [address, bits] = cidr.split('/');
      expect(isPrivateIp(address), cidr).toBe(true);
      if (!address.includes(':')) {
        const n = address.split('.').reduce((acc, part) => acc * 256 + Number(part), 0);
        const last = n + 2 ** (32 - Number(bits)) - 1;
        expect(isPrivateIp([24, 16, 8, 0].map((shift) => Math.floor(last / 2 ** shift) % 256).join('.')), cidr).toBe(true);
      }
    }
  });
});
