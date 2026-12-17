import * as cheerio from 'cheerio';
import type { TrackingEvent, TrackingStatus } from '../types.js';
import { BodyTooLargeError } from '../../../net/safe_transport.js';
import { cleanTrackingNumber } from '../normalization.js';

export interface RenderedTrackPage {
  title: string;
  finalUrl: string;
  bodyText: string;
  html: string;
}

export interface RenderOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** 本文に現れたら取得完了とみなす正規表現。空ならDOM安定まで待つ。 */
  readyMarkers?: RegExp[];
  /** ブラウザの枠（同時に動かせる数）を数える利用者。結果は共有キャッシュに入るので、状態の分離には使わない。無ければ legacy */
  tenantId?: string;
}

/** 公式追跡ページをステルスChromiumで描画する。Chromiumなしは undefined（呼び出し側が案内へフォールバック）。 */
export async function renderTrackingPage(url: string, options: RenderOptions = {}): Promise<RenderedTrackPage | undefined> {
  const { signal, timeoutMs = 25000, readyMarkers = [], tenantId } = options;
  let engine: typeof import('../../../browser_engine.js');
  let stealth: typeof import('../../../browser_stealth.js');
  try {
    engine = await import('../../../browser_engine.js');
    stealth = await import('../../../browser_stealth.js');
  } catch {
    return undefined;
  }
  if (typeof engine.resolveChromiumPath === 'function' && !engine.resolveChromiumPath()) return undefined;
  // ブラウザの枠の下で開く（利用者ごとの公平な待ち行列。待っている間に中止されたら、待ちから外れる）
  const lease = await engine.browserSemaphore.acquire(tenantId, { signal });
  engine.recordBrowserUsage(tenantId);
  try {
    const { browser } = await engine.getBrowser(tenantId);
    const context = await engine.newBrowserContext(browser);
    try {
      const page = await context.newPage();
      await stealth.applyStealthEvasions(page);
      if (typeof engine.setupPageSecurity === 'function') await engine.setupPageSecurity(page, true);
      const failure = stealth.watchMainFrameFailure(page);
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.min(20000, timeoutMs) });
      const deadline = Date.now() + timeoutMs;
      let bodyText = '';
      /** 最後に本文を読み始めた文書（読んだあとで別の文書へ移ったら、失敗にする） */
      let readFrom = '';
      for (;;) {
        if (signal?.aborted) throw signal.reason ?? new DOMException('aborted', 'AbortError');
        try {
          readFrom = failure.document();
          bodyText = await engine.pageText(page, 'bodyText'); // ページから切り離した世界で、上限つきで読む
        } catch (error) {
          bodyText = '';
          if (error instanceof BodyTooLargeError) break; // 上限を超えるページは、待っても読めない（下の HTML も読めない）
        }
        if (readyMarkers.length === 0 || readyMarkers.some((re) => re.test(bodyText))) break;
        if (Date.now() >= deadline) break;
        await new Promise((r) => setTimeout(r, 800));
      }
      // HTML は、大きさの上限つきで読む。読めない・上限を超えたら空（呼び出し側は、読めなかったページとして案内に戻る）
      let html = '';
      try {
        html = await engine.renderedHtml(page);
      } catch {
        html = '';
      }
      let title = '';
      try {
        title = await engine.pageText(page, 'title');
      } catch {
        title = '';
      }
      // 開けなかったページ（Chrome の誤りの画面・途中で切れた文書・あとの移動の失敗・読んだあとで別の文書へ移った）は、goto の失敗と同じに投げる
      return { title, finalUrl: failure.check(url, 'fail', readFrom), bodyText, html };
    } finally {
      await context.close().catch(() => undefined);
    }
  } finally {
    lease();
  }
}

const CHALLENGE_PATTERNS = [
  /access denied/i, /reference\s*id/i, /press\s*&?\s*hold/i, /verify you are (a )?human/i,
  /checking your browser/i, /just a moment/i, /attention required/i, /are you a robot/i,
  /captcha/i, /perimeterx/i, /akamai/i,
];

export function looksLikeChallenge(title: string, bodyText: string): boolean {
  const text = title + '\n' + bodyText.slice(0, 2000);
  return CHALLENGE_PATTERNS.some((re) => re.test(text));
}

/**
 * head/header/footer/nav/script/style を除いた本文テキスト。キーワード判定の誤爆を抑える。ブロックの要素（段落・行など）ごとに改行し、
 * 表のセルは空白で区切る（状態の行と日付つきの履歴は、行ごとに読む。1 行につぶすと、300 字を超えるページで何も読めない）
 */
