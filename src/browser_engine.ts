import puppeteer, { type Browser, type BrowserContext, type BrowserContextOptions, type Page } from 'puppeteer-core';
import { execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { promises as dnsPromises } from 'dns';
import { detectMemoryLimitBytes } from './memory_limit.js';
import { envBool, envInt, envPath, envRaw, envStr, type Env } from './config.js';
import { errorMessage, ScrapeInputError } from './errors.js';
import {
  browserProxyArgs,
  createProfileDir,
  DEFAULT_LAUNCHER,
  missingDropCapabilities,
  planBrowserLaunch,
  removeProfileDir,
  SandboxFallback,
  strictLaunchProblems,
  withoutNoSandbox,
} from './browser_launch_plan.js';
import { type QueuePolicy, SimpleSemaphore } from './browser_semaphore.js';
import { BrowserHandle, BrowserPool } from './browser_pool.js';
import { reapUid } from './browser_reap.js';
import { resourceTenant } from './security/caller.js';
import { incrementSecurityCounter } from './security/metrics.js';
import { childEnv } from './security/child_env.js';
import { isSensitiveHeaderName } from './security/credential_scope.js';
import { limits, strictBrowserProcessMax } from './security/limits.js';
import { countPrecheckDenied, deniesHost, dnsValidated, rememberDnsValidation } from './net/precheck.js';
import { blockedNonLoopbackCidrs } from './net/ip_policy.js';
import { browserResolvesLocally, egressEndpointForSlot, getEgressGateway, isEgressGatewayEnabled } from './net/egress.js';
import { getProxyConfig } from './net/proxy_config.js';
import { HEADER_NAME, hasControlCharacter } from './net/egress_gateway.js';
import { BodyTooLargeError, DEFAULT_MAX_BODY_BYTES } from './net/safe_transport.js';
// CDP の大きすぎる通知・返事を本体で読まない（puppeteer.launch が作る接続を差し替える。browser_cdp_transport.ts）
import { CDP_REPLY_TOO_LARGE, largeReplies } from './browser_cdp_transport.js';

// 判定の本体は net/ip_policy.ts に移した。ここからも、これまでどおり import できるようにしておく
export { isBlockedHostname, isPrivateIp, isPrivateIpUint32, parseIpv4ToUint32 } from './net/ip_policy.js';
export { getProxyConfig } from './net/proxy_config.js';
// 枠の本体は browser_semaphore.ts に移した（tenant ごとの公平な待ち行列。設計 6）。ここからも、これまでどおり import できるようにしておく
export { type Lease, type QueuePolicy, SimpleSemaphore } from './browser_semaphore.js';

/** Chromium 実行バイナリパスの自動検出 */
export function resolveChromiumPath(): string | undefined {
  const envPaths = [envPath('CHROME_PATH'), envPath('CHROME_BIN'), envPath('PUPPETEER_EXECUTABLE_PATH')];
  for (const p of envPaths) {
    if (p && existsSync(p)) return p;
  }

  const standardPaths = [
    '/usr/lib/chromium/chromium',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome-stable',
    '/snap/bin/chromium',
    '/opt/google/chrome/chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  if (process.env.LOCALAPPDATA) {
    standardPaths.push(`${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`);
    standardPaths.push(`${process.env.LOCALAPPDATA}\\Microsoft\\Edge\\Application\\msedge.exe`);
  }
  for (const p of standardPaths) {
    if (existsSync(p)) return p;
  }

  // PATH 環境変数の走査 (NixOS / Custom distros / Windows)
  const pathEnv = process.env.PATH || '';
  const pathSeparator = process.platform === 'win32' ? ';' : ':';
  const pathDirs = pathEnv.split(pathSeparator);
  const binaries = process.platform === 'win32'
    ? ['chrome.exe', 'chromium.exe', 'msedge.exe']
    : ['chromium', 'google-chrome', 'google-chrome-stable', 'chromium-browser', 'chrome'];
  for (const dir of pathDirs) {
    for (const bin of binaries) {
      const fullPath = `${dir}/${bin}`;
      if (existsSync(fullPath)) return fullPath;
    }
  }

  return undefined;
}

export const CHROME_EXECUTABLE_PATH = resolveChromiumPath();

let cachedChromiumMajorVersion: number | undefined | null = null;

/**
 * 実行に使う Chromium のメジャーバージョンを取得する（結果はキャッシュ）。
 * 静的fetch(wreq)側のプロファイル選択を、ブラウザ経路が名乗るバージョンと一致させるために使う。
 * 両経路は Cookie を共有するため、バージョンがずれると「同じセッションのブラウザが
 * 別バージョンに変わる」矛盾になる（実測で Chrome 141 と 148 の食い違いを確認済み）。
 */
export function getChromiumMajorVersion(): number | undefined {
  if (cachedChromiumMajorVersion !== null) return cachedChromiumMajorVersion;
  cachedChromiumMajorVersion = CHROME_EXECUTABLE_PATH ? readChromiumMajorVersion(CHROME_EXECUTABLE_PATH) : undefined;
  return cachedChromiumMajorVersion;
}

/**
 * `chromium --version` の出力（例: "Chromium 156.0.8078.79 built on Debian 12.12"、"Google Chrome 149.0.7827.155"）から、
 * メジャーバージョンを取り出す。
 */
export function parseChromiumMajorVersion(output: string): number | undefined {
  const major = output.match(/\b(\d+)\.\d+\.\d+/)?.[1];
  return major ? parseInt(major, 10) : undefined;
}

/**
 * 実行ファイルに --version を問い合わせて、メジャーバージョンを返す。取れなければ undefined。
 * シェルを経由しない（execFileSync）。以前の execSync は /bin/sh を使うので、シェルの無い distroless のイメージでは
 * 起動できず、版が取れないまま wreq の最大のプロファイルに落ちていた。
 */
export function readChromiumMajorVersion(executablePath: string): number | undefined {
  try {
    const out = execFileSync(executablePath, ['--version'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env: childEnv() });
    return parseChromiumMajorVersion(out);
  } catch {
    return undefined;
  }
}

/** ブラウザを起動するときに渡す、プロキシの設定（get のたびに、環境から決める） */
interface LaunchArg {
  proxy: string | undefined;
  bypass: string | undefined;
}

/** 共有ブラウザの鍵。tenant の ID（名前・key:<ハッシュ>・legacy など）には現れない */
const SHARED_KEY = '*shared*';

/**
 * ページが始めたダウンロードは、どの文脈でも断る。断らないと、Chromium は HOME の Downloads に一時のファイルとして受けてから消し、
 * 文脈を閉じる途中だと残していた（ページが Sora の機械のディスクに書けた）。既定の文脈は起動で、作る文脈は newBrowserContext で断る
 */
const DENY_DOWNLOADS = { policy: 'deny' } as const;

/** ブラウザの文脈を作る、ただ 1 つの場所（ダウンロードを断る。browser_downloads.test.ts が、ほかで作らないことを確かめる） */
export function newBrowserContext(browser: Browser, options: BrowserContextOptions = {}): Promise<BrowserContext> {
  return browser.createBrowserContext({ ...options, downloadBehavior: DENY_DOWNLOADS });
}

/** owner は、tenant ごとのプロセスの tenant（出口のゲートウェイが、そのプロセスの接続を、その tenant の分に数える）。共有のプロセスは undefined */
function launchBrowser(slot: number | undefined, arg: LaunchArg, owner?: string): Promise<Browser> {
  if (!CHROME_EXECUTABLE_PATH) return Promise.reject(new Error('Chromium/Chrome が見つからないためブラウザを起動できません'));
  return launchStealthChromium(arg.proxy, arg.bypass, slot, owner);
}

/**
 * 共有ブラウザ（全員で 1 つ。`standard`）。起動を 1 回だけにして全員が同じブラウザを受け取る・無操作で閉じる・入れ替える、の本体は browser_pool.ts。
 * 共有しないと、呼び出しの数だけ Chromium が起動し、最後に代入された 1 つ以外は参照を失って閉じられないまま残る（1 つあたり数百 MB）。
 */
const sharedBrowser = new BrowserHandle<Browser, LaunchArg>(SHARED_KEY, undefined, {
  launch: launchBrowser,
  // 枠を持っている・待っている間は、使用中とみなす
  inUse: () => browserSemaphore.activeCount > 0 || browserSemaphore.pendingCount > 0,
  idleTtlMs: browserIdleTtlMs,
  retireWhenIdle: false,
});

/** tenant ごとのブラウザが、使われなくなってから閉じるまでの時間（SORA_BROWSER_IDLE_TTL_MS が小さければそちら。0 は、閉じない） */
function perTenantIdleTtlMs(): number {
  const ttl = browserIdleTtlMs();
  return ttl <= 0 ? 0 : Math.min(ttl, limits().browserProcessIdleMs);
}

/**
 * tenant ごとのブラウザのプロセス（`strict`。設計 2。段階 6）。tenant ごとに別のプロセス・別の uid（基準の uid + 番号）で動かし、ページの描画が破られても、
 * ほかの tenant のプロセス（ページ・Cookie・/proc・プロファイル）に届かないようにする。同時に持てる数は browserProcessMax（超えたら、使っていないものを閉じる）。
 */
const browserPool = new BrowserPool<Browser, LaunchArg>({
  max: () => limits().browserProcessMax,
  makeHandle: (key, slot, onReleased) =>
    new BrowserHandle<Browser, LaunchArg>(
      key,
      slot,
      {
        launch: (slot, arg) => launchBrowser(slot, arg, key),
        // その tenant が、枠を持っている間は、使用中
        inUse: () => browserSemaphore.heldBy(key) > 0,
        idleTtlMs: perTenantIdleTtlMs,
        retireWhenIdle: true,
        // 番号（uid）を別の tenant に渡す前に、その uid のプロセスが残っていないことを確かめて、残っていれば終わらせる（uid を分けているときだけ）
        reap: async (slot) => {
          const uid = slotUid(slot);
          return uid === undefined ? true : launchProbe.reap(uid);
        },
      },
      onReleased,
    ),
  // すべて使用中のとき、少し待ってから断る（常に同じ tenant が使い続けても、ほかの tenant が、使われていない合間に入れる）
  waitMs: () => limits().browserProcessWaitMs,
});

/** tenant ごとにブラウザのプロセスを分けるか（水準 `strict`）。分けないとき（`standard`）は、全員で 1 つの共有ブラウザ */
export function perTenantBrowsersEnabled(): boolean {
  return limits().browserProcessMax > 0;
}

/**
 * tenant ごとのブラウザのプロセス: いま番号（uid）を持っている数と、同時に持てる上限（運用者が見る。設計 8）。
 * 分けていないとき（`standard`）の上限は 0。
 */
export function browserProcessUsage(): { active: number; max: number } {
  return { active: browserPool.size, max: limits().browserProcessMax };
}

/**
 * ブラウザの取得。`standard` は共有ブラウザ。`strict` は、tenantId（省略は legacy）のブラウザ（なければ起動する）。
 * tenant ごとのときに、プロセスの数の上限に達していて、閉じてよいものが無ければ、ResourceBusyError（process_limit）
 */
export async function getBrowser(tenantId?: string): Promise<{ browser: Browser }> {
  const config = getProxyConfig();
  const arg: LaunchArg = { proxy: config.proxyServer, bypass: config.proxyBypassList };
  // public の取得は、呼んでいる利用者のプロセスで開く（resourceTenant。枠も、その利用者の分に数えるので、使用中の判定 heldBy と鍵が揃う）
  const browser = perTenantBrowsersEnabled() ? await browserPool.get(resourceTenant(tenantId ?? 'legacy'), arg) : await sharedBrowser.get(arg);
  return { browser };
}

/** ブラウザが名乗るタイムゾーン。ロケール（ja-JP）と、日本の IP に合わせる。 */
export const STEALTH_TIMEZONE = 'Asia/Tokyo';

/** Bun の版（`1.4.4` など。canary の接尾辞は無視）が、最小の版以上か。読めなければ false。 */
export function bunAtLeast(min: readonly [number, number, number], version: string = Bun.version): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  const actual = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let i = 0; i < 3; i++) {
    if (actual[i] !== min[i]) return actual[i] > min[i];
  }
  return true;
}

