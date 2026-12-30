import type { Page, CDPSession, CookieParam, Frame, HTTPRequest, Protocol } from 'puppeteer-core';
import {
  browserSemaphore,
  captureScreenshot,
  getBrowser,
  isolatedRealm,
  newBrowserContext,
  pageText,
  pruneInvisibleElements,
  renderedHtml,
  recordBrowserUsage,
  resolveChromiumPath,
  setupPageSecurity,
  toBrowserUrl,
} from './browser_engine.js';
import { browserDeadlineSettings, runWithBrowserDeadline } from './browser_deadline.js';
import {
  dbDeleteTenantSession,
  dbGetTenantCookies,
  dbGetTenantStorage,
  dbSaveTenantCookies,
  dbSaveTenantStorage,
} from './db.js';
import { groupCookiesByDomain, pickBrowserProfile, throttleDomain } from './http_fetcher.js';
import { hasSensitiveRequestCredentials } from './security/credential_scope.js';
import { markTenantStateUsed } from './security/tenant_state.js';
import { enrichTimeTreeHtml, waitForTimeTreeResponses } from './timetree.js';
import { envInt } from './config.js';
import { BlockedDestinationError, errorMessage } from './errors.js';
import { limits } from './security/limits.js';

export const PORT = envInt('PORT');
export function getFallbackUserAgent(): string {
  const major = getAlignedChromeMajorVersion();
  return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + major + '.0.0.0 Safari/537.36';
}

/**
 * 両経路で名乗る Chrome メジャーバージョン。
 * 静的fetchは wreq-js のプロファイル上限に張り付くため、
 * ブラウザ側も同じ値に揃えないと同一 Cookie で別バージョンを名乗る。
 */
export function getAlignedChromeMajorVersion(): string {
  const m = pickBrowserProfile().match(/chrome_(\d+)/);
  return m ? m[1] : '128';
}

export function buildUserAgentFromDefault(defaultUa: string): string {
  const match = defaultUa.match(/(?:Headless)?Chrome\/(\d+\.\d+\.\d+\.\d+)/);
  const alignedMajor = getAlignedChromeMajorVersion();
  const version = match ? match[1].replace(/^\d+/, alignedMajor) : alignedMajor + '.0.0.0';
  return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + version + ' Safari/537.36';
}

const GREASE_BRAND_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
const GREASE_BRAND_VERSIONS = ['8', '99', '24'];
const BRAND_ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];

/**
 * Chrome が sec-ch-ua と navigator.userAgentData.brands に並べるブランド（GREASE の名前・版・並び順）。
 * メジャーバージョンだけで決まる（Chromium の components/embedder_support/user_agent_utils.cc の規則）。
 * wreq-js の chrome_136〜154 が送る sec-ch-ua と一致し、静的取得とブラウザで同じ並びになる
 * （stealth_native.test.ts で全プロファイルを突き合わせる）。違うと、同じ Cookie の「同じ Chrome」が別物に見える。
 * greaseVersionSuffix は fullVersionList のとき '.0.0.0'（GREASE の版は 3 桁目以降が 0）。
 */
export function chromeBrandList(major: number, version: string, greaseVersionSuffix = ''): Array<{ brand: string; version: string }> {
  const order = BRAND_ORDERS[major % BRAND_ORDERS.length];
  const list: Array<{ brand: string; version: string }> = [];
  list[order[0]] = {
    brand: `Not${GREASE_BRAND_CHARS[major % GREASE_BRAND_CHARS.length]}A${GREASE_BRAND_CHARS[(major + 1) % GREASE_BRAND_CHARS.length]}Brand`,
    version: GREASE_BRAND_VERSIONS[major % GREASE_BRAND_VERSIONS.length] + greaseVersionSuffix,
  };
  list[order[1]] = { brand: 'Chromium', version };
  list[order[2]] = { brand: 'Google Chrome', version };
  return list;
}

export function buildUserAgentMetadata(defaultUa: string): Protocol.Emulation.UserAgentMetadata {
  const match = defaultUa.match(/(?:Headless)?Chrome\/(\d+\.\d+\.\d+\.\d+)/);
  const alignedMajor = getAlignedChromeMajorVersion();
  const fullVersion = match ? match[1].replace(/^\d+/, alignedMajor) : alignedMajor + '.0.0.0';
  const majorVersion = fullVersion.split('.')[0];
  return {
    brands: chromeBrandList(Number(majorVersion), majorVersion),
    fullVersionList: chromeBrandList(Number(majorVersion), fullVersion, '.0.0.0'),
    fullVersion,
    platform: 'Windows',
    platformVersion: '10.0.0',
    architecture: 'x86',
    model: '',
    mobile: false,
    bitness: '64',
    wow64: false,
  };
}

