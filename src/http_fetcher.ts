import { URL } from 'url';
import { createHash } from 'crypto';
import type { CookieParam } from 'puppeteer-core';
import type { PersistedCookie } from './db.js';
import { dbSaveTenantCookies, dbGetTenantCookies } from './db.js';
import { getChromiumMajorVersion, getProxyConfig } from './browser_engine.js';
import { validateHostIpDns } from './net/precheck.js';
import { getFallbackUserAgent } from './browser_stealth.js';
import { envBool, envError, envInt, envList, envRaw } from './config.js';
import { parseTrustStoreMode, type TrustStoreMode } from './tls_trust.js';
import { incrementSecurityCounter } from './security/metrics.js';
import { isolationLevel, limits } from './security/limits.js';
import { trimMap } from './security/bounded_map.js';
import { hasSensitiveRequestCredentials, isSensitiveHeaderName } from './security/credential_scope.js';
import { markTenantStateUsed } from './security/tenant_state.js';
import { egressBusyError, egressOwnerAtLimit, egressProxyUrlFor, getEgressGateway, isEgressGatewayEnabled, watchEgressBusyRefusals } from './net/egress.js';
import { HEADER_NAME } from './net/egress_gateway.js';
import { ipLiteralVersion } from './net/ip_policy.js';
import { isProxyBypassed } from './net/no_proxy.js';
import { DEFAULT_MAX_BODY_BYTES, peekBody } from './net/safe_transport.js';
import { errorMessage, ResourceBusyError } from './errors.js';
import { currentCaller } from './security/caller.js';
import { PUBLIC_TENANT_ID } from './security/tenant_context.js';

// ==========================================
// 0. wreq-js の動的遅延読み込み & ネイティブ fetch フォールバック
// ==========================================
type WreqModule = typeof import('wreq-js');
export type BrowserProfile = import('wreq-js').BrowserProfile;

let wreqModulePromise: Promise<WreqModule | null> | undefined;

/**
 * wreq-js の読み込みは 1 回だけ行い、読み込みの途中に来た呼び出しも、同じ結果を待つ。
 * 待たずに「まだ無い」と受け取ると、起動直後の同時の取得が、標準の fetch の代用のセッションを受けてプールに残る。
 */
export function getWreqModule(): Promise<WreqModule | null> {
  wreqModulePromise ??= (async () => {
    try {
      const mod = await import('wreq-js');
      useNativeChromeProfiles(mod.getProfiles());
      return mod;
    } catch (err) {
      console.warn(`[http_fetcher] wreq-js native module unavailable (${errorMessage(err) || err}). Gracefully falling back to native fetch.`);
      return null;
    }
  })();
  return wreqModulePromise;
}

export interface UniversalHttpSession {
  fetch(url: string, init?: any): Promise<any>;
  setCookie(name: string, value: string, urlOrDomain?: string | URL): void;
  getAllCookies(): Array<{ name: string; value: string; domain?: string }>;
  close(): Promise<void>;
}

// ==========================================
// 1. ドメイン単位の適応型レート制限 & Jitter
// ==========================================
const domainLastAccess = new Map<string, number>();
const DOMAIN_MIN_INTERVAL_MS = 150; // 同一ドメインへの最小待機間隔

/**
 * 同じホストへの取得の間隔を空ける。最後の取得の時刻は、別々のホストが来るたびに増えるので、上限（hostMapMaxEntries）で押さえる
 * （設計 6。穴 24）。間隔（150ms）を過ぎた項目は、あっても待たないので、先に外す（動きは変わらない）。
 * 間隔の中の項目が上限を超えたときだけ、入れた順に古い方から外す（外れたホストは、その 1 回だけ間隔を空けない）
 */
export async function throttleDomain(urlStr: string, maxHosts?: number): Promise<void> {
  try {
    const hostname = new URL(urlStr).hostname.toLowerCase();
    const now = Date.now();
    const last = domainLastAccess.get(hostname) || 0;
    const elapsed = now - last;

    if (elapsed < DOMAIN_MIN_INTERVAL_MS) {
      const waitTime = DOMAIN_MIN_INTERVAL_MS - elapsed + Math.floor(Math.random() * 100);
      await new Promise((r) => setTimeout(r, waitTime));
    }
    const at = Date.now();
    domainLastAccess.delete(hostname); // 入れた順の最後に動かす
    domainLastAccess.set(hostname, at);
    trimMap(domainLastAccess, maxHosts ?? limits().hostMapMaxEntries, (accessedAt) => at - accessedAt >= DOMAIN_MIN_INTERVAL_MS);
  } catch {}
}

/** throttleDomain が覚えているホストの数（テストと確認用） */
export function throttledHostCount(): number {
  return domainLastAccess.size;
}

/** throttleDomain の覚えを空にする（テスト用） */
export function clearThrottledHosts(): void {
  domainLastAccess.clear();
}

// ==========================================
// 2. 安全な HTTP フェッチ (TLS プロファイル & プロキシ解決)
// ==========================================
/** wreq-js が持つ Chrome プロファイルの最小の版（これより古いプロファイルは使わない）。 */
const MIN_CHROME_PROFILE_VERSION = 136;

/**
 * 静的取得が使う Chrome プロファイルの上限（SORA_FETCH_MAX_CHROME_PROFILE）。ブラウザも、これを超える版は名乗らない
 * （UA・TLS・ヘッダを、静的取得とブラウザで同じにするため）。未設定は 149（npm の wreq-js の native が持つ最新。既定は登録簿）。
 * 公開イメージは、Containerfile で自前にビルドした native（上流の新しいプロファイルを持つ）に合わせて設定する。
 * 値を下げれば、UA・TLS・ヘッダがその版のものに戻る（挙動を戻す手段）。native が持たない版を指定しても、起動時に native が持つ最大まで下げる。
 * 136 未満・3 桁の 10 進数でない値（0x9a・1e3 など。登録簿の pattern）は無視して、既定にし、警告を出す。
 */
export function parseMaxChromeProfile(raw: string | undefined): number {
  const env = { SORA_FETCH_MAX_CHROME_PROFILE: raw };
  const max = envInt('SORA_FETCH_MAX_CHROME_PROFILE', env);
  if (envError('SORA_FETCH_MAX_CHROME_PROFILE', env)) {
    console.warn(`[http_fetcher] SORA_FETCH_MAX_CHROME_PROFILE=${JSON.stringify(raw?.trim())} is not a 3-digit Chrome major >= ${MIN_CHROME_PROFILE_VERSION}; using ${max}`);
  }
  return max;
}

/** wreq-js が持つ最新の Chrome プロファイル（の設定）。実ブラウザがこれより新しい場合の上限。モジュールの読み込み時に読む。 */
export const MAX_SUPPORTED_CHROME_PROFILE_VERSION = parseMaxChromeProfile(envRaw('SORA_FETCH_MAX_CHROME_PROFILE'));

/** 実際に使う上限。設定が native の持つプロファイルより高いとき、native が持つ最大まで下がる（useNativeChromeProfiles）。 */
let effectiveMaxChromeProfile = MAX_SUPPORTED_CHROME_PROFILE_VERSION;

/** native が持つプロファイルの名前。読み込むまでは undefined（上限までの版が、全部あるとみなす）。 */
let nativeProfiles: readonly string[] | undefined;

/** profiles（wreq-js の getProfiles()）のうち、max 以下で最大の Chrome の版。無ければ undefined。 */
export function highestChromeProfileAtMost(profiles: readonly string[], max: number): number | undefined {
  const majors = profiles.flatMap((p) => {
    const m = /^chrome_(\d+)$/.exec(p);
    return m && Number(m[1]) <= max ? [Number(m[1])] : [];
  });
  return majors.length > 0 ? Math.max(...majors) : undefined;
}

/** major 以下で、native が持つ最大の版。上流のプロファイルには版の抜けがある（154 の次が 157 など）ので、無い版は選ばない。 */
function existingChromeMajor(major: number, profiles: readonly string[] | undefined): number {
  return (profiles && highestChromeProfileAtMost(profiles, major)) ?? major;
}

/** 上限を超える・native が持たない chrome_<版> を、使える版にする（呼び出し側が、native の読み込みの前に決めたプロファイルを直す）。 */
export function withinMaxProfile(browser: BrowserProfile, max: number = effectiveMaxChromeProfile, profiles: readonly string[] | undefined = nativeProfiles): BrowserProfile {
  const m = /^chrome_(\d+)$/.exec(browser);
  return m ? (`chrome_${existingChromeMajor(Math.min(Number(m[1]), max), profiles)}` as BrowserProfile) : browser;
}

/**
 * native が持つプロファイルを覚える。上限の設定が、native の持つプロファイルより高いと、プロファイルの作成が失敗して、静的取得が使えなくなる。
 * そうなる前に、native が持つ最大まで下げて、警告を出す（ブラウザが名乗る版も、同じ上限に従う）。
 */
function useNativeChromeProfiles(profiles: readonly string[]): void {
  nativeProfiles = profiles;
  const highest = highestChromeProfileAtMost(profiles, effectiveMaxChromeProfile);
  if (highest === undefined || highest >= effectiveMaxChromeProfile) return;
  console.warn(`[http_fetcher] wreq-js has no chrome_${effectiveMaxChromeProfile} profile (SORA_FETCH_MAX_CHROME_PROFILE); using chrome_${highest}`);
  effectiveMaxChromeProfile = highest;
}

/** wreq-js の os オプションは既定が 'macos'。ブラウザ経路(Windows)と揃えるため明示指定する。 */
export const EMULATION_OS = 'windows';

/** 両経路で共有する Accept-Language。片方だけ違うと同一Cookieで別設定を名乗ることになる。 */
export const ACCEPT_LANGUAGE = 'ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7';