/**
 * CDP（Chromium を操作する口）の繋ぎ方。パイプなら TCP のデバッグポートを開かない（127.0.0.1 で待ち受けず、DNS rebinding や、
 * 同じコンテナのほかのプロセスから届かない）。既定は、Bun 1.4.4 以上ならパイプ。Bun 1.3.3 は、起動と終了を繰り返したあとに、
 * パイプの接続が閉じる・応答が返らなくなることがある（2026-11-12 に確認。1.4.4 では、起動と終了 15 回・5 並行・強制終了の検知まで通る）ので、
 * それ未満はポートのまま。SORA_BROWSER_PIPE=false（0・off・no）で、版によらずポートに戻せる。true（1・on・yes）で、版によらずパイプにする。
 */
export function browserCdpMode(env?: Env, bunVersion: string = Bun.version): 'pipe' | 'port' {
  const chosen = envBool('SORA_BROWSER_PIPE', env);
  if (chosen !== undefined) return chosen ? 'pipe' : 'port';
  return bunAtLeast([1, 4, 4], bunVersion) ? 'pipe' : 'port';
}

const NO_PROXY_ENV = Object.fromEntries(
  ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'].map((name) => [name, undefined]),
);

/**
 * Chromium に渡す環境変数。運用者の秘密（API キーなど）は渡さない（security/child_env.ts）。TZ は、ブラウザが名乗るタイムゾーン。
 * 外向きのプロキシの環境変数も渡さない（資格情報が入りうる）。Chromium は、環境からプロキシを読まず、起動引数（browserProxyArgs）で受け取る。
 */
export function chromiumEnv(source: Record<string, string | undefined> = process.env): Record<string, string> {
  return childEnv({ TZ: STEALTH_TIMEZONE, ...NO_PROXY_ENV }, source);
}


/**
 * 起動時に --user-agent へ渡す UA。ページごとの CDP の上書きは、Service Worker などには届かず
 * "HeadlessChrome" と本物の OS が見える（実測で CreepJS の headless 判定が 33% → 0%）。
 * browser_stealth.ts と循環するので、起動のときに読み込む。
 */
async function stealthUserAgent(): Promise<string | undefined> {
  try {
    return (await import('./browser_stealth.js')).getFallbackUserAgent();
  } catch {
    return undefined;
  }
}

/** 両経路が名乗る Chrome の版（静的取得のプロファイルの版）。取れなければ 0（wreqAlignDisabledFeatures はすべて止める側に倒れる）。 */
async function alignedProfileMajor(): Promise<number> {
  try {
    return Number((await import('./browser_stealth.js')).getAlignedChromeMajorVersion()) || 0;
  } catch {
    return 0;
  }
}