export function patchWebRtcIpLeak(): void {
  const isRealIpCandidate = (candidate: string): boolean => {
    const m = candidate.match(/^candidate:\S+ \d+ udp \d+ (\S+) \d+ typ (host|srflx)/);
    if (!m) return false;
    const ip = m[1];
    return /^(\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip !== '0.0.0.0';
  };

  const NativeRTCPeerConnection = (globalThis as any).RTCPeerConnection;
  if (!NativeRTCPeerConnection) return;
  const proto = NativeRTCPeerConnection.prototype;

  const origAddEventListener = proto.addEventListener;
  proto.addEventListener = function (this: any, type: string, listener: any, options?: any) {
    if (type !== 'icecandidate' || typeof listener !== 'function') {
      return origAddEventListener.call(this, type, listener, options);
    }
    const wrapped = function (this: any, event: any) {
      if (event.candidate && isRealIpCandidate(event.candidate.candidate)) return;
      return listener.call(this, event);
    };
    return origAddEventListener.call(this, type, wrapped, options);
  };

  const nativeDescriptor = Object.getOwnPropertyDescriptor(proto, 'onicecandidate');
  if (nativeDescriptor?.set && nativeDescriptor.get) {
    Object.defineProperty(proto, 'onicecandidate', {
      configurable: true,
      enumerable: nativeDescriptor.enumerable,
      get: nativeDescriptor.get,
      set(this: any, handler: any) {
        if (typeof handler !== 'function') {
          return nativeDescriptor.set!.call(this, handler);
        }
        const wrapped = function (this: any, event: any) {
          if (event.candidate && isRealIpCandidate(event.candidate.candidate)) return;
          return handler.call(this, event);
        };
        return nativeDescriptor.set!.call(this, wrapped);
      },
    });
  }
}

export const VIEWPORT_WIDTH = 1920;
export const VIEWPORT_HEIGHT = 1080;
export const STEALTH_LOCALE = 'ja-JP';

export async function applyNativeEmulationOverrides(page: Page): Promise<void> {
  try {
    const client = await page.createCDPSession();
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: VIEWPORT_WIDTH,
      height: VIEWPORT_HEIGHT,
      deviceScaleFactor: 1,
      mobile: false,
      screenWidth: VIEWPORT_WIDTH,
      screenHeight: VIEWPORT_HEIGHT,
    });
    await client.send('Emulation.setLocaleOverride', { locale: STEALTH_LOCALE });
  } catch {}
}

/**
 * ページに Windows の Chrome らしさを入れる。UA・viewport・ロケールは CDP、言語・タイムゾーン・webdriver・hover は
 * 起動フラグ（browser_engine.ts）に任せ、JS で上書きするのは次の 2 つだけ。
 * - platform: CDP の platform は本スレッドにしか効かず、別オリジンの iframe では Linux x86_64 に戻るため。
 * - WebRTC: ICE 候補のフィルタ。
 * webdriver・languages・window.chrome・canvas の上書きは、native の方が本物に近く（getter が native、配列が凍結済みで同一、
 * window.chrome.runtime なし）、Worker や iframe にも届くので持たない。
 */
export async function applyStealthEvasions(page: Page): Promise<void> {
  try {
    const defaultUa = await page.browser().userAgent();
    await page.setUserAgent(buildUserAgentFromDefault(defaultUa), buildUserAgentMetadata(defaultUa));
  } catch {
    const fallbackUa = getFallbackUserAgent();
    await page.setUserAgent(fallbackUa, buildUserAgentMetadata(fallbackUa));
  }
  await page.setViewport({ width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT });
  await applyNativeEmulationOverrides(page);

  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(Object.getPrototypeOf(navigator), 'platform', {
      get: () => 'Win32',
      configurable: true,
    });
  });
  await page.evaluateOnNewDocument(patchWebRtcIpLeak);
}

export async function bypassCloudflareTurnstile(page: Page, timeoutMs = 10000): Promise<boolean> {
  try {
    const turnstileIframe = await page.waitForSelector('iframe[src*="challenges.cloudflare.com"]', {
      timeout: Math.min(timeoutMs, 5000),
    });
    if (turnstileIframe) {
      const frame = await turnstileIframe.contentFrame();
      if (frame) {
        const checkbox = await frame.$('input[type="checkbox"], .ctp-checkbox-label, #challenge-stage');
        if (checkbox) {
          await checkbox.click();
          await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 5000 }).catch(() => {});
          return true;
        }
      }
    }
  } catch {}
  return false;
}

export async function humanMouseMove(
  page: Page,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
): Promise<void> {
  const steps = 12 + Math.floor(Math.random() * 10);
  const ctrlX = fromX + (toX - fromX) * 0.5 + (Math.random() - 0.5) * 80;
  const ctrlY = fromY + (toY - fromY) * 0.5 + (Math.random() - 0.5) * 80;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
    const x = (1 - eased) ** 2 * fromX + 2 * (1 - eased) * eased * ctrlX + eased ** 2 * toX;
    const y = (1 - eased) ** 2 * fromY + 2 * (1 - eased) * eased * ctrlY + eased ** 2 * toY;
    await page.mouse.move(x, y);
    if (i < steps) await new Promise((r) => setTimeout(r, 3 + Math.random() * 7));
  }
}

export async function autoScrollPage(page: Page, maxScrolls = 8): Promise<void> {
  try {
    // ページから切り離した世界で動かす（ページは scrollBy などを作り替えて、大きな値を投げられる。その値は、CDP の返事で本体に届く）
    await isolatedRealm(page).evaluate(async (limit: number) => {
      const step = window.innerHeight;
      let lastHeight = 0;
      for (let i = 0; i < limit; i++) {
        window.scrollBy(0, step);
        await new Promise((r) => setTimeout(r, 80));
        const height = document.body.scrollHeight;
        if (window.scrollY + window.innerHeight >= height && height === lastHeight) break;
        lastHeight = height;
      }
      window.scrollTo(0, 0);
    }, maxScrolls);
  } catch {}
}