/**
 * Chrome がヘッダを送る順序と、HTTP/1.1 での表記（HTTP/2 では wreq-js が小文字にする）。Host は先頭。
 * wreq-js は要求ごとに渡したヘッダを先頭へ移すので、Accept-Language や Referer を要求ごとに渡すと Chrome の順序が崩れる。
 * セッションにこの順序を持たせれば、日本語の Accept-Language も、Referer も、本物の位置に入る（tls.peet.ws で確認）。
 */
const CHROME_HEADER_ORDER = [
  'Host', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'Upgrade-Insecure-Requests', 'User-Agent', 'Accept',
  'Sec-Fetch-Site', 'Sec-Fetch-Mode', 'Sec-Fetch-User', 'Sec-Fetch-Dest', 'Referer', 'Accept-Encoding', 'Accept-Language', 'priority',
];

/** 検索結果から来たように見せる Referer。 */
const GOOGLE_REFERER = 'https://www.google.com/';

/**
 * ページ取得の 1 回目に付ける、検索経由の閲覧のヘッダ（Referer と、それに合う Sec-Fetch-Site: cross-site）。
 * 付けないのは、SORA_FETCH_DEFAULT_REFERER=off のとき、呼び出し側が Referer を指定したとき、資格情報を運ぶとき。
 * 有料記事の「Google 経由は無料」を装う形にもなり、アクセス解析には検索流入として数えられるので、切れる口を残す。
 * 汎用の fetchWithSafeRedirects は robots.txt・sitemap・画像・JSON API にも使われる（他サイトの Referer を弾くサイトがある）ので、
 * ここでは付けず、呼び出し側（scrapeUrl のページ取得）が使う。
 */
export function defaultReferrerHeaders(headers?: Record<string, string>, cookies?: Array<unknown>): Record<string, string> {
  if (!envBool('SORA_FETCH_DEFAULT_REFERER')) return {};
  if (hasSensitiveRequestCredentials({ headers, cookies })) return {};
  if (Object.keys(headers ?? {}).some((k) => k.toLowerCase() === 'referer')) return {};
  return { Referer: GOOGLE_REFERER, 'Sec-Fetch-Site': 'cross-site' };
}

/**
 * 実行環境の Chromium のバージョンに最も近い wreq プロファイルを選ぶ。
 * ブラウザ経路は buildUserAgentFromDefault で実バージョンを名乗るため、
 * 静的fetch側も同じバージョンに揃えないと同一Cookieでバージョンが飛ぶ。
 */
export function pickBrowserProfile(): BrowserProfile {
  return `chrome_${profileMajorFor(getChromiumMajorVersion())}` as BrowserProfile;
}

/**
 * 実際の Chromium のメジャーバージョンに最も近い、wreq のプロファイルのバージョン（136 から上限まで）。分からなければ上限。
 * 上限より新しい実ブラウザは上限に、native にその版が無ければ、それ以下で最大の版になる。
 */
export function profileMajorFor(actual: number | undefined, max: number = effectiveMaxChromeProfile, profiles: readonly string[] | undefined = nativeProfiles): number {
  return existingChromeMajor(actual ? Math.min(Math.max(actual, MIN_CHROME_PROFILE_VERSION), max) : max, profiles);
}

/**
 * 静的fetch用プロキシURLをサーバー側の環境変数から選択する（SORA_PROXY_LIST の正しい URL から無作為に。無ければ getProxyConfig）。
 */
export function pickProxyUrl(): string | undefined {
  const candidates = envList('SORA_PROXY_LIST');
  if (candidates.length > 0) return candidates[Math.floor(Math.random() * candidates.length)];
  return getProxyConfig().proxyServer;
}

// ==========================================
// 3. 静的fetch用 wreq-js セッションプール
// ==========================================
const HTTP_SESSION_TTL_MS = 5 * 60 * 1000; // 非アクティブ5分でクローズ
const MAX_HTTP_SESSIONS = 50; // 同時保持上限
/**
 * 1 つの池のセッションが覚える、ホストだけの Cookie を出したホストの数（最初のホストのほか）と、閉じるときに Cookie を書く行（ホスト）の数（同じ）。
 * 覚えの字数（名前・Path・値・ホスト）の上限。どちらも、超えた分は覚えず、どの行にも保存しない（出していないホストの行に入れない）。
 * 閉じる手間は、ジャーの Cookie の数 ×（この数 + 1）と、この数 + 1 回の行の書き込みまで
 */
const COOKIE_SETTER_HOSTS_MAX = 16;
const COOKIE_SETTER_CHARS_MAX = 64 * 1024;
/**
 * 1 つの池のセッションが受けてよい Set-Cookie の行の数と字数（行と受けたホストの字。作ってからの合計で、付け直し・消す行も数える）。
 * 超えたセッションでは、どの取得も次の段を送らない（countReceivedCookies）。送っている要求が終わったら、変わった Cookie を保存して閉じ（endHop）、
 * 続きの段は、そのあとに保存から戻して作る池のセッションで送る（その取得が受けた Cookie も入れる。acquireHttpSession）。
 * ジャーの Cookie は、保存から戻した分（1 行の上限 savedStateMaxBytes まで）と、受けた分（この上限と、超えたときに送っていた要求の応答。
 * SESSION_FETCHES_IN_FLIGHT_MAX 本まで、超えた応答も含む）と、ほかのセッションから持ち込んだ分（この上限と同じ行・字数まで）まで。
 * 1 つの応答は、HTTP/1.1 では 100 行未満、HTTP/2 では、ヘッダーの合計が
 * 256KiB（Chrome の SETTINGS_MAX_HEADER_LIST_SIZE。1 行に 42 字を足して数える）までなので、約 6,000 行まで入ることがある。
 * Chrome は 1 サイトに約 180 個・全体で約 3,000 個まで持つ。付け直しも数えるので、行の数は 1 サイトの数の約 5 倍にした
 */
export const SESSION_SET_COOKIE_LINES_MAX = 1000;
export const SESSION_SET_COOKIE_CHARS_MAX = 128 * 1024;
/**
 * 1 つの池のセッションで、同時に送る要求（転送の各段）の数。超えた段は、送っている要求の応答（ヘッダー）が来るまで待つ。
 * 応答の Cookie は、待たずにジャーに入るので、上限を超えたあとに入る応答を、この数までにする（同時の取得の数によらない）
 */
export const SESSION_FETCHES_IN_FLIGHT_MAX = 4;

interface PooledHttpSession {
  session: UniversalHttpSession;
  domain: string;
  tenantId: string;
  /** プール内のキー。タイマーや退避から自分自身を特定するために持つ */
  key: string;
  /**
   * 資格情報付きリクエスト専用セッションの分離キー。通常（資格情報なし）のセッションは undefined。
   * 資格情報で得た Set-Cookie が、資格情報なしのリクエストへ流れないようにジャーを分ける。
   */
  scope?: string;
  /** 平文の http の要求用のセッション（https と別の池のキー。secure の保存した Cookie を戻していない） */
  plainHttp: boolean;
  /** 作ったときに、保存からジャーに戻した Cookie（row）と、そのジャーでの鍵（名前と Path。jarKey）。閉じるときに、ジャーから消えたものを行から消す */
  restored: Array<{ jarKey: string; row: PersistedCookie }>;
  /** 戻した直後のジャーの Cookie（JSON）。閉じるときに、これと違うもの（サーバーが出した・付け直したもの）だけを、行に書く */
  restoredJar: ReadonlySet<string>;
  /**
   * 応答の Set-Cookie で、Cookie を出した（消した）ホスト（転送の各段も。rememberCookieSetters）。名前と Path（cookieKey）→ ホスト（小文字）→ 値（消したものは null）。
   * 閉じるときに、domain の無い Cookie（wreq-js のホストだけの Cookie）を、これで引いて、出したホストの行に入れる（転送先が出した Cookie を、最初のホストの行に入れない）
   */
  setters: Map<string, Map<string, string | null>>;
  /** setters に入れたホスト（最初のホストを除く。COOKIE_SETTER_HOSTS_MAX まで）と、字数（COOKIE_SETTER_CHARS_MAX まで） */
  setterHosts: Set<string>;
  setterChars: number;
  /** 受けた Set-Cookie の行の数と字数（作ってからの合計。SESSION_SET_COOKIE_LINES_MAX・SESSION_SET_COOKIE_CHARS_MAX を超えたら、次の段を送らない） */
  receivedLines: number;
  receivedChars: number;
  /** 上限を超えたセッションから替えてきた取得が、持ち込んだ Cookie の行の数と字数（acquireHttpSession。受けた行には数えず、同じ上限まで） */
  carriedLines: number;
  carriedChars: number;
  /** 保存から Cookie を戻したか、応答で Set-Cookie を受けたか（取得を始めるときに、ジャーを写さずに、tenant の状態を使ったかを決める） */
  hasCookies: boolean;
  lastUsed: number;
  /** いまこのセッションを使っている取得の数（acquireHttpSession）。1 以上のものは、池の上限でも、期限でも閉じない */
  inUse: number;
  /** いま送っている要求の数（応答のヘッダーを受けるか、失敗するまで。SESSION_FETCHES_IN_FLIGHT_MAX まで） */
  inFlight: number;
  /** 受けた Set-Cookie が上限を超えた（どの取得も、次の段をこのセッションで送らない。送っている要求が無くなったら閉じる。それまで池に残し、数に入れる） */
  overCap: boolean;
  /** 要求の枠が空いた・上限を超えた・閉じたことを、待っている取得に知らせる（起きた側が確かめ直す。wakeHttpSessionWaiters） */
  changed: { promise: Promise<void>; resolve: () => void };
  /** 閉じた（closePooledHttpSession を 2 回目に呼んでも、何もしない） */
  closed: boolean;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Tenant-scoped session key (RFC P1-SEC-02). Default tenant preserves single-user behavior.
 * scope は資格情報付きリクエスト用の分離キー。指定時は通常セッションと別のキーになる。
 */
export function sessionKey(tenantId: string, hostname: string, scope?: string): string {
  const base = `${tenantId || 'legacy'}:${hostname.toLowerCase()}`;
  return scope ? `${base}#${scope}` : base;
}

/**
 * 資格情報（Cookie・認証系ヘッダー）の組から、セッション分離キーを作る。
 * 資格情報そのものはキーに残さずハッシュにする。資格情報が無ければ undefined（通常セッションを使う）。
 */
export function credentialScopeFor(
  headers?: Record<string, string>,
  cookies?: Array<{ name: string; value: string }>,
): string | undefined {
  if (!hasSensitiveRequestCredentials({ headers, cookies })) return undefined;
  const parts: string[] = [];
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (isSensitiveHeaderName(k)) parts.push(`h:${k.toLowerCase()}=${v}`);
  }
  for (const c of cookies ?? []) parts.push(`c:${c.name}=${c.value}`);
  parts.sort();
  return 'cred-' + createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16);
}