/**
 * Chromium が TLS の ClientHello や Accept に足す、wreq-js のプロファイル（静的取得側）には無い項目を止める機能名。
 * 静的取得とブラウザは Cookie を共有する「同じ Chrome」なので、ここが食い違うと、Chrome を名乗る UA のまま別物の指紋を送る形になる。
 * 実測では、Debian・Google 公式の Chromium 148 以降が ClientHello に足す拡張 51764 だけで、Cloudflare 系（Indeed）に
 * 403 で弾かれた（プロファイルが 51764 を持たない版のとき。止めると通る）。名前の無い版（CI の Chrome for Testing 141 など）では無視される。
 * emulatedFrom は、wreq のプロファイルがその項目を送り始める Chrome の版。プロファイルがそれ以上なら、止めずに、ブラウザが自然に送るままにする
 * （止めると、今度はプロファイルにだけ項目がある差になる）。null は、どのプロファイルにも、まだ無い。
 * 上流の wreq-util（main）のプロファイルは、Chrome 152 から、拡張 51764 と署名アルゴリズムの GREASE を送る（2026-11-12 に、Debian の
 * Chromium 156 を起動引数なしで動かした ClientHello と、全項目が同じことを確かめた。scripts/tls-fingerprint）。
 * - TLSTrustAnchorIDs / NonMtcTrustAnchorIDs: ClientHello の拡張 51764（Trust Anchor IDs）。どちらを止めても消える
 * - TlsGreaseSigalgs: 署名アルゴリズムへ足す GREASE（Chromium 150 以降）
 * - JXLImageFormat: Accept の image/jxl（Chromium 156 以降）。wreq-util のプロファイルの Accept は、154 までは無く、157 から送る（155・156 のプロファイルは無い）
 * 署名アルゴリズムの ML-DSA（Chromium 150 以降）と、Google 公式ビルドだけの拡張 4832 は、止める機能名が無い（前者）か、
 * Debian の Chromium には無い（後者）ので、ここには含めない。ML-DSA は、wreq のプロファイルが 150 以上なら、同じになる。
 */
const WREQ_ALIGN_FEATURES: ReadonlyArray<{ features: readonly string[]; emulatedFrom: number | null }> = [
  { features: ['TLSTrustAnchorIDs', 'NonMtcTrustAnchorIDs'], emulatedFrom: 152 },
  { features: ['TlsGreaseSigalgs'], emulatedFrom: 152 },
  { features: ['JXLImageFormat'], emulatedFrom: 157 },
];

/** 静的取得が使うプロファイル（Chrome の版）に合わせるために、ブラウザの起動で止める機能名。 */
export function wreqAlignDisabledFeatures(profileMajor: number): string[] {
  return WREQ_ALIGN_FEATURES.filter((f) => f.emulatedFrom === null || profileMajor < f.emulatedFrom).flatMap((f) => [...f.features]);
}

/**
 * Chromium が、ページと関係なく自分から Google へ出す通信を止める起動引数（使わない利用者に負担をかけない。strict では、どの利用者も頼んでいない通信になる）。
 * puppeteer の既定（--disable-background-networking・--disable-sync・--no-first-run・--metrics-recording-only など）だけでは止まらなかったもの
 * （Chromium 148 で、手元のページだけを開いて実測。browser_background_traffic.test.ts が確かめる）。どれも、ページから見える値（UA・Client Hints・TLS・
 * JS の機能・画面・言語・時刻）は変えない。--no-pings（ページの ping 属性の送信を止める）と --disable-default-apps（ignoreDefaultArgs の理由）は、
 * サイトから見える違いになりうるので、使わない。
 * - --disable-component-update: コンポーネントの更新（update.googleapis.com・redirector.gvt1.com）
 * - --disable-domain-reliability: Google のサイトの失敗の報告
 * - --gcm-checkin-url=invalid:: GCM の端末の登録（android.clients.google.com/checkin）。止める機能名が無いので、送り先を使えない URL にする（外へは出ない）
 * 止めていないもの（Chromium 148 に、止める起動引数・機能名が無い）: Google のアカウントの Cookie の一覧（accounts.google.com/ListAccounts。起動のたびに 1 回）と、
 * 入力欄に文字を打ったときの、スペルチェックの辞書の取得（redirector.gvt1.com。起動のたびに 1 回）。前者は --gaia-url を使えない URL にすれば止まるが、
 * Google のログインのページの扱い（ページの側から見える違い）が変わりうるので、使わない。後者は、プロファイルの設定（Preferences）でしか止められない
 */
const QUIET_SWITCHES = ['--disable-component-update', '--disable-domain-reliability', '--gcm-checkin-url=invalid:'];
/**
 * 同じ目的で止める機能名（--disable-features は、最後の 1 つだけが効くので、WREQ_ALIGN_FEATURES と 1 つにまとめる。puppeteer も、自分の既定とまとめる）。
 * - NetworkTimeServiceQuerying: 時刻の問い合わせ（clients2.google.com/time）
 * - AutofillServerCommunication: フォームの自動入力の予測（content-autofill.googleapis.com。フォームのあるページを開くたび）
 * - PreconnectToSearch: 既定の検索エンジンへの事前接続（www.google.com）
 * - AimServerRequestOnStartupEnabled: アドレスバーの AI モードの判定（www.google.com/async/folae）
 * - OptimizationHints・MediaRouter: puppeteer の既定にもあるが、puppeteer の版で外れても止まるように、ここでも指定する
 */
const QUIET_FEATURES = ['NetworkTimeServiceQuerying', 'AutofillServerCommunication', 'PreconnectToSearch', 'AimServerRequestOnStartupEnabled', 'OptimizationHints', 'MediaRouter'];

/**
 * 人が見ない、アドレスバーの候補の画面（chrome://omnibox-popup.top-chrome/ と、その AI モードの版）を止める機能名。Chromium 156 は、文脈を作るたびに、
 * この 2 つを裏で読み込み、描画のプロセスを 1 つ余分に使う（空のページの描画で、CPU の約 1.5 秒のうち約 1 秒が、これだった。2026-12-30 に実測）。
 * 名前の無い版では無視される。ページから見える値は変わらない。戻っていないことは browser_hidden_ui.test.ts が確かめる（イメージの Chromium でも。scripts/verify-image.sh の 21）
 */
const HIDDEN_UI_FEATURES = ['WebUIOmniboxPopup', 'WebUIOmniboxAimPopup'];

/**
 * SORA_BROWSER_LOW_MEMORY（既定は無効。呼び出しのたびに読む）。true・1・on・yes（大文字小文字・前後の空白は問わない）で、Chromium を
 * 低メモリ端末のモード（--enable-low-end-device-mode）で起動する。描画中のピークの PSS 合計が、ページを 1 つずつ開いて
 * 約 18%・3 ページ同時で約 14% 下がる（同梱の Chromium 156 で実測）。待機中の常駐量は変わらない。
 * 指紋で変わるのは navigator.deviceMemory（8 → 2）だけだが、既定は変えない（使うかどうかは運用者が決める）。
 * それ以外の値（不正な値を含む）は無効。
 */
export function isBrowserLowMemory(env?: Env): boolean {
  return envBool('SORA_BROWSER_LOW_MEMORY', env);
}

/** サンドボックスを試した結果を、プロセスで 1 回だけ決める（browser_launch_plan.ts の SandboxFallback）。 */
const sandboxFallback = new SandboxFallback();

/** 直近に起動した Chromium のサンドボックスの状態。起動する前は unknown。 */
export function browserSandboxStatus(): 'on' | 'off' | 'unknown' {
  return sandboxFallback.status();
}

const warnedLaunchMessages = new Set<string>();
function warnLaunchOnce(message: string): void {
  if (warnedLaunchMessages.has(message)) return;
  warnedLaunchMessages.add(message);
  console.warn(`[Sora] ${message}`);
}

function readSelfStatus(): string | undefined {
  try {
    return readFileSync('/proc/self/status', 'utf8');
  } catch {
    return undefined; // Linux 以外
  }
}