export async function waitForDomStable(page: Page, quietMs = 800, timeoutMs = 5000): Promise<void> {
  try {
    await isolatedRealm(page).evaluate(
      async ([quiet, limit]: [number, number]) => {
        const start = Date.now();
        const doc = (globalThis as any).document;
        const win = (globalThis as any).window;
        if (!doc) return;

        // 「見えている本文」が変わった時刻を追跡する。属性だけを書き換え続けるページ
        // （多言語化ウィジェット・計測タグ等）で静止しないまま上限まで待たないため、DOM 変化そのものは見ない。
        // ponytail: 画像の src 書き換えは検知しない（個数の増減のみ）。data-src/srcset の遅延読み込みは HTML 解析側
        // （resolveImageUrl）で実 URL に解決される。JS で URL を組み立てる遅延読み込みが問題になれば、実 src の数を署名に加える。
        const signature = (t: string) => {
          const n = t.length;
          const mid = n >> 1;
          return `${n}|${doc?.images?.length ?? 0}|${t.slice(0, 120)}|${t.slice(mid, mid + 120)}|${t.slice(-120)}`;
        };
        let lastSignature = signature((doc?.body?.innerText ?? '').trim());
        let lastChange = Date.now();

        const loadingSelectors = [
          '.loading',
          '.spinner',
          '.skeleton',
          '[aria-busy="true"]',
          '[role="progressbar"]',
          '.is-loading',
          '.loading__spinner',
          '.loading__content',
        ];

        while (Date.now() - start < limit) {
          let hasVisibleLoading = false;
          if (win) {
            for (const sel of loadingSelectors) {
              const elements = doc.querySelectorAll(sel);
              for (let i = 0; i < elements.length; i++) {
                const el = elements[i];
                const style = win.getComputedStyle(el);
                if (style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0') {
                  hasVisibleLoading = true;
                  break;
                }
              }
              if (hasVisibleLoading) break;
            }
          }

          const bodyText = (doc?.body?.innerText ?? '').trim();
          const mainText = (doc?.querySelector('article, main, [role="main"]')?.innerText ?? bodyText).trim();
          const isLoadingText = (text: string) => /^(?:(?:now\s+)?loading|読み込み中|読込中)[\s.…。]*$/i.test(text);
          hasVisibleLoading ||= !bodyText || isLoadingText(bodyText) || isLoadingText(mainText);
          const hasMainContent = Boolean(
            mainText || bodyText.length >= 400
          );

          // メインコンテンツが存在しローディングスピナーが消えている場合は 200ms の静止で即座に完了
          // それ以外でも 400ms または指定された quietMs の短い方で完了
          const effectiveQuiet = hasVisibleLoading
            ? quiet
            : hasMainContent
            ? Math.min(quiet, 200)
            : Math.min(quiet, 400);

          const current = signature(bodyText);
          if (current !== lastSignature) {
            lastSignature = current;
            lastChange = Date.now();
          }

          if (!hasVisibleLoading && Date.now() - lastChange >= effectiveQuiet) {
            return;
          }

          await new Promise((r) => setTimeout(r, 50));
        }
      },
      [quietMs, timeoutMs] as [number, number],
    );
  } catch {}
}

export async function inlineShadowDomContent(page: Page): Promise<void> {
  try {
    await isolatedRealm(page).evaluate(() => {
      const MARKER = 'data-sora-shadow-copy';
      const walk = (root: Document | ShadowRoot) => {
        for (const el of Array.from(root.querySelectorAll('*'))) {
          const sr = (el as any).shadowRoot as ShadowRoot | null;
          if (!sr) continue;
          walk(sr);
          const copy = el.querySelector(`:scope > [${MARKER}]`) || document.createElement('div');
          copy.setAttribute(MARKER, '');
          copy.innerHTML = sr.innerHTML;
          el.appendChild(copy);
        }
      };
      walk(document);
    }, undefined);
  } catch {}
}

/** 通信静止（networkidle）を待つ上限。超えたら現在の DOM で本文取得へ進む。 */
const NETWORK_IDLE_CAP_MS = 5000;

/** 本文を運びうる取得を待つ上限（1 つの取得は始まってから、全体は画面が静まってから） */
const CONTENT_REQUEST_WAIT_MS = 2000;
/** 本文を運びうる要求の種類（画像・フォント・計測の ping などは、待たない） */
const CONTENT_REQUEST_TYPES = new Set(['xhr', 'fetch', 'script']);

/**
 * 主のフレームの、まだ終わっていない、本文を運びうる要求と、始まった時刻の一覧（ページが閉じるまで更新し続ける）。ページを作ったら、最初に（setupPageSecurity より先に）
 * 呼ぶ: puppeteer は request の受け口を、登録した順に、前のものが終わってから呼ぶので、後に登録すると、宛先を検査している間の要求が見えない
 */
function trackContentRequests(page: Page): ReadonlyMap<HTTPRequest, number> {
  const inflight = new Map<HTTPRequest, number>();
  const ended = new WeakSet<HTTPRequest>(); // 終わりの知らせが、始まりより先に届くことがある
  page.on('request', (request) => {
    // 枠（iframe）の中身は本文に入らないので、枠の中の要求は数えない（枠が作り直されると、終わりの知らせも来ない）
    if (request.frame() === page.mainFrame() && CONTENT_REQUEST_TYPES.has(request.resourceType()) && !ended.has(request)) inflight.set(request, Date.now());
  });
  const onEnd = (request: HTTPRequest) => {
    ended.add(request);
    inflight.delete(request);
  };
  page.on('requestfinished', onEnd);
  page.on('requestfailed', onEnd);
  return inflight;
}

/**
 * ページの下までスクロールして、見えている本文が静まるのを待つ。本文を運びうる取得（スクロールで始まった続きの段など）が残っていれば、終わるのを待って、もう一度静まるのを待つ
 * （取得したスクリプトや段が、次の取得を始めることもあるので、残らなくなるまで繰り返す）。始まってから長く続いている取得（ロングポーリングなど）は待たない
 */