export function scopedBodyText(html: string): string {
  try {
    const $ = cheerio.load(html);
    // head（title）も除く。残すと title の字が本文の 1 行目につながり（「TrackingNot delivered」）、語の境目が消える
    $('head, script, style, noscript, header, footer, nav, [role="navigation"], [role="contentinfo"]').remove();
    $('br').replaceWith('\n');
    $('td, th').after(' ');
    $('p, div, li, tr, h1, h2, h3, h4, h5, h6, dt, dd, table, section, article, main').after('\n');
    return $.text().replace(/[^\S\n]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
  } catch {
    return '';
  }
}

/**
 * 配達済みと言っていない delivered。否定（undelivered・not delivered・not successfully delivered・never delivered・wasn't delivered）と、
 * be・being の後の delivered（will be delivered・cannot be delivered・unable to be delivered・failed to be delivered・scheduled to be delivered・
 * is being delivered。どれも、まだ届いていない）。been の後（has been delivered）は配達済み
 */
const NOT_DELIVERED = /\b(?:un|(?:not|never)\s+(?:yet\s+)?(?:been\s+|be\s+)?(?:\w+ly\s+)?)delivered|n['’]t\s+(?:yet\s+)?(?:been\s+|be\s+)?(?:\w+ly\s+)?delivered|\b(?:be|being)\s+(?:\w+ly\s+)?delivered/gi;

/** 英語の文が「配達済み」と言っているか。否定・未来・進行の delivered（undelivered・will be delivered など）は数えない（配達済みにして 24 時間キャッシュしない） */
export function saysDelivered(text: string): boolean {
  return /delivered/i.test(text.replace(NOT_DELIVERED, ''));
}

/**
 * 状態を言う語（英語の配達済みは saysDelivered）。statusFromText は上から順に当てる。UPS・FedEx・DHL の API の状態の文も、この表で読む（各社の determineStatus）。どの語も、進み具合の表示の段の名前にも数える
 * （下の STAGE_RE はここから作る。段の名前に無い語を足すと、進み具合の最後の段「配達済み」などが見出しになり、配達済みを 24 時間キャッシュする）。
 * 語の間は字数を限る（.* にすると、長い 1 行で手間が字数の 2 乗になる。STAGE_RE は行の長さで絞る前に、全部の行に当てる）
 */
const STATUS_TERMS: ReadonlyArray<readonly [TrackingStatus, RegExp]> = [
  ['delivered', /配達完了|お届け完了|お届け済み|配達済み|配達済|受取完了|受取済/],
  ['in_transit', /out for delivery|with delivery courier|配達中|持出中/i],
  ['returned', /return to sender|returned|返送|返品/i],
  ['registered', /label created|created a label|shipment information received|shipment information sent|shipping label.{0,40}created|受付|引受|集荷|pre-shipment|order processed/i],
  ['in_transit', /in transit|on the way|arrived|departed|processed|picked up|at (local )?facility|clearance|customs|delay|exception|held|輸送中|通過|中継|発送|出発|到着|通関|遅延|保留|保管中/i],
];

/** 英語＋日本語の配送状態キーワード判定。not_found は呼び出し側の各社マーカーで先に判定する。 */
export function statusFromText(text: string): TrackingStatus {
  const t = text.replace(/\s+/g, ' ');
  if (!t) return 'unknown';
  if (saysDelivered(t)) return 'delivered';
  return STATUS_TERMS.find(([, re]) => re.test(t))?.[0] ?? 'unknown';
}

/** 進み具合の表示（段の名前を並べたもの）に出る段の名前（状態の語の全部と、状態に数えない段）。今の段は色でしか分からないので、字からは状態に数えない */
const STAGES = [
  'shipped', 'we have your package', 'delivered', 'arriving', 'ready for pickup',
  ...STATUS_TERMS.map(([, re]) => re.source),
];
const STAGE_RE = new RegExp(STAGES.join('|'), 'gi');
/** 段の名前だけの行（区切りの記号・空白を除いて、段の名前しか残らない）。段の数も返す */
function stageLabels(line: string): number {
  const found = line.match(STAGE_RE) ?? [];
  return line.replace(STAGE_RE, '').replace(/[\s>›»→|・/,.:\-–—]+/g, '') === '' ? found.length : 0;
}
/**
 * 状態の語に、欄の名前の字（番号・時刻・住所・予定・日・元・先など。重ねてもよい）がすぐ続く行（「受付番号」「発送元住所」「配達完了時刻 --」「到着予定日」）。
 * 欄の名前で、状態ではない。字の後は、空白・区切り・行の終わりだけ（「発送元へ返送」は状態）
 */
const LABEL_RE = new RegExp(`^(?:${STATUS_TERMS.map(([, re]) => re.source).join('|')})(?:番号|時刻|時間|日時|日付|日|元|先|住所|予定|場所|店|者)+(?:[\\s:：]|$)`, 'i');
/** 【】でくくった字（欄・節の名前）。状態の語がこの中にしか無い行（「【発送元】東京都」）は、状態を言っていない */
const BRACKET_RE = /【[^】\n]{0,40}】/g;
/** 値が空の欄: 「--」などの記号だけの値（「配達完了 --」、次の行が「--」）と、区切りで終わる行（「配達完了：」） */
const EMPTY_VALUE_RE = /(?:^|[\s:：])[-–—―－‐]{1,3}$|[:：]$/;
const DASHES_RE = /^[-–—―－‐]{1,3}$/;

/** 欄の名前の行（状態の行に見えても、状態を言っていない）。値が空の形は、日付・時刻の数字の無い行だけ（履歴の行の、場所の欄が「-」のものは状態の行） */
function isLabel(line: string, next = ''): boolean {
  if (LABEL_RE.test(line)) return true;
  if (line.includes('【') && statusFromText(line.replace(BRACKET_RE, ' ')) === 'unknown') return true;
  return !/\d/.test(line) && (EMPTY_VALUE_RE.test(line) || DASHES_RE.test(next));
}

/** 1 行の進み具合の表示の区切り（›・>・→ など）のあとの、配達済みの段（「ラベル作成済み › 出荷済み › 配達済み」。配達済みの見出しは、区切りのあとに来ない） */
const BAR_DELIVERED_RE = new RegExp(`[>›»→|・/＞]\\s*(?:delivered|${STATUS_TERMS.filter(([status]) => status === 'delivered').map(([, re]) => re.source).join('|')})`, 'i');
/** 段の名前のほかに、日付・時刻と区切りしか無い行（「配達済み」「Delivered 12/05」。進み具合の表示の 1 段と見分けられない） */
const onlyStage = (line: string) => line.replace(STAGE_RE, '').replace(/[\d\s>›»→|・/,.:\-–—年月日時分]+/g, '') === '';

/** 進み具合の表示の段の順（受付 → 輸送中 → 配達済み・返送）。配達済み・返送は最後の段で、同じ表示の段はその後に来ない */
const STAGE_ORDER: Record<string, number> = { registered: 0, in_transit: 1, delivered: 2, returned: 2 };

interface StatusLine { line: string; status: TrackingStatus; bar: boolean }

/**
 * 状態を言う行（見出しの候補。上から順に）: statusFromText が unknown でない、160 字までの行。日本語の 2〜3 字の見出し「輸送中」も読む。
 * 欄の名前（isLabel。「受付番号」「発送元」「【発送元】」「配達完了時刻 --」など）は飛ばす。段の名前を 2 つ以上並べた 1 行（進み具合の表示）も飛ばす。
 * 配達済みの語のほかの段の名前（輸送中など）も並べた行と、区切り（›・> など）のあとに配達済みの段がある行は、知らない段の名前が混ざった
 * 進み具合の表示として、配達済みの見出しにしない。
 * 段の名前だけの行が、段の順（受付 → 輸送中 → 配達済み）に 2 つ以上続くところは、進み具合の表示の段（bar）にする。間に入ってよいのは、
 * 状態を言わない日付の行と、状態に数えない段の名前だけ。配達済み・返送の後と、順が戻るところで表示は切れる（表示の前後の、段の名前だけの見出しは段にしない）
 */
function statusLines(bodyText: string): StatusLine[] {
  const lines = bodyText.split('\n').map((raw) => raw.replace(/\s+/g, ' ').trim());
  const stages = lines.map(stageLabels);
  const out: StatusLine[] = [];
  /** 続いている段の名前だけの行の最初の行（out の位置。-1 は無し）と、最後の段の順 */
  let first = -1;
  let last = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let status: TrackingStatus | undefined = line.length > 160 || isLabel(line, lines[i + 1]) ? undefined : statusFromText(line);
    if (status === 'delivered' && (BAR_DELIVERED_RE.test(line) || (line.match(STAGE_RE) ?? []).some((m) => statusFromText(m) !== 'delivered'))) status = undefined;
    if (status && status !== 'unknown' && stages[i] === 1) {
      const order = STAGE_ORDER[status] ?? 1;
      if (first < 0 || last >= 2 || last > order) first = out.length;
      else out[first].bar = true; // 2 つめからの段は、最初の段と一緒に段にする（行ごとに 1 回だけ印を付ける）
      last = order;
      out.push({ line, status, bar: first !== out.length });
      continue;
    }
    if (status !== 'unknown' || !(stages[i] === 1 || /\d/.test(line) || !line)) first = -1;
    if (!status || status === 'unknown' || stages[i] >= 2) continue;
    out.push({ line, status, bar: false });
  }
  return out;
}

/**
 * 状態の見出し: 状態を言う行（statusLines）のうち、進み具合の表示の段でない最初の行。ただし、段の名前（と日付）だけの配達済みの行は、ほかの段の名前を
 * 知らない進み具合の表示の最後の段かもしれないので、次の行が別の状態を言い、その後に日付つきの配達済みの行（古い順の履歴の最後の行）も無ければ、
 * 次の行を見出しにする（配達済みにして 24 時間キャッシュしない）。
 * 状態は、この 1 行だけで決める（ページ全体の字に当てると、「will be delivered」・段の名前の「Delivered」などで配達済みになる）
 */
export function findStatusHeadline(bodyText: string): string | undefined {
  return headlineOf(statusLines(bodyText));
}
function headlineOf(found: StatusLine[]): string | undefined {
  const rest = found.filter((f) => !f.bar);
  /** その行より後に、日付つきの配達済みの行があるか（後ろから 1 回で数える） */
  const laterDelivered: boolean[] = [];
  for (let k = rest.length - 1, seen = false; k >= 0; k--) {
    laterDelivered[k] = seen;
    if (rest[k].status === 'delivered' && /\d/.test(rest[k].line)) seen = true;
  }
  return rest.find(({ line, status }, k) => !(status === 'delivered' && onlyStage(line) && rest[k + 1] && rest[k + 1].status !== 'delivered' && !laterDelivered[k]))?.line;
}

/**
 * 描いた追跡ページの状態。状態の見出しの 1 行だけで決める（見出しが無ければ unknown）。statusLines は状態を言う行の数
 * （荷物のページは、見出しと履歴など 2 行以上で状態を言う。1 行だけのページは、照会した番号を残したまま出す保守の知らせの 1 文と見分けられない）
 */
export function pageStatus(bodyText: string): { status: TrackingStatus; headline: string | undefined; statusLines: number } {
  const found = statusLines(bodyText);
  const headline = headlineOf(found);
  return { status: headline ? statusFromText(headline) : 'unknown', headline, statusLines: found.length };
}

const MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec';
/**
 * ページの字（描いたページの body の innerText）に、尋ねた番号が出ているか。空白・ハイフンで区切った形（1Z 999 AA1 …）も数え、前後に英数字が
 * 続く形（もっと長い番号の一部）は数えない。番号の出ていないページ（保守の知らせなど）は、日付と状態の語があっても、この荷物の答えではない。
 * 手間は字の長さ×番号の長さに比例する。番号は 64 字まで（実在の番号は 35 字まで。長い番号は数えず、案内に戻る）
 */
export function mentionsTrackingNumber(text: string, trackingNumber: string): boolean {
  const num = cleanTrackingNumber(trackingNumber);
  if (!num || num.length > 64) return false;
  const body = [...num].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s-]?');
  return new RegExp(`(?<![0-9A-Z])${body}(?![0-9A-Z])`, 'i').test(text);
}

/** 履歴の行の日付の形（試験が、形ごとの見本で関係のないページを作る） */
export const DATE_RES = [
  new RegExp(`\\b(?:${MONTHS})\\s+\\d{1,2},?\\s+\\d{4}\\b`),
  /\b\d{4}\/\d{1,2}\/\d{1,2}\b/,
  /\b\d{1,2}\/\d{1,2}\/\d{4}\b/,
  /\b\d{1,2}-\d{1,2}-\d{4}\b/,
];

/** 日付を含む行を履歴として抜き出す汎用抽出。時刻・場所の厳密対応はしない。 */
export function extractDatedEvents(bodyText: string, max = 12): TrackingEvent[] {
  const events: TrackingEvent[] = [];
  const seen = new Set<string>();
  for (const rawLine of bodyText.split('\n')) {
    if (events.length >= max) break;
    const line = rawLine.replace(/\s+/g, ' ').trim();
    if (line.length < 8 || line.length > 300) continue;
    const match = DATE_RES.map((re) => line.match(re)).find(Boolean);
    if (!match) continue;
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const status = line.replace(match[0], '').replace(/^[-–—:,;\s]+/, '').trim().slice(0, 160) || line.slice(0, 160);
    events.push({ date: match[0], status });
  }
  return events;
}