/**
 * 起動の計画の入力（Sora 自身の uid・起動用バイナリの有無・capability・プロファイルの作り方）。本番は実際の環境を読む。
 * テストが、root・起動用バイナリありの環境を作って、番号（slot）が uid に届くことを確かめるために、差し替えられる
 */
export const launchProbe = {
  currentUid: (): number | undefined => (typeof process.getuid === 'function' ? process.getuid() : undefined),
  launcherExists: (): boolean => CHROME_EXECUTABLE_PATH !== undefined && existsSync(DEFAULT_LAUNCHER),
  missingCapabilities: (): string[] => missingDropCapabilities(readSelfStatus()),
  makeProfileDir: createProfileDir,
  /** 番号を手放す前の、uid のプロセスの確認（browser_reap.ts） */
  reap: (uid: number): Promise<boolean> => reapUid(uid),
};

/** 起動の計画（別の uid に落とすか・サンドボックス）。slot は、tenant ごとのブラウザの番号（基準の uid + 番号に落とす） */
function planLaunch(slot: number | undefined): ReturnType<typeof planBrowserLaunch> {
  return planBrowserLaunch({
    currentUid: launchProbe.currentUid(),
    launcherExists: launchProbe.launcherExists(),
    nodeEnv: envStr('NODE_ENV'),
    // --cap-drop=ALL のコンテナでは、uid を落とせない（chown・setuid が EPERM）。落とせないときは、従来どおり起動する
    missingCapabilities: launchProbe.missingCapabilities(),
    // tenant ごとのブラウザは、基準の uid + 番号（別の tenant のプロセスが、同じ uid にならない）
    slot,
  });
}

/**
 * strict の起動の検査: tenant ごとの Chromium を、別の uid に落とせるか、ブラウザとの接続がパイプか（実際の環境で。設計 2。段階 8）。問題を返す。
 * 接続がポートだと、Chromium は 127.0.0.1 の TCP で待ち受け、同じコンテナの別の uid（ほかの tenant）のプロセスから操作できてしまう。
 * Chromium が無いときは検査しない（ブラウザを使えないので、落とす先も、接続も無い）。番号の数は strict の上限で調べる。
 */
export function strictBrowserLaunchProblems(
  env: Env = process.env,
  chromiumAvailable: boolean = CHROME_EXECUTABLE_PATH !== undefined,
  bunVersion: string = Bun.version,
): string[] {
  if (!chromiumAvailable) return [];
  const problems = strictLaunchProblems({
    env,
    currentUid: launchProbe.currentUid(),
    launcherExists: launchProbe.launcherExists(),
    nodeEnv: envStr('NODE_ENV'),
    missingCapabilities: launchProbe.missingCapabilities(),
    processMax: strictBrowserProcessMax(env),
  });
  if (browserCdpMode(env, bunVersion) !== 'pipe') {
    problems.push(
      'SORA_ISOLATION=strict では、ブラウザとの接続をパイプにする必要があります（SORA_BROWSER_PIPE=false は使えません。Bun が 1.4.4 未満のときも、既定がポートになるので、Bun を上げるか、SORA_BROWSER_PIPE=true にしてください）。ポートの接続は、127.0.0.1 の TCP で待ち受けるので、同じコンテナのほかの利用者の uid のプロセスから、Chromium を操作できてしまいます',
    );
  }
  return problems;
}

/** 番号（slot）のプロセスが落とす uid。uid を分けていないとき（落とさない・計画が決まらない）は undefined */
export function slotUid(slot: number): number | undefined {
  try {
    return planLaunch(slot).plan.drop?.uid;
  } catch {
    return undefined;
  }
}

/** 共有・専用のどちらの Chromium も、ここで起動する。 */
async function launchStealthChromium(proxy: string | undefined, bypass: string | undefined, slot?: number, owner?: string): Promise<Browser> {
  // 名乗る版は、静的取得の native が持つプロファイルで決まる。先に読み込まないと、native に無い版を名乗り、静的取得と食い違う
  await (await import('./http_fetcher.js')).getWreqModule();
  const userAgent = await stealthUserAgent();
  const profileMajor = await alignedProfileMajor();
  const args = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    // --disable-gpu は付けない: WebGLコンテキスト自体が取得不能になり
    // (canvas.getContext('webgl') が null)、bot対策サイトの検出項目になる。
    // SwiftShaderソフトウェアレンダリングで代替され、実測でパフォーマンス
    // 悪化もない（誤差範囲でむしろ僅かに高速）。
    '--disable-blink-features=AutomationControlled',
    '--window-size=1920,1080',
    // WebRTC に、UDP を直接送らせない。ページは RTCPeerConnection（STUN・TURN・ICE の候補）で任意の宛先へ UDP を送れ、出口のゲートウェイ・
    // プロキシ・ページの通信の検査のどれも通らない（内部の宛先への到達と、プロキシ運用の実 IP の漏れ）。以前の --force-webrtc-ip-handling-policy は、
    // Chromium 148・156 では効かなかった（指定なしと同じ）。効くことは browser_webrtc_udp.test.ts が確かめる
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    // navigator.language(s)・Worker・別オリジンの iframe・Accept-Language（Chrome と同じ位置）まで Chromium 自身が揃える。
    // JS で上書きすると getter が native でなくなり、Worker や iframe には届かない。静的取得の ACCEPT_LANGUAGE と同じ並び。
    '--accept-lang=ja-JP,ja,en-US,en',
    // ヘッドレスは hover / pointer が none になる。デスクトップのマウスに揃える。
    '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
    // ページと関係なく、自分から Google へ出す通信を止める（QUIET_SWITCHES・QUIET_FEATURES）
    ...QUIET_SWITCHES,
    // TLS の ClientHello と Accept を、静的取得（wreq-js の、名乗る版のプロファイル）に揃える（理由は WREQ_ALIGN_FEATURES）。自分から出す通信の機能名も、同じ 1 つにまとめる
    `--disable-features=${[...wreqAlignDisabledFeatures(profileMajor), ...QUIET_FEATURES, ...HIDDEN_UI_FEATURES].join(',')}`,
  ];
  if (userAgent) args.push(`--user-agent=${userAgent}`);
  // 出口のゲートウェイを使うときは、すべての通信を、ゲートウェイに通す（使うときに、初めて起動する）。使わないときは、運用者のプロキシを、そのまま渡す。
  // tenant ごとのプロセスは、番号ごとの受け口を使う（Chromium はプロキシに資格情報を送れないので、受け口で、その tenant の接続と数える）
  const gateway = !isEgressGatewayEnabled()
    ? undefined
    : slot !== undefined && owner !== undefined
      ? await egressEndpointForSlot(slot, owner)
      : await getEgressGateway();
  args.push(...browserProxyArgs({ gateway, proxy, bypass }));
  if (!gateway) args.push(...browserLocalNetworkArgs());
  if (isBrowserLowMemory()) args.push('--enable-low-end-device-mode');

  // root の Sora 本体から、別の uid に落として起動するか・Chromium のサンドボックスを使うか（browser_launch_plan.ts）。
  // 落とすには、起動用バイナリに伝える、本物の Chromium の場所が要る
  const chromePath = CHROME_EXECUTABLE_PATH;
  const { plan, warnings } = planLaunch(slot);
  for (const warning of warnings) warnLaunchOnce(warning);
  if (slot !== undefined && plan.drop === null) {
    warnLaunchOnce('tenant ごとにブラウザのプロセスを分けているが、uid は分けられない（root で起動用バイナリがあり、uid を落とす capability が足りているときだけ分けられる）。ほかの tenant のプロセスの /proc・プロファイルには、同じ uid から届きうる');
  }
  const drop = plan.drop && chromePath ? { ...plan.drop, chromePath } : null;

  const launchOnce = async (sandbox: boolean): Promise<Browser> => {
    // puppeteer は、userDataDir を渡さないと、起動した側（root）の所有で作るので、落とした Chromium は書けない。自分で作る
    const profile = drop ? launchProbe.makeProfileDir(drop) : undefined;
    try {
      const browser = await puppeteer.launch({
        executablePath: drop ? drop.launcher : chromePath,
        headless: true,
        // CDP の繋ぎ方（パイプか TCP のデバッグポートか）は browserCdpMode を参照。
        pipe: browserCdpMode() === 'pipe',
        args: sandbox ? withoutNoSandbox(args) : args,
        // Puppeteerがデフォルト付与するフラグのうち、一般ユーザー環境に不自然な差分を除去
        // （Patchright方式に倣った近似化）。--enable-automation は navigator.webdriver を
        // true にする一因（実測で確認済み）。--disable-popup-blocking/--disable-default-apps
        // は通常のブラウザでは有効な設定で、無効化されていること自体が検出材料になりうる。
        ignoreDefaultArgs: ['--enable-automation', '--disable-popup-blocking', '--disable-default-apps'],
        downloadBehavior: DENY_DOWNLOADS,
        ...(profile ? { userDataDir: profile } : {}),
        // コンテナは UTC のため、ロケールが ja-JP でも時刻が UTC になる。日本の IP と ja-JP に合わせる（Worker にも届く）。
        // 落とすときは、起動用バイナリに、本物の Chromium と落とし先を伝える（起動用バイナリが消してから Chromium を exec する）。HOME は、書ける場所にする
        env:
          drop && profile
            ? {
                ...chromiumEnv(),
                HOME: profile,
                SORA_LAUNCH_EXEC: drop.chromePath,
                SORA_LAUNCH_UID: String(drop.uid),
                SORA_LAUNCH_GID: String(drop.gid),
              }
            : chromiumEnv(),
      });
      if (!gateway) await guardBrowserDocuments(browser);
      // プロファイルは、Chromium が終わってから消す（終わる途中で書き込まれると、消し損なう）
      if (profile) {
        const child = browser.process();
        if (!child || child.exitCode !== null || child.signalCode !== null) removeProfileDir(profile);
        else child.once('exit', () => removeProfileDir(profile));
      }
      return browser;
    } catch (error) {
      if (profile) removeProfileDir(profile);
      throw error;
    }
  };
  return sandboxFallback.launch(plan.sandbox, launchOnce, warnLaunchOnce);
}