async function scrollAndSettle(page: Page, inflight: ReadonlyMap<HTTPRequest, number>, remaining: () => number): Promise<void> {
  await autoScrollPage(page);
  await waitForDomStable(page, 800, Math.min(5000, remaining()));
  const until = Date.now() + Math.min(CONTENT_REQUEST_WAIT_MS, remaining());
  const pending = () => Date.now() < until && [...inflight.values()].some((started) => Date.now() - started < CONTENT_REQUEST_WAIT_MS);
  while (pending()) {
    while (pending()) await new Promise((resolve) => setTimeout(resolve, 50));
    await waitForDomStable(page, 800, Math.max(0, until - Date.now()));
  }
}

/** Sora の守り（ページの要求の割り込み）が断った移動の誤りと、mode: "fast" の事前検査と同じ文（REST では 403 SSRF_BLOCKED） */
const BLOCKED_NAVIGATION: Record<string, string> = {
  ERR_ACCESS_DENIED: 'プライベートネットワークまたは安全でないホストへのアクセスは遮断されています（転送先を含む）',
  ERR_NAME_NOT_RESOLVED: '名前を解決できないため、宛先の IP を確かめられず、遮断されました',
};

/** 移動が通信の段階で失敗した（net::ERR_*。Sora の守りが断った要求も）なら、失敗にする。Chrome の誤りの画面（約 185KB）を本文として返さない */
export function throwIfNetworkFailure(error: unknown, url: string): void {
  const code = /net::(ERR_[A-Z0-9_]+)/.exec(typeof error === 'string' ? error : (errorMessage(error) ?? ''))?.[1];
  if (!code) return;
  const blocked = BLOCKED_NAVIGATION[code];
  if (blocked) throw new BlockedDestinationError(`${blocked}: ${new URL(url).hostname}`);
  throw new Error(`ブラウザでページを開けませんでした（net::${code}）: ${url}`);
}

/** 本文の無い HTTP の誤りの応答（Chrome が「HTTP ERROR 404」の画面を出したもの）。HTTP の状態を返さない browser_action は、失敗にする */
export class BrowserHttpError extends Error {
  constructor(
    readonly status: number | undefined,
    url: string,
  ) {
    super(`ページが HTTP ${status ?? '?'} の誤りを本文なしで返したので、開けませんでした: ${url}`);
  }
}

/** puppeteer が覚える主のフレームの文書の ID。新しい文書の読み込み（lifecycle の init）でだけ変わり、戻る・進むのキャッシュからの復元では前の文書のまま */
const puppeteerDocumentId = (page: Page): string => (page.mainFrame() as unknown as { _loaderId?: string })._loaderId ?? '';
/** ページごとの、主のフレームで最後に確定した文書の ID（CDP の loaderId）と、そのときの puppeteer の ID。trackMainDocument が書く */
const mainDocuments = new WeakMap<Page, { id: string; puppeteer: string }>();
/**
 * 主のフレームのいまの文書（文書を読み込んだ移動の ID。同じ文書の中の移動（pushState・#）では変わらない）。分からなければ空。
 * 確定のどの種類（戻る・進むのキャッシュからの復元も）でも変わる。記録のあとで puppeteer の ID が変わったら（ページの CDP の接続が替わったときなど）、そちら
 */
const mainDocumentId = (page: Page): string => {
  const current = puppeteerDocumentId(page);
  const seen = mainDocuments.get(page);
  return seen?.puppeteer === current ? seen.id : current;
};
/** ページの主のフレームの確定を、ページを閉じるまで覚える（ページごとに 1 回だけ付ける） */
function trackMainDocument(page: Page): void {
  if (mainDocuments.has(page)) return;
  mainDocuments.set(page, { id: puppeteerDocumentId(page), puppeteer: puppeteerDocumentId(page) });
  // CDP の接続の無いページ（試験の偽のページ）は、puppeteer の ID だけを使う（本物のページで外れたら、移動の結果の表の lateBack の行が落ちる）
  const client = (page as unknown as { _client?: () => CDPSession | undefined })._client?.();
  if (typeof client?.on !== 'function') return;
  client.on('Page.frameNavigated', (event) => {
    if (!event.frame.parentId) mainDocuments.set(page, { id: event.frame.loaderId, puppeteer: puppeteerDocumentId(page) });
  });
}
/** 文書を読み込む移動の要求の ID は、その文書の ID と同じ（puppeteer の isNavigationRequest の決まり） */
const navigationDocumentId = (request: HTTPRequest): string => (request as unknown as { id: string }).id;

/**
 * goto のあとの主のフレームの移動（JavaScript の location・meta refresh・クリック）の失敗を覚える。check は、いまの文書が開けていなければ、goto の失敗と同じ誤りを投げる
 * （Chrome の誤りの画面や、途中で切れた文書を、本文として返さない）。そうでなければ、ページの URL を返す。開けていないのは:
 * - 主のフレームの移動が失敗した（net::ERR_*。ERR_ABORTED は、ダウンロード・204・次の移動で止まったもので、ページは元のまま）。文書が確定したあとの失敗
 *   （本文が途中で切れた ERR_CONTENT_LENGTH_MISMATCH・ERR_INCOMPLETE_CHUNKED_ENCODING など）も、Chrome は途中まで描いたページを残すので、失敗にする。
 *   失敗は、別の文書が確定したときだけ忘れる（いまの文書のものだけを見る）。確定しない移動（転送のあとのダウンロード・204）・同じ文書の中の移動・誤りの画面では忘れない
 * - 主のフレームが Chrome の誤りの画面（chrome-error://）。誤りの画面の確定は、失敗の知らせより遅れることがある
 * - 見ている間に移動して、空のページ（about:）になった
 * 本文の無い HTTP の誤りの応答（Chrome が「HTTP ERROR 403」の画面を出す）は、応答が届いている。httpError が 'unavailable'（HTTP の状態を返す scrape）なら、
 * 投げずに、その応答の URL を返す（誤りの画面の URL を返さない）。'fail'（browser_action）なら BrowserHttpError。
 * 読み取り・撮影のあとの移動も見るため、check は、最後の読み取りのあとでもう一度呼ぶ。readFrom（読み始めるときの document()）を渡すと、そのあとで別の文書が確定していたら
 * （開けるページへ移ったときも、戻る・進むのキャッシュから前のページを戻したときも）、読んだ本文と、いまのページ（URL・画像）が別の文書なので、やり直せる失敗にする
 * （同じ文書の中の移動は、失敗にしない）。
 * stop で覚えるのをやめる（続けて使うセッションのページ）
 */