/** 代わりのセッションのジャーの Cookie（ホストだけのもの。domain は受けたホスト） */
type NativeCookie = Required<Pick<PersistedCookie, 'name' | 'value' | 'domain' | 'path' | 'secure' | 'httpOnly'>> & Pick<PersistedCookie, 'sameSite' | 'expiresAtMs'>;

/** Path の無い Cookie の Path（要求のパスの親。RFC 6265 5.1.4）。wreq-js の setCookie も、渡した URL のパスから、これで Path を決める */
function defaultCookiePath(pathname: string): string {
  return pathname.slice(0, pathname.lastIndexOf('/')) || '/';
}

/** 同じ Cookie かを見分ける鍵（名前と Path。ホストは、行ごとに分かれている） */
function cookieKey(cookie: { name: string; path?: string }): string {
  return `${cookie.name}\n${cookie.path || '/'}`;
}

/** 保存した Cookie をジャーに戻す URL（setCookie は、URL のパスの親を Path にするので、保存した Path の下の URL にする。ホストだけの Cookie になる） */
function restoreUrlFor(cookie: PersistedCookie, host: string): string {
  const url = new URL(`https://${(cookie.domain || host).replace(/^\.+/, '')}/`);
  if (cookie.path?.startsWith('/') && cookie.path !== '/') url.pathname = `${cookie.path}/`;
  return url.href;
}

/**
 * Set-Cookie を、受けた URL のホストだけの Cookie にする（Domain の属性は使わない。公開の接尾辞〔co.jp など〕を確かめられないので、別のサイトへ送らない）。
 * Path が無ければ要求のパスの親（RFC 6265 5.1.4）。Secure と __Secure-・__Host- は https で受けたものだけ、__Host- は Domain なし・Path=/ だけ。受けないものは undefined
 */
function parseSetCookie(header: string, url: URL): NativeCookie | undefined {
  const [pair, ...attrs] = header.split(';');
  const eq = pair.indexOf('=');
  const name = eq < 0 ? '' : pair.slice(0, eq).trim();
  if (!name) return undefined;
  const c: NativeCookie = { name, value: pair.slice(eq + 1).trim(), domain: url.hostname.toLowerCase(), path: defaultCookiePath(url.pathname), secure: false, httpOnly: false };
  let maxAge: number | undefined;
  let hasDomain = false;
  for (const attr of attrs) {
    const i = attr.indexOf('=');
    const key = (i < 0 ? attr : attr.slice(0, i)).trim().toLowerCase();
    const value = i < 0 ? '' : attr.slice(i + 1).trim();
    if (key === 'secure') c.secure = true;
    else if (key === 'httponly') c.httpOnly = true;
    else if (key === 'domain') hasDomain = value !== '';
    else if (key === 'path' && value.startsWith('/')) c.path = value;
    else if (key === 'samesite' && /^(lax|strict|none)$/i.test(value)) c.sameSite = value.toLowerCase() as NativeCookie['sameSite'];
    else if (key === 'max-age' && /^-?\d+$/.test(value)) maxAge = Number(value);
    else if (key === 'expires' && maxAge === undefined && !Number.isNaN(Date.parse(value))) c.expiresAtMs = Date.parse(value);
  }
  if (maxAge !== undefined) c.expiresAtMs = Date.now() + maxAge * 1000;
  if (needsHttps(c) && (!c.secure || url.protocol !== 'https:')) return undefined;
  if (/^__host-/i.test(name) && (hasDomain || c.path !== '/')) return undefined;
  return c;
}

/**
 * wreq-js を読めないときの、標準の fetch の代わりのセッション。ジャーは、wreq-js の経路と同じく、secure・path・期限に従って送る（cookieAppliesTo）。
 * Cookie は受けたホストだけに送り、別のホストへの転送には付けない。
 * 通すプロキシと信頼する root も、wreq-js の経路と同じものに従う。標準の fetch で守れないもの（SOCKS のプロキシ・SORA_FETCH_TRUST_STORE の root）は、
 * 直接つないだり、ほかの root で検証したりせず、取得を断る
 */
export class NativeFetchSession implements UniversalHttpSession {
  /** ホスト → 名前・Path → Cookie（受けるたびに全体をたどらない。要求には、そのホストの分だけを見る） */
  private cookies = new Map<string, Map<string, NativeCookie>>();

  /**
   * proxyUrl: 通すプロキシ（出口のゲートウェイの、利用者の印を付けた URL〔egressProxyUrlFor〕か、運用者のプロキシ。作る側が渡す。
   * 渡さずにゲートウェイを使うときは、印なしのゲートウェイ）。trustStore: SORA_FETCH_TRUST_STORE（設定があれば https を断る）
   */
  constructor(private readonly proxyUrl?: string, private readonly trustStore?: TrustStoreMode) {}

  private static domainOf(urlOrDomain?: string | URL): string {
    try {
      if (!urlOrDomain) return '';
      const s = String(urlOrDomain);
      const host = s.includes('://') ? new URL(s).hostname : s.split('/')[0].split(':')[0];
      return host.toLowerCase();
    } catch {
      return '';
    }
  }

  /** 同じ名前・ホスト・パスの Cookie を置き換える。期限の過ぎたもの（Max-Age=0 など）は、消すだけ */
  private store(cookie: NativeCookie): void {
    const host = this.cookies.get(cookie.domain) ?? new Map<string, NativeCookie>();
    host.delete(cookieKey(cookie));
    if (cookie.expiresAtMs === undefined || cookie.expiresAtMs > Date.now()) host.set(cookieKey(cookie), cookie);
    if (host.size > 0) this.cookies.set(cookie.domain, host);
    else this.cookies.delete(cookie.domain);
  }

  /** 保存した Cookie を戻す（wreq-js の setCookie と同じく、属性なしのホストだけの Cookie。Path は、URL のパスの親） */
  setCookie(name: string, value: string, urlOrDomain?: string | URL) {
    const domain = NativeFetchSession.domainOf(urlOrDomain);
    const s = String(urlOrDomain ?? '');
    const path = s.includes('://') && URL.canParse(s) ? defaultCookiePath(new URL(s).pathname) : '/';
    if (domain) this.store({ name, value, domain, path, secure: false, httpOnly: false });
  }

  getAllCookies() {
    const now = Date.now();
    return [...this.cookies.values()].flatMap((host) => [...host.values()]).filter((c) => c.expiresAtMs === undefined || c.expiresAtMs > now).map((c) => ({ ...c }));
  }

  async close() {
    this.cookies.clear();
  }

  async fetch(url: string, init: any = {}) {
    const headers = new Headers(init.headers || {});
    if (!headers.has('User-Agent') && !headers.has('user-agent')) {
      headers.set('User-Agent', getFallbackUserAgent());
    }
    // wreq-js のセッションは emulation に持つ。要求ごとに渡すと Chrome の順序が崩れるので、こちらだけが既定を足す
    if (!headers.has('Accept-Language')) headers.set('Accept-Language', ACCEPT_LANGUAGE);
    const target = new URL(url);
    if (this.trustStore && target.protocol === 'https:') {
      throw new Error(`wreq-js を読めないため、SORA_FETCH_TRUST_STORE（${this.trustStore}）の root で https の証明書を確かめられません。取得しません`);
    }
    // ジャー全体を写さず、このホストの Cookie だけを見る
    const now = Date.now();
    const cookieStr = [...(this.cookies.get(target.hostname.toLowerCase())?.values() ?? [])]
      .filter((c) => (c.expiresAtMs === undefined || c.expiresAtMs > now) && cookieAppliesTo(c, target)).map((c) => `${c.name}=${c.value}`).join('; ');
    if (cookieStr && !headers.has('Cookie')) headers.set('Cookie', cookieStr);
    // 運用者のプロキシと出口のゲートウェイも通す（wreq が使えないときの代わりが、プロキシ・ゲートウェイを迂回する穴にならないように）
    const proxy = this.proxyUrl ?? (isEgressGatewayEnabled() ? (await getEgressGateway()).url : undefined);
    if (proxy && /^socks/i.test(proxy)) throw new Error('wreq-js を読めないため、SOCKS のプロキシを使えません（標準の fetch は http・https のプロキシだけ）。直接はつながず、取得しません');
    const res = await fetch(url, {
      ...init,
      headers,
      ...(proxy ? { proxy } : {}),
    });

    // Set-Cookie ヘッダーの収集 (response origin scope only)
    for (const sc of (res.headers as any).getSetCookie?.() || []) {
      const cookie = parseSetCookie(sc, target);
      if (cookie) this.store(cookie);
    }

    return res;
  }
}

const httpSessionPool = new Map<string, PooledHttpSession>();
/** 作成の途中のセッション（キーごと。作る利用者も）。同じキーの最初の取得が同時に来ても、作るのは 1 つ */
const httpSessionCreating = new Map<string, { tenantId: string; created: Promise<UniversalHttpSession> }>();