export function isSharedBrowserConnected(): boolean {
  return sharedBrowser.connected || browserPool.anyConnected();
}

/** 共有ブラウザと、tenant ごとのブラウザのすべてを閉じる（起動の最中なら、完了を待ってから閉じる）。閉じたあとも、getBrowser() で起動し直せる */
export async function closeSharedBrowser(): Promise<void> {
  await Promise.all([sharedBrowser.close(), browserPool.closeAll()]);
}

/**
 * Chromium の無操作終了。常駐させると約700MB（実測、7プロセス）を占有し続けるため、最後に取得されてから
 * SORA_BROWSER_IDLE_TTL_MS（既定 5 分、0 で無効）使われなければ閉じる。次回の getBrowser() で自動再起動する。
 * 開いているコンテキスト/ページ（ブラウザセッション・追跡・SNS 取得）やセマフォ保持中は使用中とみなす。
 * tenant ごとのブラウザ（`strict`）は、これより短い browserProcessIdleMs（既定 1 分）で閉じる。
 */
/** 呼び出しのたびに読む。不正な値は既定の 5 分（以前は 0 = 閉じない、になっていた）。 */
export function browserIdleTtlMs(): number {
  return envInt('SORA_BROWSER_IDLE_TTL_MS');
}

/**
 * 枠を取ったあとに数える（呼んだ tenant。tenant ごとのブラウザのとき、その tenant のブラウザの回数になる）。
 * public の取得は、getBrowser と同じく、呼んでいる利用者のプロセスに数える（resourceTenant）
 */
export function recordBrowserUsage(tenantId?: string): void {
  if (perTenantBrowsersEnabled()) browserPool.recordUsage(resourceTenant(tenantId ?? 'legacy'));
  else sharedBrowser.recordUsage();
}

/** 全体が空いたときに、使った回数が多いブラウザを閉じる（長く動かした Chromium のメモリの増えを戻す。次の getBrowser() で起動し直す） */
export function maybeRotateSharedBrowser(): void {
  if (browserSemaphore.activeCount !== 0) return;
  sharedBrowser.rotateIfWorn();
  browserPool.rotateWorn();
}

/**
 * ブラウザ同時実行数の既定値。bun 本体 + Chromium の常駐に約700MB、1ページあたり約300MB を見込み、
 * 利用可能メモリから導く（1〜5）。メモリ不明なら従来の 5。SORA_BROWSER_MAX_CONCURRENCY 明示時はそちらが優先。
 * ponytail: 1ページ300MBは目安。実測で外れるなら係数を調整する。
 */
export function defaultBrowserConcurrency(memBytes: number | undefined): number {
  if (memBytes === undefined) return 5;
  const MB = 1024 * 1024;
  return Math.max(1, Math.min(5, Math.floor((memBytes / MB - 700) / 300)));
}

/** cgroup (v2/v1) のメモリ上限と搭載メモリの小さい方（memory_limit.ts。試験はここからも読む） */
export { detectMemoryLimitBytes };

/**
 * SORA_BROWSER_MAX_CONCURRENCY の解釈。正の整数ならそれ（50 を超える値は 50。頭打ちは登録簿の cap）、それ以外（未設定・数値でない・0 以下）はメモリからの既定値。
 * 数値でない値をそのまま使うとセマフォの上限が NaN になり、ブラウザ描画が永久に待つため。
 */
export function resolveBrowserConcurrency(raw: string | undefined, memBytes: number | undefined): number {
  return envInt('SORA_BROWSER_MAX_CONCURRENCY', { SORA_BROWSER_MAX_CONCURRENCY: raw }) ?? defaultBrowserConcurrency(memBytes);
}

/** 枠の待ち行列の方針。水準（SORA_ISOLATION）の値を、枠を取るたびに読む（設計 6。穴 25） */
export function browserQueuePolicy(): QueuePolicy {
  const lim = limits();
  return { perTenant: lim.browserQueuePerTenant, total: lim.browserQueueTotal, waitMs: lim.browserQueueWaitMs, sharePercent: lim.browserTenantSharePercent };
}

/** 同時に動かすブラウザの数（モジュールの読み込み時に決める）。使い終わったら、共有ブラウザを入れ替える */
export const browserSemaphore = new SimpleSemaphore(resolveBrowserConcurrency(envRaw('SORA_BROWSER_MAX_CONCURRENCY'), detectMemoryLimitBytes()), {
  policy: browserQueuePolicy,
  onIdle: maybeRotateSharedBrowser,
});


export const BLOCKED_TRACKER_DOMAINS = [
  'google-analytics.com',
  'googletagmanager.com',
  'doubleclick.net',
  'appsflyer.com',
  'sentry.io',
  'cookieyes.com',
  'facebook.net',
  'clarity.ms',
  'adservice.google.',
  'pagead2.googlesyndication.com',
];

/** 一覧のホストか（そのもの・その下のホスト）。末尾が . の項目（adservice.google.）は、その名前で始まるホスト（国ごとのドメイン）とその下 */
function isBlockedTrackerHost(host: string): boolean {
  return BLOCKED_TRACKER_DOMAINS.some((d) => (d.endsWith('.') ? host.startsWith(d) || host.includes(`.${d}`) : host === d || host.endsWith(`.${d}`)));
}