export function watchMainFrameFailure(page: Page): {
  check: (url: string, httpError: 'unavailable' | 'fail', readFrom?: string) => string;
  /** いまの文書。読み始める前に取り、最後の check に readFrom として渡す */
  document: () => string;
  leftErrorPage: () => boolean;
  /** 主のフレームの移動が初めて失敗したときに解決する（待つのをやめるのに使う） */
  failure: Promise<void>;
  stop: () => void;
} {
  trackMainDocument(page);
  let failed: { url: string; error: string; status?: number; document: string } | undefined;
  let navigated = false;
  const { promise: failure, resolve: notify } = Promise.withResolvers<void>();
  const mainDocument = (request: HTTPRequest) => request.isNavigationRequest() && request.frame() === page.mainFrame();
  const onFailed = (request: HTTPRequest) => {
    const error = request.failure()?.errorText ?? '';
    if (!mainDocument(request) || error === 'net::ERR_ABORTED') return;
    failed = { url: request.url(), error, status: request.response()?.status(), document: navigationDocumentId(request) };
    notify();
  };
  const onNavigated = (frame: Frame) => {
    if (frame !== page.mainFrame()) return;
    navigated = true;
    // 失敗した文書と別の文書が確定したら、前の失敗を忘れる。誤りの画面（失敗した移動の確定）と、文書の分からないときは忘れない
    const current = mainDocumentId(page);
    if (failed && current && current !== failed.document && !frame.url().startsWith('chrome-error:')) failed = undefined;
  };
  page.on('requestfailed', onFailed);
  page.on('framenavigated', onNavigated);
  return {
    check: (url, httpError, readFrom) => {
      const current = page.url();
      if (failed?.error === 'net::ERR_HTTP_RESPONSE_CODE_FAILURE') {
        if (httpError === 'unavailable') return failed.url;
        throw new BrowserHttpError(failed.status, failed.url);
      }
      if (failed || current.startsWith('chrome-error:')) throwIfNetworkFailure(failed?.error.startsWith('net::ERR_') ? failed.error : 'net::ERR_FAILED', failed?.url ?? url);
      if (navigated && current.startsWith('about:')) throw new Error(`ページが空のページ（${current}）へ移ったので、開けませんでした: ${url}`);
      if (readFrom !== undefined && mainDocumentId(page) !== readFrom) throw new Error(`読み取りのあとで、ページが別のページ（${current}）へ移ったので、読んだ本文と画像・URL が合いません。もう一度試してください: ${url}`);
      return current;
    },
    document: () => mainDocumentId(page),
    // 主のフレームが誤りの画面か、もうすぐなる（移動が失敗した。page.url() は、誤りの画面を出したあとで変わる）
    leftErrorPage: () => page.url().startsWith('chrome-error:') || failed !== undefined,
    failure,
    stop: () => {
      page.off('requestfailed', onFailed);
      page.off('framenavigated', onNavigated);
    },
  };
}

const SAME_SITE = { strict: 'Strict', lax: 'Lax', none: 'None' } as const;

/**
 * Chromium が受け付ける形の Cookie にする（保存した Cookie と、呼び出し側の Cookie）。domain を省いたものは、取得先のホスト（host）のもの（静的な取得と同じ）。
 * __Secure-・__Host- で始まる名前（大文字小文字は区別しない）は secure が要り、__Host- は path が / で、domain を持てない（ホストだけの Cookie にする）。
 * secure の無い SameSite=None は、Chromium が黙って捨てるので、SameSite を付けない。sameSite は、静的な取得の保存（小文字）も読む。
 * 属性を保存していなかった前の行も、この形で戻る。secure の Cookie は、https の要求（と localhost）にだけ送られる
 */
function toBrowserCookie(c: { name: string; value: string; domain?: string; path?: string; secure?: boolean; httpOnly?: boolean; sameSite?: string; expiresAtMs?: number }, host: string): CookieParam {
  const hostOnly = /^__host-/i.test(c.name);
  const secure = Boolean(c.secure) || hostOnly || /^__secure-/i.test(c.name);
  const sameSite = SAME_SITE[c.sameSite?.toLowerCase() as keyof typeof SAME_SITE];
  return {
    name: c.name,
    value: c.value,
    ...(hostOnly ? { url: `https://${(c.domain || host).replace(/^\.+/, '')}/` } : { domain: c.domain || host }),
    path: hostOnly ? '/' : c.path || '/',
    httpOnly: c.httpOnly,
    secure,
    ...(sameSite && (sameSite !== 'None' || secure) ? { sameSite } : {}),
    // 保存した期限も戻す（戻さないとセッションの Cookie になり、保存し直すときに期限が消える）
    ...(c.expiresAtMs ? { expires: c.expiresAtMs / 1000 } : {}),
  };
}