function refreshHttpSessionTimer(pooled: PooledHttpSession): void {
  clearTimeout(pooled.timer);
  pooled.lastUsed = Date.now();
  pooled.timer = setTimeout(() => {
    // 使っている最中なら閉じない（使い終えたときに、数え直す）
    if (pooled.inUse === 0) void closePooledHttpSession(pooled);
  }, HTTP_SESSION_TTL_MS);
  if (pooled.timer.unref) pooled.timer.unref();
}

function newHttpSessionSignal(): PooledHttpSession['changed'] {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** 待っている取得を起こす（要求の枠が空いた・上限を超えた・閉じた） */
function wakeHttpSessionWaiters(pooled: PooledHttpSession): void {
  const { resolve } = pooled.changed;
  pooled.changed = newHttpSessionSignal();
  resolve();
}

/** 次の知らせ（wakeHttpSessionWaiters）まで待つ。取得の信号が止まったら、その理由で失敗する（時間切れは TimeoutError。REST では 408） */
async function waitForHttpSessionChange(pooled: PooledHttpSession, signal?: AbortSignal): Promise<void> {
  if (!signal) return pooled.changed.promise;
  signal.throwIfAborted();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([pooled.changed.promise, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** 上限を超えた印を付ける（次の段を送らない）。送っている要求が無ければ、すぐ保存して閉じる（あれば、最後の要求が終わったときに endHop で閉じる） */
function markOverCap(pooled: PooledHttpSession): void {
  pooled.overCap = true;
  if (pooled.inFlight === 0) void closePooledHttpSession(pooled);
  else wakeHttpSessionWaiters(pooled);
}

/** 送った要求が終わった（応答のヘッダーを受けたか、失敗した）。上限を超えたセッションは、送っている要求が無くなったら閉じる（保存してから、待っている取得を起こす） */
function endHop(pooled: PooledHttpSession): void {
  pooled.inFlight--;
  if (pooled.overCap && pooled.inFlight === 0) void closePooledHttpSession(pooled);
  else wakeHttpSessionWaiters(pooled);
}

/**
 * 新しいセッションを作れないときの例外（REST では 429）。数え方は、出口のゲートウェイの接続の上限と同じ。
 * perTenant: 1 人の利用者の分（割合）が、すべて使っている最中のとき
 */
function httpSessionPoolBusyError(perTenant?: number): ResourceBusyError {
  incrementSecurityCounter('sora_egress_busy_connection_limit_total');
  return new ResourceBusyError(
    perTenant === undefined
      ? `静的な取得のセッションが、全体の上限（${MAX_HTTP_SESSIONS} 個）に達していて、すべて使っている最中です。実行中の取得が終わってから、もう一度試してください`
      : `この利用者の静的な取得のセッションが、上限（${perTenant} 個）に達していて、すべて使っている最中です。実行中の取得が終わってから、もう一度試してください`,
    'connection_limit', 5, 'egress');
}

/** 1 人の利用者が池に持てるセッションの数（全体 × 割合。切り捨て、最低 1。割合が 100%〔standard〕なら全体と同じ） */
function httpSessionTenantCap(): number {
  return Math.max(1, Math.floor((MAX_HTTP_SESSIONS * limits().staticSessionTenantSharePercent) / 100));
}

/** 使っていないセッション（match に合うもの）のうち、一番長く使われていないもの */
function oldestIdleHttpSession(match: (p: PooledHttpSession) => boolean): PooledHttpSession | null {
  let oldest: PooledHttpSession | null = null;
  for (const p of httpSessionPool.values()) {
    if (p.inUse === 0 && match(p) && (!oldest || p.lastUsed < oldest.lastUsed)) oldest = p;
  }
  return oldest;
}

/**
 * 新しいセッションの空きを作る（Cookie は保存して閉じる）。使っている最中のセッション（ほかの利用者の転送の途中のものも）は閉じない。
 * まず、1 人の上限が全体より小さいとき（strict）、その利用者の分（池＋作成の途中）が上限なら、その利用者の、使っていないもののうち一番古いものを閉じる。
 * 全部が使っている最中なら断る（ほかの利用者の分は使わせない。MCP のセッション・ブラウザセッションの登録簿と同じ）。
 * 次に、全体が上限なら、使っていないもののうち一番古いものを閉じる。全部が使っている最中なら、閉じずに断る。
 * 作成の途中のものは、作ろうとしているこのキー（key）を除いて数える（自分の割合のために閉じるのを待つ間に、getOrCreateHttpSession が、このキーを作成の途中に入れる。
 * 数えると、空けた枠を使わずに断ったり、ほかの利用者の使っていないものまで閉じたりする）
 */
async function evictOldestHttpSessionIfNeeded(tenantId: string, key: string): Promise<void> {
  const perTenant = httpSessionTenantCap();
  if (perTenant < MAX_HTTP_SESSIONS) {
    // 作成の途中のものも数える（同時に作ると、全員が「まだ空きがある」と読んで、上限を超える）
    let own = 0;
    for (const p of httpSessionPool.values()) if (p.tenantId === tenantId) own++;
    for (const [k, c] of httpSessionCreating) if (k !== key && c.tenantId === tenantId) own++;
    if (own >= perTenant) {
      const oldest = oldestIdleHttpSession((p) => p.tenantId === tenantId);
      if (!oldest) throw httpSessionPoolBusyError(perTenant);
      await closePooledHttpSession(oldest);
    }
  }
  const creatingOthers = httpSessionCreating.size - (httpSessionCreating.has(key) ? 1 : 0);
  if (httpSessionPool.size + creatingOthers < MAX_HTTP_SESSIONS) return;
  const oldest = oldestIdleHttpSession(() => true);
  if (!oldest) throw httpSessionPoolBusyError();
  await closePooledHttpSession(oldest);
}

/**
 * プール内のセッションを閉じて除去する。通常セッションは Cookie を永続化する（bot 対策の通過状態の再利用）。
 * 資格情報付きリクエスト専用セッション（scope あり）は、ログイン状態を含み得るので永続化しない。
 */
async function closePooledHttpSession(pooled: PooledHttpSession): Promise<void> {
  clearTimeout(pooled.timer);
  if (pooled.closed) return;
  pooled.closed = true;
  // 同じキーに別のセッションが入り直していたら、そちらは触らない
  if (httpSessionPool.get(pooled.key) === pooled) httpSessionPool.delete(pooled.key);
  if (!pooled.scope) {
    try {
      // このセッションが変えたもの（サイトが出した・付け直した・消した Cookie）だけを、いまの行に重ねて保存する。戻したまま変わっていない Cookie は書かない
      // （ジャーには secure・期限などを戻せないので、写しで書くと属性が外れる。http と https の別のセッションやブラウザが、同じ行に書いた新しい値も、古い写しで上書きしない）
      const own = pooled.domain.toLowerCase();
      // 戻したまま変わっていない Cookie（unchanged）は、最初のホストのもの
      const jar = pooled.session.getAllCookies().map((c) => ({ c, unchanged: pooled.restoredJar.has(JSON.stringify(c)) }));
      // domain の無い Cookie（wreq-js のホストだけの Cookie）は、応答で、その名前・Path・値を出したホストのもの（setters を引くだけ。転送先が出した Cookie を、
      // 最初のホストの行に入れない。同じ名前で Path の違うものも分ける）。どのホストが出したか分からないもの（覚えの上限を超えたなど）は、どの行にも入れない
      const hostsOf = (c: { name: string; value: string; domain?: string; path?: string }, unchanged: boolean): string[] => {
        if (c.domain) return [c.domain];
        const hosts = [...(pooled.setters.get(cookieKey(c)) ?? [])].flatMap(([host, value]) => (value === c.value ? [host] : []));
        return unchanged && !hosts.includes(own) ? [...hosts, own] : hosts;
      };
      const inJar = new Set(jar.filter(({ c, unchanged }) => c.domain || hostsOf(c, unchanged).includes(own)).map(({ c }) => cookieKey(c)));
      const changes = new Map<string, Map<string, PersistedCookie | null>>();
      const change = (domain: string, cookie: PersistedCookie, keep: boolean) => {
        const d = domain.toLowerCase();
        // 書く行（ホスト）は、最初のホストのほか COOKIE_SETTER_HOSTS_MAX まで（Domain の属性つきの Cookie のホストも数える）
        if (!changes.has(d)) {
          if (d !== own && changes.size - (changes.has(own) ? 1 : 0) >= COOKIE_SETTER_HOSTS_MAX) return;
          changes.set(d, new Map());
        }
        changes.get(d)!.set(cookieKey(cookie), keep ? cookie : null);
      };
      // 戻した行は、変わっていなくても保存し直す（保存した時刻を新しくする。使っている行が、期限で消えない）
      if (pooled.restored.length > 0) changes.set(own, new Map());
      for (const { jarKey, row } of pooled.restored) if (!inJar.has(jarKey)) change(row.domain || pooled.domain, row, false);
      for (const { c, unchanged } of jar) if (!unchanged) for (const host of hostsOf(c, false)) change(host, c as PersistedCookie, true);
      for (const [d, list] of changes) {
        const row = new Map((dbGetTenantCookies(pooled.tenantId, d) ?? []).map((c) => [cookieKey(c), c]));
        for (const [key, cookie] of list) {
          if (cookie) row.set(key, cookie);
          else row.delete(key);
        }
        dbSaveTenantCookies(pooled.tenantId, d, [...row.values()]);
      }
    } catch {}
  }
  // 保存のあと（上限を超えたセッションの続きの段は、保存から戻した新しいセッションで送る）
  wakeHttpSessionWaiters(pooled);
  try {
    await pooled.session.close();
  } catch {}
}

/**
 * 池のセッションごとの大きさ（試験と確認用）: 数の欄はその値、Map・Set・配列の欄は項目の数、session はジャーの Cookie の数、
 * 'session chars' はジャーの Cookie の名前と値の字数。ジャーを写すので、取得の道では呼ばない
 */
export function httpSessionSizes(): Array<Record<string, number>> {
  return [...httpSessionPool.values()].map((pooled) => {
    const sizes: Record<string, number> = {};
    for (const [field, value] of Object.entries(pooled)) {
      if (typeof value === 'number') sizes[field] = value;
      else if (value instanceof Map || value instanceof Set) sizes[field] = value.size;
      else if (Array.isArray(value)) sizes[field] = value.length;
    }
    const jar = pooled.session.getAllCookies();
    sizes.session = jar.length;
    sizes['session chars'] = jar.reduce((n, c) => n + c.name.length + c.value.length, 0);
    return sizes;
  });
}

/** セッション（https と平文の http の両方）をクローズし、Cookieを永続化してからプールから除去する（scope は資格情報付き専用セッション用） */
export async function closeHttpSession(domain: string, tenantId = 'legacy', scope?: string): Promise<void> {
  const key = sessionKey(tenantId, domain, scope);
  for (const pooled of [httpSessionPool.get(key), httpSessionPool.get(`${key}${PLAIN_HTTP_KEY}`)]) {
    if (pooled) await closePooledHttpSession(pooled);
  }
}

/** 平文の http の要求用のセッションの、池のキーの後ろに付ける印（ホスト名には | を使えない） */
const PLAIN_HTTP_KEY = '|http';

/** 池のキー（scope のセッションは、http と https を分けない） */
function poolKeyFor(tenantId: string, domain: string, scope: string | undefined, plainHttp: boolean): string {
  return `${sessionKey(tenantId, domain, scope)}${plainHttp && !scope ? PLAIN_HTTP_KEY : ''}`;
}

/** 新しいセッションを作る（wreq が使えなければ、標準の fetch で代える）。プールには入れない */
async function createHttpSession(browser: BrowserProfile, proxyUrl?: string): Promise<UniversalHttpSession> {
  const mod = await getWreqModule();
  const trustStore = parseTrustStoreMode(envRaw('SORA_FETCH_TRUST_STORE'));
  // proxyUrl は、取得の側（followSafeRedirects）が決めたもの（利用者の印つきのゲートウェイの URL か、運用者のプロキシ）。代わりのセッションも同じものを通る
  if (!mod) return new NativeFetchSession(proxyUrl, trustStore);
  return mod.createSession({
    browser: withinMaxProfile(browser),
    os: EMULATION_OS,
    emulation: { headers: { 'accept-language': ACCEPT_LANGUAGE }, origHeaders: CHROME_HEADER_ORDER },
    ...(trustStore ? { trustStore } : {}),
    ...(proxyUrl ? { proxy: proxyUrl } : {}),
  });
}

/**
 * ドメインに対応するセッションをプールから取得、無ければ作成（保存済みCookieを復元）。
 * scope を渡すと資格情報付きリクエスト専用の分離セッションになり、保存済み Cookie は復元せず、終了時も永続化しない。
 * plainHttp（平文の http の要求）は、https と別のセッションで、保存済みの secure の Cookie を戻さない（scope のセッションは分けない。保存済み Cookie を戻さないので）。
 * 同じキーの取得が同時に来ても、作るのは 1 つ（全員が同じセッションを受ける）。
 */
export async function getOrCreateHttpSession(
  domain: string,
  browser: BrowserProfile,
  proxyUrl?: string,
  tenantId = 'legacy',
  scope?: string,
  plainHttp = false,
): Promise<UniversalHttpSession> {
  const split = plainHttp && !scope;
  const key = poolKeyFor(tenantId, domain, scope, plainHttp);
  for (let existing = httpSessionPool.get(key); existing; existing = httpSessionPool.get(key)) {
    if (!existing.overCap) {
      refreshHttpSessionTimer(existing);
      return existing.session;
    }
    // 上限を超えたセッションは、送っている要求が終わって閉じる（変わった Cookie を保存する）のを待ってから、新しいものを作る（保存から戻すので、続きの段にも送れる）
    await waitForHttpSessionChange(existing);
  }

  // 同じキーの作成が途中なら、それを待つ（2 つ作ると、片方は池に入らず、そのセッションに付いた Cookie が取り残される）
  const creating = httpSessionCreating.get(key);
  if (creating) return creating.created;
  const created = createPooledHttpSession(key, domain, browser, proxyUrl, tenantId, scope, split);
  httpSessionCreating.set(key, { tenantId, created });
  try {
    return await created;
  } finally {
    httpSessionCreating.delete(key);
  }
}

/**
 * 応答の Set-Cookie から、Cookie を出した（消した）ホストを覚える（閉じるときに closePooledHttpSession が引く）。Cookie の形は、代わりのセッションと同じ読み方（parseSetCookie）。
 * 新しいホストは COOKIE_SETTER_HOSTS_MAX まで、字数は COOKIE_SETTER_CHARS_MAX まで。超えた分は覚えず、前の値の覚えも外す（古い値で、出していないホストの行に入れない）
 */
function rememberCookieSetters(pooled: PooledHttpSession, url: string, setCookies: readonly string[]): void {
  const target = new URL(url);
  const host = target.hostname.toLowerCase();
  const own = host === pooled.domain.toLowerCase();
  for (const line of setCookies) {
    const cookie = parseSetCookie(line, target);
    if (!cookie) continue;
    const key = cookieKey(cookie);
    const value = cookie.expiresAtMs !== undefined && cookie.expiresAtMs <= Date.now() ? null : cookie.value;
    const byHost = pooled.setters.get(key) ?? new Map<string, string | null>();
    const size = (v: string | null | undefined) => (v === undefined ? 0 : key.length + host.length + (v?.length ?? 0));
    const before = byHost.get(host);
    const chars = pooled.setterChars - size(before) + size(value);
    if (chars > COOKIE_SETTER_CHARS_MAX || (!own && !pooled.setterHosts.has(host) && pooled.setterHosts.size >= COOKIE_SETTER_HOSTS_MAX)) {
      if (byHost.delete(host)) pooled.setterChars -= size(before);
      continue;
    }
    byHost.set(host, value);
    pooled.setters.set(key, byHost);
    pooled.setterChars = chars;
    if (!own) pooled.setterHosts.add(host);
  }
}

/** Set-Cookie の行の字数（行と受けたホストの字。上限の字数の数え方） */
function setCookieChars(url: string, setCookies: readonly string[]): number {
  const hostChars = new URL(url).hostname.length;
  let chars = 0;
  for (const line of setCookies) chars += line.length + hostChars;
  return chars;
}

/**
 * 応答の Set-Cookie の行を数える（行の数と、行と受けたホストの字数。ジャーの Cookie は、どれも 1 つの行から作られ、その字とホストより大きくならない）。
 * 上限（SESSION_SET_COOKIE_LINES_MAX・SESSION_SET_COOKIE_CHARS_MAX）を超えたら、どの取得も次の段をこのセッションで送らない（overCap。閉じるのは、
 * 送っている要求が無くなったときの endHop）。手間は行の数に比例するだけ（ジャーを写さない）
 */
function countReceivedCookies(pooled: PooledHttpSession, url: string, setCookies: readonly string[]): void {
  if (setCookies.length === 0) return;
  pooled.hasCookies = true;
  pooled.receivedLines += setCookies.length;
  pooled.receivedChars += setCookieChars(url, setCookies);
  if (pooled.overCap || (pooled.receivedLines <= SESSION_SET_COOKIE_LINES_MAX && pooled.receivedChars <= SESSION_SET_COOKIE_CHARS_MAX)) return;
  markOverCap(pooled);
}

/**
 * 池のセッションを、使っている印を付けて受け取る（release で外す。外すまで、池の上限でも期限でも閉じない）。
 * 受け取ってから印を付けるまでの間に、ほかの取得の追い出しで閉じられていたら、取り直す（続けば、池が使っている最中のもので埋まっているので断る）。
 * 渡すのは、要求だけ（閉じるのは池だけ）。hadCookies は、受け取ったときに、保存から戻した Cookie か、前に受けた Cookie を持っていたか。
 * 要求（転送の各段）は、1 つのセッションで同時に SESSION_FETCHES_IN_FLIGHT_MAX 本まで送り、超えた段は空くのを待つ。
 * 受けた Set-Cookie が上限を超えたセッションでは、次の段を送らず、超えたセッションが閉じて（保存して）から作る池のセッションに替え、
 * この取得が受けた Cookie（新しいものから、上限の行・字数まで）を入れてから送る（転送の続きの段で、その Cookie を送れるように）。
 * 替えた先の持ち込みの上限に入りきらなければ、そのセッションにも上限を超えた印を付けて、さらに次へ替える
 */
async function acquireHttpSession(domain: string, browser: BrowserProfile, proxyUrl: string | undefined, tenantId: string, scope: string | undefined, plainHttp: boolean): Promise<{ session: Pick<UniversalHttpSession, 'fetch'>; hadCookies: boolean; release: () => void }> {
  const key = poolKeyFor(tenantId, domain, scope, plainHttp);
  const take = async (): Promise<PooledHttpSession> => {
    for (let missing = 0; missing < 3;) {
      await getOrCreateHttpSession(domain, browser, proxyUrl, tenantId, scope, plainHttp);
      const pooled = httpSessionPool.get(key);
      if (!pooled) { missing++; continue; }
      // 間に、ほかの取得が上限を超えた印を付けた（数えない。次の getOrCreateHttpSession が、閉じるのを待ってから作る）
      if (pooled.overCap) continue;
      pooled.inUse++;
      return pooled;
    }
    throw httpSessionPoolBusyError();
  };
  const unuse = (pooled: PooledHttpSession) => {
    pooled.inUse--;
    if (httpSessionPool.get(key) === pooled && !pooled.overCap) refreshHttpSessionTimer(pooled);
  };
  let current = await take();
  const hadCookies = current.hasCookies;
  // この取得が受けた Set-Cookie（応答ごと。新しいものから、上限の行・字数まで残す。応答 1 つは、上限を超えても残す）
  const own: Array<{ url: string; lines: readonly string[]; chars: number }> = [];
  let ownLines = 0;
  let ownChars = 0;
  const remember = (url: string, setCookies: readonly string[]) => {
    if (setCookies.length === 0) return;
    const chars = setCookieChars(url, setCookies);
    own.push({ url, lines: setCookies, chars });
    ownLines += setCookies.length;
    ownChars += chars;
    while (own.length > 1 && (ownLines > SESSION_SET_COOKIE_LINES_MAX || ownChars > SESSION_SET_COOKIE_CHARS_MAX)) {
      const dropped = own.shift()!;
      ownLines -= dropped.lines.length;
      ownChars -= dropped.chars;
    }
  };
  // 選んだ Cookie を、替えた先のセッションに入れ、出したホストを覚える（閉じるときに、その行に保存する）
  const replay = (next: PooledHttpSession, picked: Map<string, { url: string; line: string; cookie: NativeCookie }>) => {
    const now = Date.now();
    for (const { url, line, cookie } of picked.values()) {
      // 平文の http にも送るセッション（http のものと、http・https を分けない資格情報つきのもの）には、https だけの Cookie を入れない（戻すときと同じ）
      const live = cookie.expiresAtMs === undefined || cookie.expiresAtMs > now;
      if (live && !(needsHttps(cookie) && (next.plainHttp || next.scope))) next.session.setCookie(cookie.name, cookie.value, restoreUrlFor(cookie, cookie.domain));
      rememberCookieSetters(next, url, [line]);
    }
    if (picked.size > 0) next.hasCookies = true;
  };
  // 替えた先のセッションに、この取得が受けた Cookie を入れる（保存から戻すときと同じく、名前・値・ホスト・Path だけ）。
  // そのセッションが持ち込みを受ける上限の行・字数に、全部が入らなければ入れずに false（そのセッションでは送らず、次のセッションへ）。
  // 持ち込みの無いセッションには、入るだけ入れる（落ちるのは、応答 1 つで上限を超えたときの古いものだけ）。手間は、持ち込む行の数（上限まで）に比例する
  const carry = (next: PooledHttpSession): boolean => {
    const picked = new Map<string, { url: string; line: string; cookie: NativeCookie }>();
    let chars = 0;
    pick: for (let r = own.length - 1; r >= 0; r--) {
      const { url, lines } = own[r];
      const target = new URL(url);
      const hostChars = target.hostname.length;
      for (let i = lines.length - 1; i >= 0; i--) {
        const cookie = parseSetCookie(lines[i], target);
        if (!cookie) continue;
        const id = `${cookie.domain}\n${cookieKey(cookie)}`;
        if (picked.has(id)) continue;
        const lineChars = lines[i].length + hostChars;
        if (next.carriedLines + picked.size >= SESSION_SET_COOKIE_LINES_MAX || next.carriedChars + chars + lineChars > SESSION_SET_COOKIE_CHARS_MAX) {
          if (next.carriedLines > 0) return false;
          break pick;
        }
        chars += lineChars;
        picked.set(id, { url, line: lines[i], cookie });
      }
    }
    next.carriedLines += picked.size;
    next.carriedChars += chars;
    replay(next, picked);
    return true;
  };
  // 次の段を送るセッション（上限を超えていないもの）を決めて、要求の枠を取る
  const nextHop = async (signal?: AbortSignal): Promise<PooledHttpSession> => {
    for (;;) {
      if (current.overCap) {
        const next = await take();
        unuse(current);
        current = next;
        if (next.hasCookies) markTenantStateUsed();
        if (!carry(next)) markOverCap(next);
        continue;
      }
      if (current.inFlight < SESSION_FETCHES_IN_FLIGHT_MAX) {
        current.inFlight++;
        return current;
      }
      await waitForHttpSessionChange(current, signal);
    }
  };
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    unuse(current);
  };
  // 応答ごと（転送の各段も）に、Cookie を出したホストを覚え（閉じるときに、ホストだけの Cookie を、出したホストの行に入れる）、受けた行を数える
  const session: Pick<UniversalHttpSession, 'fetch'> = {
    fetch: async (url, init) => {
      const pooled = await nextHop(init?.signal);
      try {
        const res = await pooled.session.fetch(url, init);
        const setCookies: readonly string[] = res?.headers?.getSetCookie?.() ?? [];
        rememberCookieSetters(pooled, url, setCookies);
        countReceivedCookies(pooled, url, setCookies);
        remember(url, setCookies);
        return res;
      } finally {
        endHop(pooled);
      }
    },
  };
  return { session, hadCookies, release };
}

/** 新しいセッションを作り、保存済み Cookie を戻して、プールに入れる。呼ぶのは getOrCreateHttpSession だけ（同じキーでは同時に 2 回呼ばない） */
async function createPooledHttpSession(
  key: string,
  domain: string,
  browser: BrowserProfile,
  proxyUrl: string | undefined,
  tenantId: string,
  scope: string | undefined,
  plainHttp: boolean,
): Promise<UniversalHttpSession> {
  await evictOldestHttpSessionIfNeeded(tenantId, key);

  const session = await createHttpSession(browser, proxyUrl);

  // 資格情報付きの分離セッションは、保存済み Cookie を引き継がず空のジャーで始める。
  // ジャーには secure などを戻せない（戻した Cookie は、どのスキームにも送られる）ので、平文の http のセッションには、secure の Cookie を戻さない。
  // Path は戻す（URL のパスから決まる）。戻さないと、Path=/app の Cookie がホストのどのパスにも送られ、サイトが Path=/app で消しても残る
  const savedCookies = (scope ? undefined : dbGetTenantCookies(tenantId, domain)) ?? [];
  const restored: PooledHttpSession['restored'] = [];
  for (const c of savedCookies) {
    if (plainHttp && needsHttps(c)) continue;
    try {
      const url = restoreUrlFor(c, domain);
      session.setCookie(c.name, c.value, url);
      restored.push({ jarKey: cookieKey({ name: c.name, path: defaultCookiePath(new URL(url).pathname) }), row: c });
    } catch {}
  }

  let restoredJar = new Set<string>();
  try {
    restoredJar = new Set(session.getAllCookies().map((c) => JSON.stringify(c)));
  } catch {}

  const pooled: PooledHttpSession = {
    session, domain, tenantId, key, scope, plainHttp, restored, restoredJar, setters: new Map(), setterHosts: new Set(), setterChars: 0,
    receivedLines: 0, receivedChars: 0, carriedLines: 0, carriedChars: 0, hasCookies: restored.length > 0, lastUsed: Date.now(), inUse: 0, inFlight: 0, overCap: false, changed: newHttpSessionSignal(),
    closed: false, timer: setTimeout(() => {}, 0),
  };
  clearTimeout(pooled.timer);
  httpSessionPool.set(key, pooled);
  refreshHttpSessionTimer(pooled);
  return session;
}

/**
 * リクエスト後に取得したCookie一覧をドメインごとにグルーピングする。
 * 戻すのに要る属性（secure・path・httpOnly・sameSite・期限）も持つ（__Host-・__Secure- と SameSite=None は secure が無いと戻せない）。
 * expires は puppeteer の秒（セッションの Cookie は -1）
 */
export function groupCookiesByDomain(
  cookies: Array<{ name: string; value: string; domain?: string; path?: string; secure?: boolean; httpOnly?: boolean; sameSite?: string; expires?: number }>,
  fallbackDomain: string,
): Map<string, PersistedCookie[]> {
  const map = new Map<string, PersistedCookie[]>();
  for (const c of cookies) {
    const rawDomain = (c.domain || fallbackDomain).trim().toLowerCase();
    const normalizedDomain = rawDomain.replace(/^\.+/, '');
    if (!normalizedDomain) continue;

    let list = map.get(normalizedDomain);
    if (!list) {
      list = [];
      map.set(normalizedDomain, list);
    }
    list.push({
      name: c.name,
      value: c.value,
      domain: normalizedDomain,
      path: c.path,
      secure: c.secure,
      httpOnly: c.httpOnly,
      sameSite: c.sameSite?.toLowerCase() as PersistedCookie['sameSite'],
      ...(c.expires !== undefined && c.expires > 0 ? { expiresAtMs: Math.round(c.expires * 1000) } : {}),
    });
  }
  return map;
}

/** https の要求にだけ送る Cookie か（secure か、__Secure-・__Host- で始まる名前。属性を保存していなかった前の行は、名前だけで決まる） */
function needsHttps(cookie: { name: string; secure?: boolean }): boolean {
  return Boolean(cookie.secure) || /^__(?:secure|host)-/i.test(cookie.name);
}

/**
 * 呼び出し側の Cookie を、この URL への要求に付けるか（ブラウザの経路と同じく、属性に従う）。
 * secure と __Secure-・__Host- の名前は https だけ。domain は、そのホストかその下のホスト（IP は同じものだけ。__Host- は domain のホストだけ）。
 * path は、そのパスかその下（__Host- は /）。domain の無い Cookie は、取得先のホストのもの（転送でホストが変わったら送らない。followSafeRedirects）
 */
export function cookieAppliesTo(cookie: { name: string; domain?: string; path?: string; secure?: boolean }, url: URL): boolean {
  const hostOnly = /^__host-/i.test(cookie.name);
  if (needsHttps(cookie) && url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  const domain = (cookie.domain ?? '').replace(/^\.+/, '').toLowerCase();
  if (domain && host !== domain && (hostOnly || ipLiteralVersion(host) !== 0 || !host.endsWith(`.${domain}`))) return false;
  const path = hostOnly ? '/' : cookie.path || '/';
  return url.pathname === path || (url.pathname.startsWith(path) && (path.endsWith('/') || url.pathname[path.length] === '/'));
}

/** 1 つ先までの接続の向きだけのヘッダー（hop-by-hop。RFC 9110 の 7.6.1） */
const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set(['connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

/**
 * 呼び出し側のヘッダーのうち、どの宛先にも送らないもの（名前は小文字）。Proxy- で始まるものと hop-by-hop のもの（ブラウザの経路も送らない）。
 * 平文の http の要求では、wreq-js は、呼び出し側の Proxy-Authorization を、ゲートウェイ・運用者のプロキシへの資格情報の代わりに送る（wreq-js 3.2.0）
 */
function isUnforwardedHeader(lowerName: string): boolean {
  return lowerName.startsWith('proxy-') || HOP_BY_HOP_HEADERS.has(lowerName);
}

/** 転送用のページかを見る、先頭の量（バイト） */
const META_REFRESH_HEAD_BYTES = 4096;
/** これより後に移るページは、転送用ではない（読ませるための本文がある「閉店のお知らせ」・ログインの期限切れ・自動の更新） */
const META_REFRESH_MAX_SECONDS = 1;

/**
 * ブラウザが自動で移る先（`<meta http-equiv="refresh" content="0; url=…">`）。同じページの読み直しと、noscript・コメントの中は除く。
 * 本文の無いページからこの形で PDF などへ移すサイトがあり、追わないと、空のページだけを読むことになる
 */
function metaRefreshTarget(head: string, pageUrl: string): string | undefined {
  const active = head.replace(/<!--[\s\S]*?(?:-->|$)|<(noscript|script|template)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, '');
  for (const [tag] of active.matchAll(/<meta\b[^>]*>/gi)) {
    if (!/\bhttp-equiv\s*=\s*["']?refresh\b/i.test(tag)) continue;
    const content = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const refresh = /^\s*(\d+)(?:\.\d*)?\s*[;,]\s*(?:url\s*=\s*)?["']?([^"']+)/i.exec((content?.[1] ?? content?.[2] ?? '').replace(/&amp;/gi, '&'));
    const target = refresh && Number(refresh[1]) <= META_REFRESH_MAX_SECONDS ? URL.parse(refresh[2].trim(), pageUrl) : null;
    if (target && /^https?:$/.test(target.protocol) && target.href.split('#')[0] !== pageUrl.split('#')[0]) return target.href;
  }
  return undefined;
}

/**
 * 取得に使うセッションを開く（1 回の取得の中で、最初と、転送でスキーム〔http・https〕が変わったときに呼ばれる）。
 * hadCookies: 開いたときに、セッションが Cookie（保存から戻したもの・前の取得で受けたもの）を持っていたか
 */
type SessionOpener = (domain: string, browser: BrowserProfile, proxyUrl: string | undefined, credentialScope: string | undefined, plainHttp: boolean) => Promise<{ session: Pick<UniversalHttpSession, 'fetch'>; hadCookies: boolean }>;

/**
 * 安全な HTTP リダイレクト追跡フェッチ
 *
 * tenantId を渡さない取得は、Sora 自身の上流への取得（Yahoo・YouTube・歌詞・TikTok の字幕・X・楽曲認識・画像の検査など）。
 * standard では、共有の（legacy の）セッションと保存済みの Cookie を使う（bot 対策の通過状態を使い回せる）。
 * strict では、サイトが出した Cookie（訪問者の ID など）が、利用者をまたいで共有されないよう、取得ごとの新しいセッション（空のジャー）で動かし、
 * 終われば閉じる（受けた Cookie を保存せず、保存済みの Cookie も戻さない。設計 未決 14）。1 回の取得の中のリダイレクトでは、受けた Cookie が付く。
 * tenantId を渡した取得（明示の 'legacy' も）は、どの水準でも、tenant の池のセッションを使う。
 * ただし、strict の public の取得（利用者を持たない取得。GCC・trade の商品ページ・国の情報の記事）は、利用者が URL を選べ、
 * 池のセッションを使うと、作った利用者の Cookie とゲートウェイの印を、あとの利用者が使うので、取得ごとの新しいセッションにする
 */
export async function fetchWithSafeRedirects(
  initialUrl: string,
  timeoutMs = 15000,
  maxRedirects = 5,
  customHeaders?: Record<string, string>,
  customCookies?: CookieParam[],
  tenantId?: string,
  parentSignal?: AbortSignal,
  /** HTML の転送（meta refresh）も、HTTP の転送と同じに追う（ページの取得だけ） */
  followMetaRefresh = false,
): Promise<{ finalUrl: string; response: Response }> {
  // 出口のゲートウェイで、接続を数える利用者。Sora 自身の上流への取得（tenantId なし）は、いま呼んでいる利用者の分に数える
  const owner = tenantId ?? currentCaller();
  if ((tenantId !== undefined && tenantId !== PUBLIC_TENANT_ID) || isolationLevel() !== 'strict') {
    const tenant = tenantId ?? 'legacy';
    // 取得の間（転送のすべての段）、使ったセッションに使っている印を付ける（ほかの取得の追い出しで、途中で閉じられない）
    const releases: Array<() => void> = [];
    try {
      return await followSafeRedirects(initialUrl, timeoutMs, maxRedirects, customHeaders, customCookies, parentSignal, followMetaRefresh, owner,
        async (domain, browser, proxy, scope, plainHttp) => {
          const { session, hadCookies, release } = await acquireHttpSession(domain, browser, proxy, tenant, scope, plainHttp);
          releases.push(release);
          return { session, hadCookies };
        });
    } finally {
      for (const release of releases) release();
    }
  }
  let throwaway: UniversalHttpSession | undefined;
  try {
    return await followSafeRedirects(initialUrl, timeoutMs, maxRedirects, customHeaders, customCookies, parentSignal, followMetaRefresh, owner,
      async (_domain, browser, proxy) => {
        // 使い捨てのセッションは、保存した Cookie を戻さないので、スキームが変わっても同じものを使う（持つ Cookie は、この取得の途中で受けたものだけ）
        if (!throwaway) {
          throwaway = await createHttpSession(browser, proxy);
          incrementSecurityCounter('sora_fetch_throwaway_session_opened_total');
        }
        return { session: throwaway, hadCookies: false };
      });
  } finally {
    // 成功も失敗も閉じる。応答の本体は、閉じたあとも最後まで読める（Cookie のジャーは、ヘッダーを受けるときにしか使われない）。
    // 閉じた数は、閉じる呼び出しと同じ式で数える（閉じ忘れを、開いた数との差で見張れるように）
    if (throwaway) await throwaway.close().catch(() => {}).finally(() => incrementSecurityCounter('sora_fetch_throwaway_session_closed_total'));
  }
}

async function followSafeRedirects(
  initialUrl: string,
  timeoutMs: number,
  maxRedirects: number,
  customHeaders: Record<string, string> | undefined,
  customCookies: CookieParam[] | undefined,
  parentSignal: AbortSignal | undefined,
  followMetaRefresh: boolean,
  /** 出口のゲートウェイで、接続を数える利用者 */
  owner: string,
  openSession: SessionOpener,
): Promise<{ finalUrl: string; response: Response }> {
  let currentUrl = initialUrl;
  let redirects = 0;

  // 呼び出し側の Cookie は、要求ごとに、属性に合うものだけを送る（cookieAppliesTo）
  const cookieHeaderFor = (url: URL) => customCookies?.filter((c) => cookieAppliesTo(c, url)).map((c) => `${c.name}=${c.value}`).join('; ') || undefined;

  const initialDomain = new URL(initialUrl).hostname;
  // 出口のゲートウェイを使うときは、すべての通信が、ゲートウェイ（と、その上流の運用者のプロキシ）を通る
  const gatewayEnabled = isEgressGatewayEnabled();
  // ゲートウェイは、利用者ごとに同時の接続を数える（印つきの URL）。上限に達した利用者は、試さずに断る（https の CONNECT の断りは、wreq-js が理由を返さない）
  const gatewayUrl = gatewayEnabled ? await egressProxyUrlFor(owner) : undefined;
  if (gatewayUrl && egressOwnerAtLimit(owner)) throw egressBusyError();
  // 環境変数由来のプロキシは NO_PROXY の除外先には使わない（ブラウザ側と同じ扱い）
  const effectiveProxyUrl = gatewayUrl
    ?? (isProxyBypassed(initialDomain, getProxyConfig().proxyBypassList) ? undefined : pickProxyUrl());
  const browser = pickBrowserProfile();
  // 資格情報付きリクエストは専用のジャーで動かす。通常セッションと共有すると、認証で得た Set-Cookie が
  // 後続の「資格情報なし」リクエストに流れ、ログイン済みの内容が共有キャッシュに入ってしまう。
  const credentialScope = credentialScopeFor(customHeaders, customCookies);
  // この取得が、Cookie を持つセッション（保存済みの Cookie を戻したもの、前の取得で受け取ったもの）で始まるなら、結果は、その tenant の状態で見える内容かもしれない。
  // 結果を置く側（scrapeUrl など）が、共有のキャッシュに置かないよう、印を立てる。この取得の途中で受け取る Cookie は、数えない（この取得の結果を変えない）。
  // ジャーは写さない（セッションの印を見るだけ。ジャーの大きさによらない）
  const open = async (plainHttp: boolean) => {
    const { session: opened, hadCookies } = await openSession(initialDomain, browser, effectiveProxyUrl, credentialScope, plainHttp);
    if (hadCookies) markTenantStateUsed();
    return opened;
  };
  let sessionPlainHttp = new URL(initialUrl).protocol === 'http:';
  let session = await open(sessionPlainHttp);

  while (redirects <= maxRedirects) {
    let parsed: URL;
    try {
      parsed = new URL(currentUrl);
    } catch {
      throw new Error(`無効な URL です: ${currentUrl}`);
    }

    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error(`許可されていないプロトコルです: ${parsed.protocol}`);
    }
    // 転送でスキームが変わったら、そのスキームのセッションに替える（https のジャーには、保存した secure の Cookie が、属性なしで入っている）
    if ((parsed.protocol === 'http:') !== sessionPlainHttp) {
      sessionPlainHttp = !sessionPlainHttp;
      session = await open(sessionPlainHttp);
    }

    try {
      // 直接つなぐ（プロキシもゲートウェイも通さない）ときは、名前を解決できないなら、取得を始めない（検査のときだけ失敗させる攻撃を通さない）
      await validateHostIpDns(parsed.hostname, { failClosed: !effectiveProxyUrl });
    } catch (e) {
      incrementSecurityCounter('sora_redirect_block_total');
      throw e;
    }
    await throttleDomain(currentUrl);

    // Security: redirect時の認証漏洩防止
    // - Authorization/Proxy-Authorization: origin変化(scheme/host/port)で除去
    // - Cookie: ホスト変化で除去 (同一ホストのhttp->https等は維持。secure の Cookie は http では送らない)
    let originChanged = false;
    let hostChanged = false;
    try {
      const cur = new URL(currentUrl);
      const init = new URL(initialUrl);
      originChanged = cur.origin !== init.origin;
      hostChanged = cur.hostname !== init.hostname;
    } catch { originChanged = false; hostChanged = false; }
    let strippedAuth = false;
    const sanitizedCustomHeaders: Record<string, string> = {};
    if (customHeaders) {
      for (const [k, v] of Object.entries(customHeaders)) {
        const lk = k.toLowerCase();
        // 名前が HTTP の token でないもの（前後の空白・制御文字を含むものなど）も、どの宛先にも送らない。wreq-js は、名前の前の空白などを削って送るので、
        // 下の名前の比べ方（Proxy-・hop-by-hop・資格情報）を通らずに、その名前で届く（scrape の入力では、入力の誤りとして先に断る）
        if (!HEADER_NAME.test(k) || isUnforwardedHeader(lk)) continue;
        if (originChanged && (lk === 'authorization' || lk === 'proxy-authorization' || lk === 'x-api-key' || lk === 'x-auth-token' || lk === 'x-access-token')) { strippedAuth = true; continue; }
        if (hostChanged && lk === 'cookie') { strippedAuth = true; continue; }
        sanitizedCustomHeaders[k] = v;
      }
    }
    const cookieHeader = hostChanged ? undefined : cookieHeaderFor(parsed);
    if (strippedAuth || (hostChanged && customCookies?.length)) incrementSecurityCounter('sora_credential_strip_total');
    const headers: Record<string, string> = {
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...sanitizedCustomHeaders,
    };

    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = parentSignal ? AbortSignal.any([timeout, parentSignal]) : timeout;
    // https の CONNECT を、ゲートウェイが混んでいて断ると、wreq-js は理由のない誤りを返す。この取得のあいだに混雑で断った接続があれば、混雑の断りにする
    // （ほかの誤りにすると、map_site が robots.txt・サイトマップを「無い」と読み、欠けた結果を共有のキャッシュに入れる）
    const busyRefused = gatewayUrl ? watchEgressBusyRefusals(owner) : undefined;
    let res: Response;
    try {
      res = await session.fetch(currentUrl, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: combined,
      });
    } catch (error) {
      if (busyRefused?.()) throw egressBusyError();
      // wreq-js は、止めた信号の理由を AbortError に替えて投げる（時間切れも「The operation timed out.」の AbortError）。時間切れ（AbortSignal.timeout の
      // TimeoutError）で止めたときは、その理由を投げる（REST は 408）。呼び出し側の中止（クライアントの切断など）は、AbortError のまま
      if ((error as { name?: unknown } | null)?.name === 'AbortError' && combined.reason instanceof DOMException && combined.reason.name === 'TimeoutError') throw combined.reason;
      throw error;
    }
    const refused = busyRefused?.() ?? false;
    // ゲートウェイが混んでいて断った平文 http の応答（全体か、この利用者の接続の上限）は、ページとして返さない（その URL の性質ではないので、
    // 結果を共有のキャッシュに入れると、ほかの利用者にも「読めない」と返る）。断りのヘッダーは取得先も付けられるので、信じるのは、
    // この取得のあいだにゲートウェイが実際に断っていて、平文 http のとき（https の応答は、ゲートウェイが書けないトンネルの中）だけ
    const denied = refused && parsed.protocol === 'http:' ? res.headers.get('x-sora-egress-deny') : null;
    if (denied === 'limit' || denied === 'tenant_limit') {
      await res.body?.cancel().catch(() => {});
      throw egressBusyError();
    }

    const contentLength = res.headers.get('content-length');
    if (contentLength && parseInt(contentLength, 10) > DEFAULT_MAX_BODY_BYTES) {
      // 読まない本体は捨てる（受け取り続けない）。大きな動画・音声のファイルを呼び出し側が見分けられるよう、種類も渡す
      await res.body?.cancel().catch(() => {});
      throw Object.assign(new Error(`レスポンスサイズが上限 (${DEFAULT_MAX_BODY_BYTES / (1024 * 1024)}MB) を超過しています: ${contentLength} bytes`), {
        code: 'RESPONSE_TOO_LARGE', finalUrl: currentUrl, contentType: res.headers.get('content-type') ?? '', contentLength,
      });
    }

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get('location');
      if (!location) return { finalUrl: currentUrl, response: res };

      currentUrl = new URL(location, currentUrl).href;
      redirects++;
      continue;
    }

    if (followMetaRefresh && redirects < maxRedirects && res.status === 200 && /html/i.test(res.headers.get('content-type') ?? '')) {
      const { head, rest } = await peekBody(res, META_REFRESH_HEAD_BYTES, { timeoutMs, signal: parentSignal });
      // head は、届いた塊のまま（本体の全部のこともある）なので、先頭だけに切ってから調べる
      const target = metaRefreshTarget(new TextDecoder().decode(head.subarray(0, META_REFRESH_HEAD_BYTES)), currentUrl);
      if (!target) return { finalUrl: currentUrl, response: new Response(rest.body, { status: res.status, headers: res.headers }) };
      await rest.body?.cancel().catch(() => {});
      currentUrl = target;
      redirects++;
      continue;
    }

    return { finalUrl: currentUrl, response: res };
  }

  throw new Error(`リダイレクト回数が上限（${maxRedirects}回）を超えました`);
}

/** 文字コードを推し量るときに見る、本体の先頭の大きさ */
const ENCODING_SNIFF_BYTES = 64 * 1024;

/**
 * 文字コードの宣言が無い本体（官公庁の CSV など）の文字コード。UTF-8 として読めず（英数字でない字の半分以上が壊れる）、
 * 2 バイトで 1 字の並びなら、Shift_JIS・EUC-JP のうち、壊れた字の少ないほう（同じなら、半角カナの少ないほう）
 */
function undeclaredCharset(bytes: Uint8Array): string {
  const head = bytes.subarray(0, ENCODING_SNIFF_BYTES);
  // stream: 先頭の切れ目で途中になった字は、出さない（壊れた字に数えない）
  const count = (label: string, re: RegExp) => (new (TextDecoder as any)(label).decode(head, { stream: true }).match(re) ?? []).length;
  const broken = count('utf-8', /\uFFFD/g);
  if (broken === 0 || broken * 2 < count('utf-8', /[\u0080-\uffff]/g)) return 'utf-8';
  let high = 0;
  let paired = 0;
  head.forEach((byte, i) => {
    if (byte < 0x80) return;
    high++;
    if (head[i - 1] >= 0x80 || head[i + 1] >= 0x80) paired++;
  });
  if (paired * 2 < high) return 'utf-8'; // é が 1 字ずつ混じる欧文など
  // 壊れた字の数だけでは、短い EUC-JP が決まらない（2 つの半角カナとしても読める）。半角カナを先に数えると、半角カナの多い Shift_JIS を取り違える
  const worse = (re: RegExp) => count('shift_jis', re) - count('euc-jp', re);
  return (worse(/\uFFFD/g) || worse(/[\uFF61-\uFF9F]/g)) <= 0 ? 'shift_jis' : 'euc-jp';
}

/** HTML/テキストのバッファから文字コードを自動判定してデコード */
export function decodeHtmlBuffer(buffer: ArrayBuffer | Uint8Array, contentTypeHeader = ''): string {
  const uint8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  // UTF-16 の先頭の印（BOM）は、宣言より優先する（WHATWG の定め）
  if (uint8[0] === 0xff && uint8[1] === 0xfe) return new (TextDecoder as any)('utf-16le').decode(uint8);
  if (uint8[0] === 0xfe && uint8[1] === 0xff) return new (TextDecoder as any)('utf-16be').decode(uint8);

  const headerMatch = contentTypeHeader.match(/charset=([a-zA-Z0-9_-]+)/i);
  let charset = headerMatch ? headerMatch[1].toLowerCase().trim() : '';

  if (!charset) {
    const headChunk = new (TextDecoder as any)('latin1').decode(uint8.slice(0, 2048));
    const metaCharsetMatch = headChunk.match(/<meta[^>]+charset=["']?\s*([a-zA-Z0-9_-]+)/i);
    if (metaCharsetMatch) {
      charset = metaCharsetMatch[1].toLowerCase().trim();
    } else {
      const metaHttpEquivMatch = headChunk.match(/<meta[^>]+http-equiv=["']?content-type["']?[^>]+content=["'][^"']*charset=([a-zA-Z0-9_-]+)/i);
      if (metaHttpEquivMatch) {
        charset = metaHttpEquivMatch[1].toLowerCase().trim();
      }
    }
  }
  charset ||= undeclaredCharset(uint8);

  if (['sjis', 'shift-jis', 'shift_jis', 'cp932', 'windows-31j', 'ms932', 'x-sjis'].includes(charset)) {
    try {
      return new (TextDecoder as any)('shift_jis').decode(uint8);
    } catch {}
  } else if (['euc-jp', 'eucjp', 'x-euc-jp'].includes(charset)) {
    try {
      return new (TextDecoder as any)('euc-jp').decode(uint8);
    } catch {}
  } else if (['iso-2022-jp'].includes(charset)) {
    try {
      return new (TextDecoder as any)('iso-2022-jp').decode(uint8);
    } catch {}
  }

  try {
    return new TextDecoder('utf-8').decode(uint8);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(uint8);
  }
}