/**
 * Chromium がページの要求の書き換え（continue の headers）で断る名前（手元の 148 と、配布イメージの 156 の実測）。1 つでも混ざると、その要求が失敗する。
 * このほか、proxy- で始まる名前、値が upgrade の connection、メソッドを書き換える系で値に CONNECT・TRACE・TRACK があるもの（156）も断る
 */
const BROWSER_REFUSED_HEADER_NAMES: ReadonlySet<string> = new Set(['content-length', 'cookie2', 'host', 'keep-alive', 'set-cookie', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

/** ブラウザの要求に付けられるヘッダーか。名前が token でないもの・タブ以外の制御文字を含む値も付けない（要求が失敗するか、値が壊れる） */
function browserCanSendHeader(name: string, value: string): boolean {
  const lower = name.toLowerCase();
  return HEADER_NAME.test(name) && !hasControlCharacter(value)
    && !BROWSER_REFUSED_HEADER_NAMES.has(lower) && !lower.startsWith('proxy-')
    && !(lower === 'connection' && value.trim().toLowerCase() === 'upgrade')
    && !(/^x-(http-method|http-method-override|method-override)$/.test(lower) && /(^|,)\s*(connect|trace|track)\s*(,|$)/i.test(value));
}

/** 呼び出し側のヘッダーのうち、ブラウザの要求から外すものの名前（User-Agent は、もともと付けないので数えない） */
export function unsendableBrowserHeaderNames(headers: Record<string, string> | undefined): string[] {
  return Object.entries(headers ?? {})
    .filter(([name, value]) => name.toLowerCase() !== 'user-agent' && !browserCanSendHeader(name, value))
    .map(([name]) => name);
}

/**
 * 利用者の指定した URL を、ブラウザで開いてよい形にする。通すのは http・https だけ。ほかの種類の URL は、ブラウザの内部の画面（chrome:・devtools: など）や
 * サーバー側のファイル（file:）を読んだり、任意の JavaScript の実行の禁止を抜けたり（javascript:）できる。chrome: と javascript: は、ページの要求の割り込み
 * （setupPageSecurity）を通らないので、goto の前にここで断る。返すのは読み直した形で、goto にはこれを渡す（確かめた URL と、ブラウザが読む URL をそろえる）
 */
export function toBrowserUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ScrapeInputError('ブラウザで開く url が、URL として読めません（http・https の URL を指定してください）');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ScrapeInputError(`ブラウザで開けるのは http・https の URL だけです（指定された種類: ${parsed.protocol}）`);
  }
  return parsed.href;
}

/**
 * ブラウザの要求の宛先の検査（ページの要求の割り込みと、ブラウザ全体の文書の要求の割り込みが使う）。通すなら undefined、断るなら理由。
 * data:・blob:・about: は通す。http・https のほかは断る。内部の宛先を許す設定で外すのは、宛先の検査だけ。
 * 内部・遮断する名前と IP、内部の IP に解決される名前は断る。名前を解決できないときは、ブラウザが手元で名前を引いて直接つなぐなら断る
 */
async function browserRequestDenial(url: string): Promise<'blockedbyclient' | 'accessdenied' | 'namenotresolved' | undefined> {
  if (url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('about:')) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'blockedbyclient';
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return 'blockedbyclient';
  if (envBool('SORA_FETCH_ALLOW_PRIVATE_NETWORK')) return undefined;
  const host = parsed.hostname.toLowerCase().trim().replace(/^\[|\]$/g, '');
  if (deniesHost(host)) return 'accessdenied';

  // キャッシュ付きホスト検証
  const now = Date.now();
  if (dnsValidated(host, now)) return undefined;
  const addresses = await dnsPromises.lookup(host, { all: true }).catch(() => []);
  if (addresses.length === 0) {
    // 名前を解決できない（失敗か、答えが空）。ブラウザが、手元で名前を引いて直接つなぐときは、検査を抜けさせない
    if (!browserResolvesLocally(host)) return undefined;
    countPrecheckDenied('dns');
    return 'namenotresolved';
  }
  if (addresses.some((addr) => deniesHost(addr.address))) return 'accessdenied';
  rememberDnsValidation(host, addresses.map((a) => a.address), now);
  return undefined;
}

/** browserRequestDenial の理由を、CDP（Fetch.failRequest）の errorReason にする */
const CDP_ERROR_REASONS = { blockedbyclient: 'BlockedByClient', accessdenied: 'AccessDenied', namenotresolved: 'NameNotResolved' } as const;

/**
 * 出口のゲートウェイを使わないブラウザ（standard）の、ページの要求の割り込み（setupPageSecurity）が届かない通信を、Sora の IP の方針で止める。
 * ページの割り込みは、Sora が開いたページの要求しか見えない。ページが開いた新しいページ（ポップアップ・target=_blank・window.open。Sora の evaluate も、
 * ページに利用者の操作の扱いを与える）の最初の文書の要求と、Service Worker の clients.openWindow・prerender の文書は、別のページの要求なので、通る。
 * そこで、ブラウザ全体の要求の割り込み（ブラウザの target の Fetch）で、文書の要求だけを、ページと同じ検査に通す（文書だけなので、副要求の往復は増えない）。
 * Service Worker・Worker の fetch と WebSocket は、Chromium のローカルネットワークの守り（browserLocalNetworkArgs）が、接続した IP で止める。
 * 割り込みを始められなければ、警告して続ける（setupPageSecurity と同じ）。ゲートウェイを使うとき（strict）は、ゲートウェイがすべての通信を検査するので、使わない
 */
export async function guardBrowserDocuments(browser: Browser): Promise<void> {
  try {
    const session = await browser.target().createCDPSession();
    session.on('Fetch.requestPaused', (event) => {
      void browserRequestDenial(event.request.url)
        .then((denied) => (denied ? session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: CDP_ERROR_REASONS[denied] }) : session.send('Fetch.continueRequest', { requestId: event.requestId })))
        .catch(() => session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Failed' }).catch(() => {}));
    });
    await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] });
  } catch (err) {
    console.warn('[Sora] Warning: Failed to set request interception for new pages:', err);
  }
}

/**
 * Chromium のローカルネットワークの守り（公開の IP のページから、ローカル・ループバックの宛先への要求を止める。WebSocket・Service Worker・Worker の通信も、
 * 接続した IP で止まる）に、Sora が断る範囲（ループバックのほか。Chromium が公開とみなす 168.63.129.16・100.64/10・198.18/15・NAT64 なども）を、ローカルとして教える。
 * 書き方は `<CIDR>=local`（IPv6 は `[<アドレス>]/<長さ>`）で、先に一致したものが使われ、読めない項目は飛ばされる（Chromium 148・156 で実測。古い版では効かないことがある）。
 * ゲートウェイを使うとき（strict）は、付けない（ゲートウェイが検査する）
 */
export function browserLocalNetworkArgs(cidrs: readonly string[] = blockedNonLoopbackCidrs()): string[] {
  const entry = (cidr: string) => {
    const [address, bits] = cidr.split('/');
    return `${address.includes(':') ? `[${address}]` : address}/${bits}=local`;
  };
  return [`--ip-address-space-overrides=${cidrs.map(entry).join(',')}`];
}