/** Cookie をまとめて戻す。1 つでも受け付けられない形があると全部が失敗するので、そのときは 1 つずつ戻す。戻せなかった数を返す */
async function setCookiesEach(page: Page, cookies: CookieParam[]): Promise<number> {
  try {
    await page.setCookie(...cookies);
    return 0;
  } catch {
    let failed = 0;
    for (const cookie of cookies) await page.setCookie(cookie).catch(() => failed++);
    return failed;
  }
}

/**
 * Stealth Chromium レンダリング
 */
type StealthReadiness = { isContentReady: (html: string, finalUrl: string) => boolean | Promise<boolean>; onWait?: () => void };

export async function fetchWithStealthBrowser(
  url: string,
  timeoutMs = 30000,
  clipSelector?: string,
  customCookies?: CookieParam[],
  waitUntil: 'networkidle0' | 'networkidle2' = 'networkidle2',
  needScreenshot = false,
  fullPage = true,
  tenantId = 'legacy',
  readiness?: StealthReadiness,
  /** 呼び出し側が指定した HTTP ヘッダー。取得先と同じオリジンへの要求にだけ付ける */
  headers?: Record<string, string>,
): Promise<{ html: string; title: string; screenshot?: string; finalUrl: string; status?: number; contentType?: string }> {
  // ブラウザで開くのは http・https だけ。枠もブラウザも使う前に断る
  const target = toBrowserUrl(url);
  const render = (useStoredSession: boolean) =>
    renderWithStealthBrowser(target, timeoutMs, clipSelector, customCookies, waitUntil, needScreenshot, fullPage, tenantId, readiness, headers, useStoredSession);
  const { restoredSession, blocked, ...first } = await render(true);
  // 保存していた Cookie・localStorage を戻して開いたページが、エラーか、待っても確認の画面のままなら（保存分は消してある）、
  // 戻さずに 1 回だけ開き直す。エラーや確認の画面（TikTok の "Please wait..."）から保存した札を戻し続けて、毎回 403 か
  // 確認の画面になっていた（2026-10-26、本番）。ブラウザの枠（browserSemaphore）を手放してから開き直す
  if (!restoredSession || ((first.status ?? 0) < 400 && !blocked)) return first;
  const { restoredSession: _again, blocked: _blockedAgain, ...second } = await render(false);
  return second;
}