/** Headless Chromium のページ内サブリクエストに対する SSRF 防御 & 不要リソース高速遮断 */
export async function setupPageSecurity(
  page: Page,
  /** true なら画像・Web フォントも遮断する。関数なら要求のたびに呼ぶ（セッションで、あとから画像が要るようになる場合） */
  blockMedia: boolean | (() => boolean) = false,
  /**
   * 呼び出し側が指定したヘッダー。origin と同じオリジンへの要求には全部付ける。
   * 別のオリジンには、本体のページの移動（転送・遷移）だけに、資格情報でないものを付ける（資格情報のヘッダーと、ほかのオリジンへの副要求には付けない）。
   * User-Agent は付けない（navigator.userAgent と sec-ch-ua はステルスの値のままなので、要求のヘッダーだけ替えると食い違い、ボット対策に見分けられる）。
   * ブラウザが送れないもの（unsendableBrowserHeaderNames）も付けない
   */
  scopedHeaders?: { origin: string; headers: Record<string, string> },
): Promise<void> {
  const lowercased = (headers: [string, string][]) => Object.fromEntries(headers.map(([name, value]) => [name.toLowerCase(), value]));
  const callerHeaders = Object.entries(scopedHeaders?.headers ?? {}).filter(([name, value]) => name.toLowerCase() !== 'user-agent' && browserCanSendHeader(name, value));
  const allHeaders = scopedHeaders && lowercased(callerHeaders);
  const navigationHeaders = scopedHeaders && lowercased(callerHeaders.filter(([name]) => !isSensitiveHeaderName(name)));
  try {
    await page.setRequestInterception(true);
    page.on('request', async (req) => {
      // continue・abort は失敗することがある。必ず await して、下の catch で受ける（待たずに返すと try を抜け、受け止めない失敗になる）
      try {
        const reqUrlStr = req.url();
        const resourceType = req.resourceType();
        const sameOrigin = scopedHeaders !== undefined && URL.canParse(reqUrlStr) && new URL(reqUrlStr).origin === scopedHeaders.origin;
        const extra = sameOrigin ? allHeaders : req.isNavigationRequest() && req.frame() === page.mainFrame() ? navigationHeaders : undefined;
        const proceed = () => req.continue(extra && Object.keys(extra).length > 0 ? { headers: { ...req.headers(), ...extra } } : undefined);

        // 動画・音声・3Dモデル・広告トラッカーは帯域・メモリ保護のため常時高速遮断。ページそのもの（主のフレームの文書）は止めない。
        // 一覧はホスト名（そのもの・その下のホスト）で、拡張子はパスで比べる（URL 全体で比べると、クエリなどに語を含むだけの URL も止まる）
        const isMainDocument = resourceType === 'document' && req.isNavigationRequest() && req.frame() === page.mainFrame();
        const target = URL.canParse(reqUrlStr) ? new URL(reqUrlStr) : undefined;
        if (
          !isMainDocument &&
          (resourceType === 'media' ||
            /\.(gltf|glb|obj|fbx|mp4|webm|m4v|m4a|mp3|ogg|wav|flac)$/i.test(target?.pathname ?? '') ||
            isBlockedTrackerHost(target?.hostname ?? ''))
        ) {
          return await req.abort('blockedbyclient');
        }

        // スクリーンショット非要求時 (blockMedia=true) は画像・Webフォントも追加遮断
        if ((typeof blockMedia === 'function' ? blockMedia() : blockMedia) && ['image', 'font'].includes(resourceType)) {
          return await req.abort('blockedbyclient');
        }

        const denied = await browserRequestDenial(reqUrlStr);
        return await (denied ? req.abort(denied) : proceed());
      } catch {
        // 扱えていない要求は中止する。中止の失敗（ページが閉じた後など）も、ここで受ける
        try {
          await req.abort('failed');
        } catch {}
      }
    });
  } catch (err) {
    console.warn('[Sora] Warning: Failed to set request interception for page security:', err);
  }
}

/** ブラウザで描画した HTML の大きさ（UTF-8 のバイト数）とスクリーンショット（base64 の長さ）の上限。静的な取得の本文の上限（DEFAULT_MAX_BODY_BYTES）と同じ。試験が小さくする */
export const renderedHtmlSettings = { maxBytes: DEFAULT_MAX_BODY_BYTES };

/** スクリーンショット（base64）。上限（renderedHtmlSettings）を超えたら、切り詰めずに BodyTooLargeError（描画した HTML と同じく、取得の失敗） */
export function screenshotWithinLimit(data: string): string {
  if (data.length <= renderedHtmlSettings.maxBytes) return data;
  incrementSecurityCounter('sora_response_size_abort_total');
  throw new BodyTooLargeError(`スクリーンショット（base64 で ${data.length} バイト）が、上限（${renderedHtmlSettings.maxBytes / (1024 * 1024)}MB）を超えています`);
}

// スクリーンショットの CDP の返事は、base64 の上限まで読む（撮る前に、範囲の画素の予算も確かめる。captureScreenshot）
largeReplies.set('{"method":"Page.captureScreenshot"', () => renderedHtmlSettings.maxBytes + REPLY_ENVELOPE_BYTES);

/**
 * スクリーンショット（base64 の PNG）を撮る、ただ 1 つの場所。撮る範囲は、ページから切り離した世界で決める（selector は、その要素の箱。
 * fullPage は、内容の全体。どちらでもなければ、いまの画面）。範囲の画素の数が予算（上限のバイト数と同じ数。1920 幅なら高さ 16,384 まで）を超えたら、
 * 撮らずに BodyTooLargeError。撮ったものも、base64 の上限で確かめる（予算の内でも、乱数のような画素は上限を超える。CDP の返事も、その上限で切る）。
 * 大きすぎるとき（BodyTooLargeError）のほか、撮れなかったら（要素が無い・見えない・撮影の失敗）undefined
 */
export async function captureScreenshot(page: Page, target: { selector: string } | { fullPage: boolean }): Promise<string | undefined> {
  try {
    const area = await isolatedRealm(page).evaluate(
      ([selector, fullPage]: [string, boolean]) => {
        const scale = window.devicePixelRatio || 1;
        const offset = () => ({ x: window.visualViewport?.pageLeft ?? window.scrollX, y: window.visualViewport?.pageTop ?? window.scrollY });
        if (selector) {
          const el = document.querySelector(selector);
          if (!el || el.getClientRects().length === 0) return null;
          el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          const rect = el.getBoundingClientRect();
          const { x, y } = offset();
          return { x: rect.x + x, y: rect.y + y, width: rect.width, height: rect.height, scale };
        }
        if (fullPage) {
          const root = document.scrollingElement ?? document.documentElement;
          return { x: 0, y: 0, width: root.scrollWidth, height: root.scrollHeight, scale };
        }
        return { ...offset(), width: window.innerWidth, height: window.innerHeight, scale };
      },
      ['selector' in target ? target.selector : '', 'fullPage' in target && target.fullPage] as [string, boolean],
    );
    if (!area || !(area.width > 0 && area.height > 0)) return undefined;
    const pixels = Math.ceil(area.width * area.scale) * Math.ceil(area.height * area.scale);
    if (pixels > renderedHtmlSettings.maxBytes) {
      incrementSecurityCounter('sora_response_size_abort_total');
      throw new BodyTooLargeError(`スクリーンショットの範囲（${Math.ceil(area.width)}×${Math.ceil(area.height)}）が、画素の予算（${renderedHtmlSettings.maxBytes} 画素）を超えるので、撮りませんでした`);
    }
    const { x, y, width, height } = area;
    // 要素と全体は、測った範囲だけを撮る（ページは、測ったあとに大きくなれる）。いまの画面の大きさは、Sora が決めている
    const data = await page.screenshot('selector' in target || target.fullPage ? { encoding: 'base64', clip: { x, y, width, height }, captureBeyondViewport: true } : { encoding: 'base64' });
    return screenshotWithinLimit(data);
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw error;
    if (errorMessage(error)?.includes(CDP_REPLY_TOO_LARGE)) throw new BodyTooLargeError(`スクリーンショットが、上限（${renderedHtmlSettings.maxBytes / (1024 * 1024)}MB）を超えています`);
    return undefined;
  }
}