async function renderWithStealthBrowser(
  url: string,
  timeoutMs: number,
  clipSelector: string | undefined,
  customCookies: CookieParam[] | undefined,
  waitUntil: 'networkidle0' | 'networkidle2',
  needScreenshot: boolean,
  fullPage: boolean,
  tenantId: string,
  readiness: StealthReadiness | undefined,
  headers: Record<string, string> | undefined,
  useStoredSession: boolean,
): Promise<{ html: string; title: string; screenshot?: string; finalUrl: string; status?: number; contentType?: string; restoredSession: boolean; blocked: boolean }> {
  const chromePath = resolveChromiumPath();
  if (!chromePath) {
    throw new Error('Chromium/Chrome が見つからないためブラウザレンダリングを実行できません');
  }

  await throttleDomain(url);
  const lease = await browserSemaphore.acquire(tenantId);
  recordBrowserUsage(tenantId);

  try {
    const { browser } = await getBrowser(tenantId);
    const context = await newBrowserContext(browser);

    try {
      const page: Page = await context.newPage();
      const contentRequests = trackContentRequests(page);
      const scopedHeaders = headers && Object.keys(headers).length > 0 ? { origin: new URL(url).origin, headers } : undefined;
      await setupPageSecurity(page, !needScreenshot && !clipSelector, scopedHeaders);
      await applyStealthEvasions(page);

      const domain = new URL(url).hostname;
      // 呼び出し側が Cookie か認証系のヘッダー（Authorization など。ログイン状態）を渡した取得では、そこで得た Cookie・localStorage を保存しない。
      // 保存すると、後続の「資格情報なし」リクエストへ引き継がれ、ログイン済みの内容が共有キャッシュに入る。
      const carriesCredentials = hasSensitiveRequestCredentials({ headers, cookies: customCookies });
      // ログイン状態を渡された取得では、保存分を消して開き直すことはしない（エラーの原因が渡された Cookie のこともある）
      let restoredSession = false;
      const persistedCookies = useStoredSession ? dbGetTenantCookies(tenantId, domain) : undefined;
      if (persistedCookies && persistedCookies.length > 0) {
        markTenantStateUsed(); // その tenant の状態で見える内容かもしれない。結果を共有のキャッシュに置かない（設計 5）
        restoredSession = !carriesCredentials;
        const skipped = await setCookiesEach(page, persistedCookies.map((c) => toBrowserCookie(c, domain)));
        if (skipped > 0) console.warn(`[Sora] 保存した Cookie のうち ${skipped} 件は、ブラウザが受け付けない形なので戻しませんでした: ${domain}`);
      }

      // localStorage は、オリジン（http・https とホストとポート）ごとに保存して戻す。Cookie は、ブラウザがドメインの範囲で送る
      const storageOrigin = new URL(url).origin;
      const persistedStorage = useStoredSession ? dbGetTenantStorage(tenantId, storageOrigin) : undefined;
      if (persistedStorage && Object.keys(persistedStorage).length > 0) {
        markTenantStateUsed();
        restoredSession = !carriesCredentials;
        await page.evaluateOnNewDocument((origin: string, data: Record<string, string>) => {
          try {
            // この処理は、すべての文書（別のオリジンの iframe や転送先も）で走るので、保存したオリジンの文書にだけ戻す。location は、ページの JavaScript が書き換えられない
            if (location.origin !== origin) return;
            for (const [k, v] of Object.entries(data)) {
              localStorage.setItem(k, v);
            }
          } catch {}
        }, storageOrigin, persistedStorage);
      }

      if (customCookies && customCookies.length > 0) {
        // 保存した Cookie と同じ形にする（toBrowserCookie）。受け付けられない Cookie があれば、取得の失敗にする（黙って落とさない）
        await page.setCookie(...customCookies.map((c) => toBrowserCookie(c, domain)));
      }

      const timeTreeResponses: unknown[] = [];
      const timeTreePending: Promise<void>[] = [];
      const target = new URL(url);
      if (target.hostname === 'timetreeapp.com' && /^\/public_calendars\/[^/]+\/?$/.test(target.pathname)) {
        const calendarId = target.pathname.split('/')[2];
        page.on('response', response => {
          const endpoint = new URL(response.url());
          if (response.ok() && endpoint.hostname === target.hostname && endpoint.pathname === `/api/v2/public_calendars/${calendarId}/public_events`) {
            timeTreePending.push(response.json().then(data => { timeTreeResponses.push(data); }).catch(() => {}));
          }
        });
      }

      // 主のフレームの文書ごとの HTTP の状態と種類（リダイレクトの後の最後のもの）。エラーの画面を本文と見分ける・PDF を見分けるのに、読んだ文書のものを使う
      // （確定しない移動（204・ダウンロード）の応答で、読んだ文書の状態・種類を書き換えない）。確定しない移動を繰り返すページでも増えないよう、
      // いまの文書を含めて 8 件までを持つ（いまの文書は消さず、ほかの古いものから消す）
      const byDocument = new Map<string, { status: number; contentType?: string }>();
      page.on('response', (response) => {
        if (!response.request().isNavigationRequest() || response.frame() !== page.mainFrame()) return;
        if (byDocument.size >= 8) {
          const current = mainDocumentId(page);
          const oldest = [...byDocument.keys()].find((id) => id !== current);
          if (oldest !== undefined) byDocument.delete(oldest);
        }
        byDocument.set(navigationDocumentId(response.request()), { status: response.status(), contentType: response.headers()['content-type'] });
      });

      // goto のあとの移動（JavaScript・meta refresh）の失敗も、goto の失敗と同じに扱う（Chrome の誤りの画面を本文にしない）
      const mainFrameFailure = watchMainFrameFailure(page);

      // ページを開いてからの全体の時間は、timeoutMs に猶予を足すまで。超えたら、文脈ごと閉じて失敗にする（回り続けるページで、枠を握り続けない）
      return await runWithBrowserDeadline(timeoutMs + browserDeadlineSettings.graceMs, () => context.close(), async (expired) => {
        const deadline = Date.now() + timeoutMs;
        const remaining = () => Math.max(0, deadline - Date.now());
        let idleCap: ReturnType<typeof setTimeout> | undefined;
        try {
          // networkidle は計測・ロングポーリング等で永遠に来ない場合があり、本文が揃っていてもタイムアウトまで待ってしまう。
          // load 後の静止待ちだけ NETWORK_IDLE_CAP_MS で打ち切り、現在の DOM で本文取得へ進む。
          const idleCapped = new Promise<void>((resolve) => {
            page.once('load', () => {
              idleCap = setTimeout(resolve, Math.max(1, Math.min(NETWORK_IDLE_CAP_MS, remaining())));
            });
          });
          const navigation = page.goto(url, { waitUntil, timeout: timeoutMs });
          navigation.catch(() => {}); // 上限で先に進んだ後の goto 失敗は無視する
          // 主の文書の読み込みが失敗したら（文書が確定したあとで本文が切れたものは、load が来ずに時間切れまで待っていた）、待つのをやめる
          await Promise.race([navigation, idleCapped, mainFrameFailure.failure]);
        } catch (gotoErr) {
          throwIfNetworkFailure(gotoErr, url);
          // networkidle 等のネットワーク待機タイムアウト時でも、DOM（HTML）が読み込まれていれば処理を続行（長さだけを測る。HTML は下で、上限つきで読む）。
          // 長さは、ページから切り離した世界で測る（ページは outerHTML を作り替えて、数の代わりに大きな文字列を返せる）
          const currentLength = await isolatedRealm(page).evaluate(() => document.documentElement?.outerHTML.length ?? 0, undefined).catch(() => 0);
          if (typeof currentLength !== 'number' || currentLength <= 500) {
            throw gotoErr;
          }
        } finally {
          if (idleCap) clearTimeout(idleCap);
        }
        mainFrameFailure.check(url, 'unavailable'); // 開けなかったら、ここで失敗にする（スクロールや DOM の静まりを待たない）

        try {
          const viewport = page.viewport();
          const w = viewport?.width ?? 1920;
          const h = viewport?.height ?? 1080;
          const x1 = w * (0.2 + Math.random() * 0.3);
          const y1 = h * (0.2 + Math.random() * 0.3);
          const x2 = w * (0.5 + Math.random() * 0.3);
          const y2 = h * (0.5 + Math.random() * 0.3);
          await humanMouseMove(page, x1, y1, x2, y2);
        } catch {}

        await scrollAndSettle(page, contentRequests, remaining);
        /** 本文を読み始めた文書（読んだあとで別の文書へ移ったら、失敗にする） */
        let readFrom = '';
        const captureHtml = async () => {
          readFrom = mainFrameFailure.document();
          await waitForTimeTreeResponses(timeTreePending, deadline);
          await inlineShadowDomContent(page);
          const visibleHtml = await pruneInvisibleElements(page) ?? await renderedHtml(page);
          await waitForTimeTreeResponses(timeTreePending, deadline);
          return enrichTimeTreeHtml(visibleHtml, timeTreeResponses);
        };
        let html = await captureHtml();
        const contentDeadline = Math.min(deadline, Date.now() + 2000);
        let waiting = false;
        while (readiness && !(await readiness.isContentReady(html, page.url())) && Date.now() < contentDeadline) {
          if (!waiting) {
            waiting = true;
            readiness.onWait?.();
          }
          await page.waitForNetworkIdle({ idleTime: 200, concurrency: 0, timeout: Math.max(1, Math.min(1000, contentDeadline - Date.now())) }).catch(() => {});
          await waitForDomStable(page, 200, Math.max(0, Math.min(1000, contentDeadline - Date.now())));
          html = await captureHtml();
        }
        const finalUrl = mainFrameFailure.check(url, 'unavailable', readFrom);
        const { status, contentType } = byDocument.get(readFrom) ?? {};
        // 待っても本文が出ず、確認の画面（ボット対策）のままか
        const blocked = Boolean(readiness && !(await readiness.isContentReady(html, finalUrl)));
        const title = await pageText(page, 'title');

        expired.throwIfAborted(); // 時間の上限を超えたあとの残りの処理では、保存分を書き換えない
        if (!carriesCredentials && ((status ?? 0) >= 400 || blocked)) {
          // エラーの画面（ブロックなど）と確認の画面の Cookie・localStorage は保存せず、保存していた分も消す
          dbDeleteTenantSession(tenantId, domain, storageOrigin);
        } else if (!carriesCredentials) {
          try {
            // 指定した URL と開いたページのホストに付く Cookie（ホストだけのものと、そのドメインのもの）を、パス・secure によらず保存する
            // （page.cookies() は、いまのページの URL に送るものだけで、ほかの Path の Cookie と、平文の http のときの secure の Cookie を落とした）
            const hosts = [domain, new URL(page.url()).hostname].map((h) => h.toLowerCase());
            const currentCookies = (await page.browserContext().cookies()).filter((c) => {
              const d = c.domain.replace(/^\.+/, '').toLowerCase();
              return hosts.some((h) => h === d || (c.domain.startsWith('.') && h.endsWith(`.${d}`)));
            });
            const cookiesByDomain = groupCookiesByDomain(currentCookies, domain);
            // 戻した行のホストは、サイトが Cookie を全部消していても、空で保存する（消えた Cookie を、次に戻さない）
            if (persistedCookies?.length && !cookiesByDomain.has(domain)) cookiesByDomain.set(domain, []);
            for (const [key, list] of cookiesByDomain) {
              // 読み出し（dbGetTenantCookies）と同じテナントへ保存する。'legacy' 固定にすると他テナントへ漏れる。
              // 戻した行（指定した URL のホスト）は、ブラウザが全部を知っているので、置き換える。ほかの行（転送先のホストなど）は戻していないので、
              // ブラウザで変わった Cookie だけを重ねる（サイトが見ていない、前からの Cookie を消さない。静的な取得の保存と同じ）
              const merged = key === domain.toLowerCase() ? list : [...new Map([...(dbGetTenantCookies(tenantId, key) ?? []), ...list].map((c) => [`${c.name}\n${c.path || '/'}`, c])).values()];
              dbSaveTenantCookies(tenantId, key, merged);
            }
          } catch {}

          try {
            // 指定した URL と同じオリジンのページの値だけを保存する（転送先の値で、元のオリジンの保存分を書き換えない）。
            // location.origin は値を読むのと同じ文書のもの。読む間にページが移ることがあるので、ブラウザの知る URL でも確かめる。
            // ページから切り離した世界で読み（ページは localStorage を作り替えられる）、保存の上限（JSON の UTF-8 のバイト数）を超えたら本体へ送らない（null）
            const current = await isolatedRealm(page).evaluate((max: number) => {
              try {
                const items: Record<string, string> = { ...localStorage };
                return { origin: location.origin, items: new Blob([JSON.stringify(items)]).size > max ? null : items };
              } catch {
                return null;
              }
            }, limits().savedStateMaxBytes);
            if (current && current.origin === storageOrigin && new URL(page.url()).origin === storageOrigin && (current.items === null || Object.keys(current.items).length > 0)) {
              dbSaveTenantStorage(tenantId, storageOrigin, current.items);
            }
          } catch {}
        }

        let screenshot: string | undefined = undefined;
        if (clipSelector) {
          screenshot = await captureScreenshot(page, { selector: clipSelector });
        } else if (needScreenshot) {
          if (fullPage) {
            try {
              await isolatedRealm(page).evaluate(async () => {
                const scrollH = Math.min(document.body?.scrollHeight || document.documentElement?.scrollHeight || 0, 15000);
                if (scrollH > 1000) {
                  window.scrollTo(0, scrollH);
                  await new Promise((r) => setTimeout(r, 60));
                  window.scrollTo(0, 0);
                }
              }, undefined);
            } catch {}
          }
          // 全体を撮れなければ、いまの画面を撮る（大きすぎるときは、失敗のまま）
          screenshot = (await captureScreenshot(page, { fullPage })) ?? (fullPage ? await captureScreenshot(page, { fullPage: false }) : undefined);
        }
        // 読み取り・撮影の間に移動して、開けなかった・別の文書になった（撮影の前のスクロールで移るページなど）なら、失敗にする
        mainFrameFailure.check(url, 'unavailable', readFrom);

        return { html, title, screenshot, finalUrl, status, contentType, restoredSession, blocked };
      });
    } finally {
      // 時間の上限で閉じた文脈を閉じ直すと失敗する。その失敗で、元の失敗を置き換えない
      await context.close().catch(() => {});
    }
  } finally {
    lease();
  }
}