/** ページの中で作った HTML と、その大きさ（CDP が送る JSON の文字列のバイト数。measured）。上限を超えたら、html は送らない */
type MeasuredHtml = { bytes: number; html?: string };

/** CDP の返事の、値のほかの部分（id・sessionId・型の名前など）に見込む大きさ（バイト） */
const REPLY_ENVELOPE_BYTES = 64 * 1024;

/**
 * 別の世界で大きさを測ってから、上限の内の HTML・文を返す関数。CDP の返事の上限（4MB）を、上限（renderedHtmlSettings）と包みの分まで広げる。
 * 大きさは、CDP が送る形（JSON の文字列）で、Chrome が書くとおりに数える: 表示できる ASCII の字と DEL は 1 バイト、" と \ と改行・タブ・\r・\b・\f は 2 バイト、
 * ほかの制御文字と ASCII でない字（UTF-16 の 1 単位）は \uXXXX の 6 バイト（UTF-8 のバイト数より小さくならない）。
 * 測る式は、関数ごとに書く（関数はページから切り離した世界に写して動かすので、外の関数を呼べない）。先頭は、puppeteer が書く Runtime.callFunctionOn の命令と、この関数の字
 */
function measured<F extends (arg: never) => unknown>(fn: F): F {
  largeReplies.set(`{"method":"Runtime.callFunctionOn","params":{"functionDeclaration":${JSON.stringify(fn.toString()).slice(0, -1)}`, () => renderedHtmlSettings.maxBytes + REPLY_ENVELOPE_BYTES);
  return fn;
}

/** 上限を超えた HTML は、静的な取得で本文が上限を超えたときと同じく、失敗にする（CDP には大きさの上限が無く、本文の予算にも数えないので、本体へ送らない） */
function takeMeasuredHtml(measured: MeasuredHtml): string {
  if (measured.html !== undefined) return measured.html;
  incrementSecurityCounter('sora_response_size_abort_total');
  throw new BodyTooLargeError(`ブラウザで描画したページの HTML（CDP で送る形で ${measured.bytes} バイト）が、本文の上限（${renderedHtmlSettings.maxBytes / (1024 * 1024)}MB）を超えています`);
}

/**
 * ページの JavaScript から切り離された世界（puppeteer の isolatedRealm。page.title() と同じ）で、fn を動かす。DOM は同じで、Blob・outerHTML などは、
 * ページが書き換えたものでなく本物を使う（ページの世界で測ると、ページが Blob の size や outerHTML を偽って、上限をすり抜けられる）
 */
export type Realm = { evaluate<A, R>(fn: (arg: A) => R, arg: A): Promise<Awaited<R>> };
export const isolatedRealm = (page: Page): Realm => (page.mainFrame() as unknown as { isolatedRealm(): Realm }).isolatedRealm();

/** 題名（title）か本文の文（body の innerText）。HTML と同じく、別の世界で大きさを測り、上限（renderedHtmlSettings）を超えたら、本体へ送らずに BodyTooLargeError */
export async function pageText(page: Page, what: 'title' | 'bodyText'): Promise<string> {
  const text = await isolatedRealm(page).evaluate(measured(([which, max]: [string, number]): MeasuredHtml => {
    const html = which === 'title' ? document.title : (document.body?.innerText ?? '');
    const plain = html.replace(/[^\x20\x21\x23-\x5b\x5d-\x7f]/g, '').length;
    const short = html.replace(/[^"\\\b\t\n\f\r]/g, '').length;
    const bytes = 2 + plain + 2 * short + 6 * (html.length - plain - short); // CDP が送る JSON の文字列の大きさ（measured）
    return bytes > max ? { bytes } : { bytes, html };
  }), [what, renderedHtmlSettings.maxBytes] as [string, number]);
  return takeMeasuredHtml(text);
}

/** page.content() と同じ HTML。大きさはページの中で測り、上限（renderedHtmlSettings）を超えたら、本体へ送らずに BodyTooLargeError */
export async function renderedHtml(page: Page): Promise<string> {
  const html = await isolatedRealm(page).evaluate(measured((max: number): MeasuredHtml => {
    let html = '';
    for (const node of Array.from(document.childNodes)) html += node === document.documentElement ? document.documentElement.outerHTML : new XMLSerializer().serializeToString(node);
    const plain = html.replace(/[^\x20\x21\x23-\x5b\x5d-\x7f]/g, '').length;
    const short = html.replace(/[^"\\\b\t\n\f\r]/g, '').length;
    const bytes = 2 + plain + 2 * short + 6 * (html.length - plain - short); // CDP が送る JSON の文字列の大きさ（measured）
    return bytes > max ? { bytes } : { bytes, html };
  }), renderedHtmlSettings.maxBytes);
  return takeMeasuredHtml(html);
}

/**
 * 画面上に非表示となっている不要ノード（CSS display:none, visibility:hidden, hidden属性, aria-hidden等）を
 * 剪定（Prune）した HTML を返し、LLM誤読・ハルシネーションを防ぐ。
 * 剪定するのは DOM の写しだけ。ページの DOM は変えない（browser_action のセッションでは、hidden の input や閉じたメニューを、次の操作が使う）。
 * 剪定に失敗したら undefined。写しが上限（renderedHtmlSettings）を超えたら、本体へ送らずに BodyTooLargeError
 */
export async function pruneInvisibleElements(page: Page): Promise<string | undefined> {
  let pruned: MeasuredHtml | undefined;
  try {
    if (page.isClosed()) return;
    pruned = await isolatedRealm(page)
      .evaluate(measured((max: number): MeasuredHtml | undefined => {
        try {
          const root = document.documentElement.cloneNode(true) as HTMLElement;
          const allElements = Array.from(document.body?.querySelectorAll('*') ?? []);
          const outputElements = Array.from(root.querySelector('body')?.querySelectorAll('*') ?? []);
          // 1. 標準的な不可視・テンプレート要素の先行除去
          const staticTags = root.querySelectorAll('noscript, template, [hidden]');
          staticTags.forEach((el) => {
            try {
              el.remove();
            } catch {}
          });

          // 2. DOMツリーの走査とComputed Styleによる不可視要素の剪定（見た目はページの要素で調べ、写しの同じ位置の要素を外す）
          if (!document.body) return;
          for (const [index, el] of allElements.entries()) {
            const output = outputElements[index];
            if (!output || !root.contains(output)) continue;

            const tag = el.tagName.toLowerCase();
            // script, style, link, meta 等はパーサー処理（JSON-LD等）のために維持
            if (['script', 'style', 'meta', 'link', 'title'].includes(tag)) continue;

            try {
              const style = window.getComputedStyle(el);
              if (
                style.display === 'none' ||
                style.visibility === 'hidden' ||
                style.visibility === 'collapse'
              ) {
                output.remove();
                continue;
              }

              if (el.getAttribute('aria-hidden') === 'true' && el.classList.contains('visually-hidden')) {
                output.remove();
              }
            } catch {}
          }
          const html = `<!DOCTYPE html>${root.outerHTML}`;
          const plain = html.replace(/[^\x20\x21\x23-\x5b\x5d-\x7f]/g, '').length;
          const short = html.replace(/[^"\\\b\t\n\f\r]/g, '').length;
          const bytes = 2 + plain + 2 * short + 6 * (html.length - plain - short); // CDP が送る JSON の文字列の大きさ（measured）
          return bytes > max ? { bytes } : { bytes, html };
        } catch {}
      }), renderedHtmlSettings.maxBytes)
      .catch(() => undefined);
  } catch {}
  return pruned && takeMeasuredHtml(pruned);
}
