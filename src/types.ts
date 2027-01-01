import { z } from 'zod';
import { STANDARD_LIMITS, STRICT_LIMITS } from './security/limits.js';
import { EUDR_EXCLUSIONS, EUDR_GENERAL_EXCLUSIONS } from './services/eudr_annex.js';

// 応答の型は、OpenAPI の文書のための定義（openapi.ts）にある。型だけを渡し、実行時には読み込まない（約 100 個の応答の形を、起動のたびに作らない）
export type * from './openapi.js';

/**
 * サービスのバージョン。GET / のレスポンスと OpenAPI ドキュメントで共有する。
 * package.json の version と同じ値を保つこと（以前 OpenAPI 側だけ 2.0.0 のまま取り残されていた）。
 */
export const SORA_VERSION = '5.3.1';
export const DEFAULT_MAX_CHARS = 30_000;
/** 一括スクレイプ（REST の /scrape/batch と、MCP の scrape の urls）の、1 ページあたりの maxChars の上限 */
export const SCRAPE_BATCH_MAX_CHARS = 50_000;

export const SCRAPE_FORMATS = [
  'markdown',
  'html',
  'rawHtml',
  'links',
  'screenshot',
  'jsonLd',
  'images',
  'tables',
] as const;

export type ScrapeFormat = (typeof SCRAPE_FORMATS)[number];
export const ScrapeFormatSchema = z.enum(SCRAPE_FORMATS);
export const ScrapeContentStatusSchema = z.enum(['body', 'structured_data', 'metadata_only', 'unavailable']);
export type ScrapeContentStatus = z.infer<typeof ScrapeContentStatusSchema>;

export interface TableData {
  id?: string;
  caption?: string;
  headers: string[];
  rows: Record<string, string>[];
}

export interface MediaInfo {
  type: 'youtube' | 'video' | 'audio';
  videoId?: string;
  duration?: string;
  thumbnail?: string;
  chapters?: Array<{ title: string; time: string; seconds: number }>;
}

export interface ImageItem {
  url: string;
  alt?: string;
  title?: string;
  caption?: string;
  isMainImage?: boolean;
  isImportant?: boolean;
  imageType?: 'flyer' | 'timetable' | 'diagram' | 'chart' | 'photo' | 'general';
  width?: number;
  height?: number;
}

export interface EventItem {
  name: string;
  startDate?: string;
  endDate?: string;
  location?: string;
  performer?: string;
  description?: string;
  url?: string;
  eventStatus?: string;
  eventAttendanceMode?: string;
  offers?: {
    price?: string;
    priceCurrency?: string;
    url?: string;
    availability?: string;
  };
}

export interface FieldEvidence {
  value: string | number | boolean;
  source: 'jsonld' | 'dom' | 'meta';
}

/** 時間的文脈アンカー (Temporal Context Anchor) */
export interface TemporalAnchor {
  expression: string;         // 例: "明日", "来週金曜日", "3日前"
  referenceDate: string;      // 例: "2026-09-01"
  resolvedDate: string;       // 例: "2026-09-02"
  resolvedDayOfWeek?: string; // 例: "水曜日"
  confidence: 'high' | 'medium';
}

/** 出所情報・スコア付きハイライトアイテム */
export interface HighlightItem {
  text: string;
  score: number;
}

/** 決定論的証拠充足性観測量 (Evidence Diagnostics) - Soraは意味判定を行わず客観的観測値のみ返却 */
export interface EvidenceDiagnostics {
  queryCoverage: number;       // クエリ語句のうち本文または見出しに出現した割合 (0.0〜1.0)
  matchedTerms: string[];      // マッチした語句
  missingTerms: string[];      // マッチしなかった語句
  candidateCount: number;      // スコア > 0 の候補ブロック数
  topScore: number;            // 最高スコア
  weakEvidenceSignal: boolean; // coverage < 0.35 または candidateCount === 0 の場合の客観的フラグ
  reasons: string[];           // weak判定の客観的理由 (例: ["low_query_coverage", "no_matching_blocks"])
}

export interface ScrapeResult {
  url: string;
  title: string;
  content: string;
  contentStatus?: ScrapeContentStatus;
  isTruncated: boolean;
  contentType: string;
  source: 'web';
  renderedWithBrowser?: boolean;
  cached?: boolean;
  ogImage?: string;
  description?: string;
  publishedTime?: string;
  author?: string;
  siteName?: string;
  twitterHandle?: string;
  socialLinks?: Record<string, string>;
  highlights?: string[];
  highlightItems?: HighlightItem[];
  temporalAnchors?: TemporalAnchor[];
  highlightDiagnostics?: EvidenceDiagnostics;
  textFragmentUrl?: string;
  characterCount?: number;
  wordCount?: number;
  readingTimeMin?: number;
  media?: MediaInfo;
  links?: string[];
  images?: ImageItem[];
  jsonLd?: any[];
  availability?: 'InStock' | 'OutOfStock' | 'PreOrder' | string;
  price?: string;
  priceCurrency?: string;
  brand?: string;
  sku?: string;
  tables?: TableData[];
  events?: EventItem[];
  breadcrumb?: string[];
  extracted?: Record<string, string | null>;
  metadata?: Record<string, any>;
  estimatedTokens?: number;
  html?: string;
  rawHtml?: string;
  screenshot?: string; // base64 PNG
  /** 求めた形式を満たせなかった旨（例: formats に screenshot があるのに、ブラウザで描画しなかった） */
  warnings?: string[];
  quality?: number;
  completeness?: number;
  pageType?: 'article' | 'product' | 'qa' | 'generic';
  qualityReasons?: string[];
  missingFields?: string[];
  evidence?: Record<string, FieldEvidence>;
}

export interface BrowserActionStep {
  type: 'click' | 'fill' | 'type' | 'press' | 'select' | 'scroll' | 'wait' | 'evaluate' | 'navigate' | 'screenshot';
  selector?: string;
  text?: string;
  value?: string;
  key?: string;
  x?: number;
  y?: number;
  ms?: number;
  delay?: number;
  clear?: boolean;
  distance?: number;
  direction?: 'up' | 'down';
  script?: string;
  url?: string;
}

export interface BrowserActionOptions {
  url?: string;
  sessionId?: string;
  createSession?: boolean;
  closeSession?: boolean;
  ownerToken?: string;
  tenantId?: string;
  actions?: BrowserActionStep[];
  extract?: {
    markdown?: boolean;
    screenshot?: boolean;
    html?: boolean;
    screenshotFullPage?: boolean;
    clipSelector?: string;
    maxChars?: number;
  };
  timeout?: number;
}

export interface BatchScrapeResult {
  total: number;
  successful: number;
  failed: number;
  results: ScrapeResult[];
  /** errorCode・retryAfterSec は、Sora の側の混み合いで断られた URL だけ */
  errors: Array<{ url: string; error: string; errorCode?: string; retryAfterSec?: number }>;
}

export interface SitemapEntry {
  url: string;
  lastmod?: string;
}

export interface TransitSearchOptions {
  from: string;
  to: string;
  via?: string[];
  year?: number;
  month?: number;
  day?: number;
  hour?: number;
  minute?: number;
  date?: string;
  time?: string;
  timeType?: 'departure' | 'arrival' | 'first_train' | 'last_train' | 'unspecified';
  ticket?: 'ic' | 'cash';
  seatPreference?: 'any' | 'reserved' | 'non_reserved' | 'green';
  walkSpeed?: 'fast' | 'slightly_fast' | 'slightly_slow' | 'slow' | 'normal';
  sortBy?: 'time' | 'transfer' | 'fare';
  useAirline?: boolean;
  useShinkansen?: boolean;
  useExpress?: boolean;
  useHighwayBus?: boolean;
  useLocalBus?: boolean;
  useFerry?: boolean;
}

export interface WeatherForecastOptions {
  city: string;
  days?: number;
  noCache?: boolean;
}

// ==========================================
// 構造化エラーレスポンス型
// ==========================================
// ==========================================
// 共通 Zod スキーマ
// ==========================================
export const CookieParamSchema = z.object({
  name: z.string().describe('Cookie 名'),
  value: z.string().describe('Cookie 値'),
  domain: z.string().optional().describe('対象ドメイン (例: ".example.com")'),
  path: z.string().optional().describe('対象パス (デフォルト: "/")').meta({ default: '/' }),
  httpOnly: z.boolean().optional().describe('HttpOnly 属性'),
  secure: z.boolean().optional().describe('Secure 属性 (HTTPS のみ送信)'),
  sameSite: z.enum(['Strict', 'Lax', 'None']).optional().describe('SameSite ポリシー'),
});

export const IntegratedSearchResponseModeSchema = z.enum(['full', 'evidence']);
export type IntegratedSearchResponseMode = z.infer<
  typeof IntegratedSearchResponseModeSchema
>;

/** scrape・crawl_site 共通の responseMode（search_deep は説明が違うので別に持つ） */
export const SCRAPE_RESPONSE_MODE_FIELD = IntegratedSearchResponseModeSchema.optional().describe('"evidence": query に合うハイライトがあれば、content をハイライトに置き換える（合う節が無ければ、ページの説明文を返す）').meta({ default: 'full' });

/** scrape・crawl_site 共通の includeMedia（search_deep は説明が違うので別に持つ） */
export const SCRAPE_INCLUDE_MEDIA_FIELD = z.boolean().optional().describe('画像・動画の URL（本文中の画像、ogImage と media）を応答に含めるか。false で省き、本文の画像は [画像: alt] にする。formats で頼んだ images・rawHtml は変わらない').meta({ default: true });

/** scrape・crawl_site・search_deep 共通の highlightMaxCount */
export const HIGHLIGHT_MAX_COUNT_FIELD = z.number().int().min(1).max(10).optional().describe('ハイライトの件数。省略時は、合計約 1,400 字（手順・比較の問いは約 2,400 字）を目安に選ぶ');

/** scrape（url・urls）共通の mode */
export const SCRAPE_MODE_FIELD = z.enum(['auto', 'fast', 'browser']).optional().describe('"auto": JS 必須・確認画面・取得拒否のページと、formats に screenshot があるときだけブラウザ。"fast": 静的取得だけ (screenshot は撮れず warnings が付く)。"browser": 常にブラウザ').meta({ default: 'auto' });

/** scrape（url・urls）共通の headers */
export const SCRAPE_HEADERS_FIELD = z.record(z.string(), z.string()).optional().describe('送る HTTP ヘッダー (例: {"Accept-Language": "ja"})。ブラウザでは、User-Agent と、ブラウザが送れないもの（Host など。warnings で知らせる）は送らない');

/** scrape（url・urls）共通の maskPii */
export const SCRAPE_MASK_PII_FIELD = z.boolean().optional().describe('メール・電話番号・クレジットカード番号などの個人情報を伏せるか').meta({ default: false });

/** scrape・crawl_site・search_deep 共通の annotateTemporal */
export const ANNOTATE_TEMPORAL_FIELD = z.boolean().optional().describe('相対日付（明日・N 日後・来週金曜・来月など。「来週」だけは対象外）に絶対日付 [YYYY-MM-DD] を注記するか。基準は公開日時、無ければ今日').meta({ default: false });

export const ScrapeRequestSchema = z.object({
  url: z.string().min(1, 'url は必須です').describe('スクレイピング対象の完全な URL (http/https) または PDF URL'),
  maxChars: z.number().int().min(1).max(100_000).optional().describe('抽出する最大文字数 (デフォルト: 30000)').meta({ default: 30000 }),
  mode: SCRAPE_MODE_FIELD,
  renderJs: z.boolean().optional().describe('常にブラウザ描画を強制するか (mode="browser" と同等)'),
  fastOnly: z.boolean().optional().describe('常に静的取得を強制するか (mode="fast" と同等)'),
  formats: z.array(ScrapeFormatSchema).optional().describe('取得する出力フォーマット配列 (デフォルト: ["markdown"])。markdown を含めなければ content を省く').meta({ default: ['markdown'] }),
  fullPage: z.boolean().optional().default(true).describe('スクリーンショット撮影時にページ最下部までフルページ撮影するか (デフォルト: true)').meta({ default: true }),
  onlyMainContent: z.boolean().optional().describe('ヘッダー・フッター・サイドバー等のノイズを除外し、記事本文のみを抽出するか (デフォルト: true)').meta({ default: true }),
  selectors: z.record(z.string(), z.string()).optional().describe('ピンポイント抽出用 CSS セレクタ連想配列 (例: {"price": ".item-price", "title": "h1"})'),
  clipSelector: z.string().optional().describe('formats に screenshot があるとき、ページ全体の代わりにこの要素だけの画像を返す CSS セレクタ (例: "#chart")。ブラウザで撮るので、mode "fast"・fastOnly では撮れない'),
  headers: SCRAPE_HEADERS_FIELD,
  cookies: z.array(CookieParamSchema).optional().describe('リクエスト時に送信するカスタム Cookie 配列'),
  removeSelectors: z.array(z.string()).optional().describe('Markdown 変換前に徹底パージする不要要素の CSS セレクタ配列 (例: [".ad", ".comments"])'),
  query: z.string().optional().describe('ハイライト抽出用キーワード'),
  responseMode: SCRAPE_RESPONSE_MODE_FIELD,
  highlightMaxCount: HIGHLIGHT_MAX_COUNT_FIELD,
  annotateTemporal: ANNOTATE_TEMPORAL_FIELD,
  stripLinks: z.boolean().optional().describe('Markdown 内のリンク [テキスト](url) から URL を除去してプレーンテキスト化し、LLM トークンを削減するか (デフォルト: false)').meta({ default: false }),
  maskPii: SCRAPE_MASK_PII_FIELD,
  noCache: z.boolean().optional().describe('キャッシュをバイパスして強制再取得するか').meta({ default: false }),
  timeoutMs: z.number().int().min(1).max(120_000).optional().describe('タイムアウト時間 (ミリ秒, デフォルト: 15000)').meta({ default: 15000 }),
  verbose: z.boolean().optional().describe('デバッグ用: quality スコアや evidence 等の内部詳細メタデータを含めるか (デフォルト: false)').meta({ default: false }),
  keepDataImages: z.boolean().optional().describe('base64 インライン画像を Markdown 内で置換せず保持するか (デフォルト: false, [画像: alt] に軽量化)').meta({ default: false }),
  includeMedia: SCRAPE_INCLUDE_MEDIA_FIELD,
});

export const SCRAPE_BATCH_INPUT_SHAPE = {
    urls: z.array(z.string().url()).min(1).max(20).describe('スクレイピング対象の URL 配列 (最大 20 件)'),
    concurrency: z.number().int().min(1).max(5).optional().describe('並行フェッチワーカー数 (デフォルト: 3, 最大: 5)').meta({ default: 3 }),
    maxChars: z.number().int().min(1).max(SCRAPE_BATCH_MAX_CHARS).optional().describe('各ページの最大文字数 (デフォルト: 30000)').meta({ default: 30000 }),
    mode: SCRAPE_MODE_FIELD,
    formats: z.array(ScrapeFormatSchema).optional().describe('取得フォーマット。markdown を含めなければ content を省く'),
    headers: SCRAPE_HEADERS_FIELD,
    query: z.string().optional().describe('ハイライト抽出用キーワード'),
    responseMode: SCRAPE_RESPONSE_MODE_FIELD,
    stripLinks: z.boolean().optional().describe('Markdown 内のリンク [テキスト](url) から URL を除去してプレーンテキスト化するか'),
    maskPii: SCRAPE_MASK_PII_FIELD,
    webhookUrl: z.string().url().optional().describe('一括スクレイプ完了時に結果ペイロードを通知する Webhook URL (非同期)'),
    annotateTemporal: ANNOTATE_TEMPORAL_FIELD,
    onlyMainContent: z.boolean().optional().describe('記事本文のみを抽出するか (デフォルト: true)').meta({ default: true }),
    highlightMaxCount: HIGHLIGHT_MAX_COUNT_FIELD,
    includeMedia: SCRAPE_INCLUDE_MEDIA_FIELD,
    verbose: z.boolean().optional().describe('デバッグ用: quality スコアや evidence 等の内部詳細メタデータを含めるか (デフォルト: false)').meta({ default: false }),
};

export const BatchScrapeRequestSchema = z.object({
  ...SCRAPE_BATCH_INPUT_SHAPE,
  // CSS セレクタは MCP には出さず（LLM はページの HTML を見ずに呼ぶので正しく書けない）、REST にだけ残す
  selectors: z.record(z.string(), z.string()).optional().describe('特定要素のみをピンポイント抽出する CSS セレクタ連想配列'),
  clipSelector: z.string().optional().describe('formats に screenshot があるとき、ページ全体の代わりにこの要素だけの画像を返す CSS セレクタ。ブラウザで撮るので、mode "fast" では撮れない'),
  removeSelectors: z.array(z.string()).optional().describe('除去したいノイズ要素の CSS セレクタ配列'),
  verbose: z.boolean().optional().describe('デバッグ用: quality スコアや evidence 等の内部詳細メタデータを含めるか (デフォルト: false)').meta({ default: false }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const BrowserActionTypeSchema = z.enum(['click', 'fill', 'type', 'press', 'select', 'scroll', 'wait', 'evaluate', 'navigate', 'screenshot']);

/** 実装 (browser_session.ts runActionsOnPage) が解釈するアクション項目のみ。 */
export const BrowserActionStepSchema = z.object({
  type: BrowserActionTypeSchema.describe('アクション種別。type は fill と同じ。evaluate は環境変数 SORA_BROWSER_ALLOW_EVALUATE=true のときだけ動く。screenshot は単独では画像を返さない (画像は extract.screenshot で取る)'),
  selector: z.string().optional().describe('操作対象の CSS セレクタ'),
  text: z.string().optional().describe('入力テキスト、またはクリック対象の表示テキスト'),
  value: z.string().optional().describe('select タグで選択する値'),
  key: z.string().optional().describe('press で押下するキー名'),
  ms: z.number().optional().describe('wait 時の待機時間 (ミリ秒)'),
  script: z.string().optional().describe('evaluate で実行する JavaScript コード文字列'),
  url: z.string().optional().describe('navigate 時に遷移する URL'),
  delay: z.number().optional().describe('click は操作の後の待ち、fill・type は 1 文字ごとの間隔 (ミリ秒)。press・scroll・wait などでは読まれない'),
  clear: z.boolean().optional().describe('fill・type 時に既存の入力をクリアするか').meta({ default: true }),
  distance: z.number().optional().describe('スクロール移動量 (px)').meta({ default: 800 }),
  direction: z.enum(['down', 'up']).optional().describe('スクロール方向').meta({ default: 'down' }),
});

export const BrowserActionRequestSchema = z.object({
  url: z.string().optional().describe('操作対象の Web ページ URL (新規開始時に指定、既存セッション継続時は省略可能)'),
  sessionId: z.string().optional().describe('既存の対話セッションID (前回の操作に続けて同じタブで操作する場合に指定)'),
  createSession: z.boolean().optional().describe('新しい対話セッションを作成し、次回以降も状態を維持するか').meta({ default: false }),
  closeSession: z.boolean().optional().describe('指定したセッションを終了してブラウザリソースを解放するか').meta({ default: false }),
  actions: z.array(BrowserActionStepSchema).optional().describe(`順次実行するブラウザアクションの配列。${STANDARD_LIMITS.browserActionCount} 個まで (SORA_ISOLATION=strict は ${STRICT_LIMITS.browserActionCount} 個)。1 回の全体は ${STANDARD_LIMITS.browserActionTotalMs / 1000} 秒まで (strict は ${STRICT_LIMITS.browserActionTotalMs / 1000} 秒)`),
  extract: z.object({
    markdown: z.boolean().optional().describe('操作後のページ本文を Markdown で抽出するか').meta({ default: true }),
    html: z.boolean().optional().describe('操作後の生 HTML を抽出するか').meta({ default: false }),
    screenshot: z.boolean().optional().describe('操作後の画面スクリーンショット（Base64 PNG）を取得するか。セッションで撮影の指定なしに開いたページの CSS の背景画像と Web フォントは、次の遷移から出る').meta({ default: false }),
    screenshotFullPage: z.boolean().optional().describe('フルページスクリーンショットにするか').meta({ default: true }),
    clipSelector: z.string().optional().describe('特定要素のみを切り抜く CSS セレクタ。セッションで撮影の指定なしに開いたページの CSS の背景画像と Web フォントは、次の遷移から出る'),
    maxChars: z.number().optional().describe('最大抽出文字数').meta({ default: 30000 }),
  }).optional().describe('操作完了後に抽出するデータ指定'),
  timeout: z.number().min(1).optional().describe('ページ遷移 (最初の URL・navigate) の待ち時間 (ミリ秒)。全体の制限時間ではない').meta({ default: 30000 }),
});

export const CrawlRequestSchema = z.object({
  url: z.string().min(1, 'url は必須です').describe('クロール開始のベース URL (例: "https://example.com/docs")'),
  maxPages: z.number().int().min(1).max(50).optional().describe('巡回する最大ページ数').meta({ default: 10 }),
  maxDepth: z.number().int().min(1).max(5).optional().describe('リンク探索の最大深度 (デフォルト: 2, 上限: 5)').meta({ default: 2 }),
  includePatterns: z.array(z.string()).optional().describe('対象を絞り込むワイルドカードパターン (例: ["/docs/**", "/guide/*"])'),
  excludePatterns: z.array(z.string()).optional().describe('クロールから除外するワイルドカードパターン (例: ["/tag/**", "*.pdf"])'),
  formats: z.array(ScrapeFormatSchema).optional().describe('取得する形式配列 (デフォルト: ["markdown"])。markdown を含めなければ content を省く').meta({ default: ['markdown'] }),
  onlyMainContent: z.boolean().optional().describe('記事本文のみ抽出するか (デフォルト: true)').meta({ default: true }),
  query: z.string().optional().describe('巡回ページからハイライトを抽出するキーワード'),
  responseMode: SCRAPE_RESPONSE_MODE_FIELD,
  highlightMaxCount: HIGHLIGHT_MAX_COUNT_FIELD,
  annotateTemporal: ANNOTATE_TEMPORAL_FIELD,
  maxChars: z.number().int().min(1).max(50_000).optional().describe('各ページの最大文字数 (デフォルト: 15000, 上限: 50000)').meta({ default: 15000 }),
  timeoutMs: z.number().int().min(1).max(120_000).optional().describe('タイムアウト時間 (ミリ秒, デフォルト: 15000)').meta({ default: 15000 }),
  concurrency: z.number().int().min(1).max(10).optional().describe('並行クロールワーカー数 (デフォルト: 3, 上限: 10)').meta({ default: 3 }),
  webhookUrl: z.string().url().optional().describe('クロール完了通知用 Webhook URL'),
  includeMedia: SCRAPE_INCLUDE_MEDIA_FIELD,
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

/** crawl_site の listOnly・REST の /map 共通の since / until */
export const MAP_SINCE_DESCRIPTION = 'サイトマップの lastmod がこの日付・日時以降の URL に絞る (例: "2026-08-01", "2026-01-01T00:00:00Z")。lastmod の無い URL は常に残り、サイトマップが無くリンクをたどる切り替えのときは効かない';
export const MAP_UNTIL_DESCRIPTION = 'サイトマップの lastmod がこの日付・日時以前の URL に絞る。lastmod の無い URL は常に残り、リンクをたどる切り替えのときは効かない';

export const MapRequestSchema = z.object({
  url: z.string().min(1, 'url は必須です').describe('サイトマップ探索対象のベース URL (例: "https://example.com")'),
  limit: z.number().int().min(1).max(1000).optional().describe('取得する最大 URL 件数').meta({ default: 200 }),
  includeSubdomains: z.boolean().optional().describe('サブドメインも含めるか (デフォルト: false)。サイトマップが無く、ページ内のリンクをたどる切り替えのときだけ効く').meta({ default: false }),
  since: z.string().optional().describe(MAP_SINCE_DESCRIPTION),
  until: z.string().optional().describe(MAP_UNTIL_DESCRIPTION),
  timeoutMs: z.number().int().min(1).max(120_000).optional().describe('リンクをたどる切り替えのときの取得のタイムアウト (ミリ秒, デフォルト: 15000)。サイトマップ・robots.txt の取得は固定の 10 秒・5 秒').meta({ default: 15000 }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const ImageSearchRequestSchema = z.object({
  query: z.string().min(1, 'query は必須です').describe('画像検索キーワード'),
  limit: z.number().int().min(1).max(50).optional().describe('取得件数 (デフォルト: 20, 最大 20 件。大きい値を指定しても 20 件)').meta({ default: 20 }),
  page: z.number().int().min(1).max(100).optional().describe('ページ番号 (1-based, 上限: 100)。limit によらず 20 件ずつ進む。漏れなく続けるには limit を省く'),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const VideoSearchUpdatedSchema = z.enum(['all', 'hour', 'day', 'week', 'month', 'year']);
export const VideoPlatformSchema = z.enum(['all', 'youtube', 'tiktok', 'x', 'instagram', 'niconico', 'dailymotion']);

export const VideoSearchRequestSchema = z.object({
  query: z.string().min(1, 'query は必須です').describe('動画検索キーワード'),
  limit: z.number().int().min(1).max(50).optional().describe('取得件数 (デフォルト: 20, 最大 20 件。大きい値を指定しても 20 件)').meta({ default: 20 }),
  page: z.number().int().min(1).max(100).optional().describe('ページ番号 (1-based, 上限: 100)。limit によらず 20 件ずつ進む。漏れなく続けるには limit を省く'),
  updated: VideoSearchUpdatedSchema.optional().describe('投稿日の期間').meta({ default: 'all' }),
  platform: VideoPlatformSchema.optional().describe('動画サイト').meta({ default: 'all' }),
  transcripts: z.number().int().min(0).max(5).optional().describe('上位の YouTube 動画の何本に、検索語に関係する字幕の部分を付けるか (デフォルト: 0, 最大: 5)。youtube モジュールが無効なら付かない').meta({ default: 0 }),
  transcriptChars: z.number().int().min(500).max(10_000).optional().describe('字幕を付ける動画 1 本あたりの最大文字数').meta({ default: 2000 }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const NewsSearchRequestSchema = z.object({
  query: z.string().min(1, 'query は必須です').describe('ニュース検索キーワード'),
  limit: z.number().int().min(1).max(50).optional().describe('取得件数 (デフォルト: 20, 最大: 50)').meta({ default: 20 }).meta({ default: 20 }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const ChiebukuroStatusSchema = z.enum(['all', 'open', 'vote', 'solved']);

export const ChiebukuroSearchRequestSchema = z.object({
  query: z.string().min(1, 'query は必須です').describe('知恵袋 Q&A 検索キーワード'),
  limit: z.number().int().min(1).max(50).optional().describe('取得件数 (大きい値を指定しても 10 件)').meta({ default: 10 }),
  page: z.number().int().min(1).max(100).optional().describe('ページ番号 (1-based, 上限: 100)。limit によらず 10 件ずつ進む。漏れなく続けるには limit を省く'),
  status: ChiebukuroStatusSchema.optional()
    .describe('回答状況: "all"(すべて), "open"(回答受付中), "vote"(投票受付中), "solved"(解決済み)')
    .meta({ default: 'all' }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const TrendSearchRequestSchema = z.object({
  limit: z.number().int().min(1).max(50).optional().describe('取得件数 (デフォルト: 20, 最大: 50。返るのはページに載っている件数まで)').meta({ default: 20 }),
});

export const RealtimeSearchRequestSchema = z.object({
  query: z.string().optional().describe('リアルタイム検索キーワード (例: "地震", "タイテ", "告知")。※accountId・hashtags・url・orWords等を指定する場合は省略可能'),
  accountId: z.string().optional().describe('【特定アカウントの投稿絞り込み】Xアカウント名（例: "Yahoo_JAPAN_PR", "kimisora_JPN"）。@の有無問わず自動で id:xxx に変換します。'),
  fromUser: z.string().optional().describe('accountId のエイリアス (LLM 互換用)'),
  toAccount: z.string().optional().describe('【特定アカウント宛ての投稿】宛先アカウント名（@xxx に変換）'),
  hashtags: z.union([z.string(), z.array(z.string())]).optional().describe('【特定ハッシュタグ絞り込み】ハッシュタグ名（例: "#君と見るそら", "地震"）。#の有無問わず付与します。'),
  excludeWords: z.union([z.string(), z.array(z.string())]).optional().describe('【除外キーワード】除外したい単語（-単語 に変換）'),
  orWords: z.array(z.string()).optional().describe('【OR検索】いずれかを含む単語の配列 (単語A 単語B) に変換'),
  url: z.string().optional().describe('【URL/ドメイン絞り込み】含まれるURLまたはドメイン名 (URL:演算子として送信)'),
  sort: z.enum(['recent', 'popular']).optional().describe('並び順: "recent"(新着順, デフォルト) または "popular"(話題順)').meta({ default: 'recent' }),
  limit: z.number().int().min(1).max(40).optional().describe('返す投稿の上限 (デフォルト: 20, 最大: 40)。省いた件数は応答の omittedCount に入る').meta({ default: 20 }),
  page: z.number().int().min(1).max(100).optional().describe('ページ番号 (1-based。limit 件ずつ進む)').meta({ default: 1 }),
  focus: z.enum(['official', 'public']).optional().describe('優先する発信者。official: 本人・公式（予定・告知・事実確認）、public: 本人以外（評判・感想・炎上・現地の様子）。省略時はクエリの語から判定（評判・炎上・口コミ などがあれば public）'),
  anchor: z.string().max(100).optional().describe('守る固有名詞（人名・グループ名・作品名・会場名など、クエリ中の語）。分かる場合は渡すと、緩和検索でこの語を落とさない。クエリの語に無ければ無視して推定する'),
  verbose: z.boolean().optional().describe('検索診断（retrievalQueries など）を含めるか').meta({ default: false }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

/** 年・月・日が実在する日付か（2 月 30 日・4 月 31 日・うるう年でない 2 月 29 日は false） */
function isRealDate(year: number, month: number, day: number): boolean {
  const d = new Date(Date.UTC(year, month - 1, day));
  return !Number.isNaN(d.getTime()) && d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

export const TRANSIT_ROUTE_INPUT_SHAPE = {
  from: z.string().min(1, 'from は必須です').describe('出発駅・バス停・施設名 (例: "東京", "新大阪")'),
  to: z.string().min(1, 'to は必須です').describe('到着駅・バス停・施設名 (例: "新宿", "京都")'),
  via: z.array(z.string()).max(3).optional().describe('経由駅リスト (最大3駅, 例: ["品川"])'),
  // 形だけでなく、ありえない日付（20261332・20260230）と時刻（2575・2400）も断る
  date: z.string().regex(/^\d{8}$/).refine((v) => isRealDate(Number(v.slice(0, 4)), Number(v.slice(4, 6)), Number(v.slice(6, 8))),
    'date は実在する日付 (YYYYMMDD) にしてください').optional().describe('検索日 (YYYYMMDD形式, 例: "20260825")。実在しない日付はエラー'),
  time: z.string().regex(/^(?:[01]\d|2[0-3])[0-5]\d$/, 'time は 0000〜2359 (HHMM) にしてください').optional().describe('検索時刻 (HHMM形式, 例: "0930")'),
  timeType: z.enum(['departure', 'arrival', 'first_train', 'last_train']).optional()
    .describe('時刻指定タイプ: "departure"(出発時刻), "arrival"(到着時刻), "first_train"(始発), "last_train"(終電)'),
  ticket: z.enum(['ic', 'cash']).optional().describe('運賃タイプ: "ic"(IC運賃), "cash"(きっぷ運賃)'),
  seatPreference: z.enum(['non_reserved', 'reserved', 'green']).optional()
    .describe('座席指定: "non_reserved"(自由席), "reserved"(指定席), "green"(グリーン車)'),
  walkSpeed: z.enum(['fast', 'slightly_fast', 'slightly_slow', 'slow']).optional()
    .describe('歩く速度: "fast", "slightly_fast", "slightly_slow", "slow"'),
  sortBy: z.enum(['time', 'transfer', 'fare']).optional()
    .describe('並び順: "time"(早い順), "transfer"(乗り換え少ない順), "fare"(安い順)'),
  useAirline: z.boolean().optional().describe('空路を使う').meta({ default: true }),
  useShinkansen: z.boolean().optional().describe('新幹線を使う').meta({ default: true }),
  useExpress: z.boolean().optional().describe('有料特急を使う').meta({ default: true }),
  useHighwayBus: z.boolean().optional().describe('高速バスを使う').meta({ default: true }),
  useLocalBus: z.boolean().optional().describe('路線バスを使う').meta({ default: true }),
  useFerry: z.boolean().optional().describe('フェリーを使う').meta({ default: true }),
};

// REST だけが受ける日時の指定。date・time より優先される
export const TransitRouteRequestSchema = z.object({
  ...TRANSIT_ROUTE_INPUT_SHAPE,
  year: z.number().int().min(2000).max(2100).optional().describe('年 (date より優先)'),
  month: z.number().int().min(1).max(12).optional().describe('月 (date より優先)'),
  day: z.number().int().min(1).max(31).optional().describe('日 (date より優先)。year・month・day（省いた部分は date か日本時間の今日）を合わせた日付が実在しないと 400'),
  hour: z.number().int().min(0).max(23).optional().describe('時 (time より優先)'),
  minute: z.number().int().min(0).max(59).optional().describe('分 (time より優先)'),
}).refine((v) => {
  // year・month・day は 1 つずつ date（無ければ日本時間の今日）の部分を置き換える（resolveTransitDateTime と同じ）。組み合わせた日付が実在するか
  if (v.year === undefined && v.month === undefined && v.day === undefined) return true;
  const base = v.date ?? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date()).replaceAll('-', '');
  return isRealDate(v.year ?? Number(base.slice(0, 4)), v.month ?? Number(base.slice(4, 6)), v.day ?? Number(base.slice(6, 8)));
}, { message: 'year・month・day（省いた部分は date か今日）を合わせた日付が実在しません', path: ['day'] });

export const WeatherRequestSchema = z.object({
  city: z.string().trim().min(1, 'city は必須です').describe('市区町村名・地名または都道府県名（例: "天童市", "軽井沢", "箱根", "浦安", "東京", "大阪", "福岡", "那覇"）、もしくは6桁の予報区の番号（例: "130010"）。都道府県名は県の代表の予報区。気象台が複数ある北海道・鹿児島・沖縄は予報区か市町村の名前で（"北海道" だけはエラー）。見つからない地名と、複数の市町村に当たる名前（例: "府中"）はエラー'),
  days: z.number().int().min(1).max(8).optional().describe('取得する予報日数').meta({ default: 7 }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const SEARCH_WEB_INPUT_SHAPE = {
  query: z.string().min(1, 'query は必須です').describe('Web 検索キーワード'),
  includeDomains: z.array(z.string()).optional().describe('結果を絞り込むドメイン配列 (例: ["natalie.mu"])'),
  excludeDomains: z.array(z.string()).optional().describe('結果から除外するドメイン配列'),
  updated: z.enum(['all', 'day', 'week', 'year']).optional().describe('期間指定: "all"(全期間), "day"(24h以内), "week"(1週間以内), "year"(1年以内)'),
  formats: z.array(ScrapeFormatSchema).optional().describe('指定時のみ上位検索結果をスクレイプし、要求形式を付与する'),
  limit: z.number().int().min(1).max(20).optional().describe('取得件数 (最大: 20。formats指定時に省略した場合は5。formats未指定かつlimit省略時は軽量provider searchの既定結果件数を維持)'),
  maxChars: z.number().int().min(1).max(50_000).optional().describe('formats指定時の各ページ最大文字数').meta({ default: 30000 }),
  onlyMainContent: z.boolean().optional().describe('formats指定時に本文領域のみ抽出するか').meta({ default: true }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
  verbose: z.boolean().optional().describe('デバッグ用: retrievalQueries 等の検索診断を含めるか').meta({ default: false }),
};
export const SearchWebQuerySchema = z.object(SEARCH_WEB_INPUT_SHAPE);
export const SearchWebRequestSchema = SearchWebQuerySchema;
export type SearchWebRequest = z.infer<typeof SearchWebRequestSchema>;

export const INTEGRATED_SEARCH_INPUT_SHAPE = {
  query: z.string().min(1, 'query は必須です').describe('検索キーワード (例: "TypeScript 5.5 新機能", "最新AI動向")'),
  limit: z.number().int().min(1).max(20).optional().describe('本文を取得する上位結果の件数。読めないページは次の候補で補うため results が limit を超えることがあり、adaptiveScrape:true では証拠不足の間 scrapeBudget まで増える。X 投稿は別枠 (realtimeLimit)').meta({ default: 5 }),
  scrapeContent: z.boolean().optional().describe('上位結果のページ本文を取得するか').meta({ default: true }),
  adaptiveScrape: z.boolean().optional().describe('回答の根拠が足りないとき、候補ページを追加で取得するか (scrapeContent: true のときだけ)').meta({ default: false }),
  scrapeBudget: z.number().int().min(1).max(20).optional().describe('adaptiveScrape の取得上限。limit より小さければ limit まで引き上げる').meta({ default: 8 }),
  includeRealtime: z.boolean().optional().describe('X の最新の投稿も取得するか').meta({ default: true }),
  realtimeSort: z.enum(['recent', 'popular']).optional().describe('X 投稿の並び: "recent"(新着順), "popular"(人気順)').meta({ default: 'recent' }),
  realtimeFocus: z.enum(['official', 'public']).optional().describe('X 投稿で優先する発信者。official: 本人・公式（予定・告知・事実確認）、public: 本人以外（評判・感想・炎上・現地の様子）。省略時はクエリの語から判定'),
  realtimeAnchor: z.string().max(100).optional().describe('X 検索で落とさない固有名詞（人名・グループ名・作品名・会場名など、クエリ中の語）。分かる場合は渡す。クエリの語に無ければ無視して推定する'),
  realtimeLimit: z.number().int().min(1).max(100).optional().describe('返す X 投稿の上限。公式アカウントの投稿は別枠で加わる（official は 5 件、public は 2 件まで）。省いた件数は realtime.omittedCount。20 より大きくすると取得も増やす（1 回の取得は 40 件まで）').meta({ default: 20 }),
  officialAccountId: z.string().optional().describe('公式XアカウントID (例: "kimisora_JPN")。その最新の投稿を優先して取得し、先頭に置く（realtimeFocus が public のときは後ろに最大 2 件）'),
  // 省略は true と違う（evidence では、各ページの画像の URL を省く）ので、既定値は書かない
  includeMedia: z.boolean().optional().describe('画像・動画の URL を含めるか。true: 含める（画像の内容が必要な質問。本文中の画像の URL は responseMode: "full" だけ）。false: 無し（formats で頼んだ images は残る）。省略時は、evidence では各ページの ogImage・media を省き、X 投稿の画像は 1 枚と数（mediaCount）だけにする'),
  maxChars: z.number().int().min(1).max(50_000).optional().describe('各ページの markdown とハイライトの最大文字数 (html には効かない)').meta({ default: 30000 }),
  noCache: z.boolean().optional().describe('キャッシュを使わずに取り直すか').meta({ default: false }),
  includeDomains: z.array(z.string()).optional().describe('結果をこのドメインだけに絞る'),
  excludeDomains: z.array(z.string()).optional().describe('結果から除くドメイン'),
  updated: z.enum(['all', 'day', 'week', 'year']).optional().describe('期間: day(24時間以内), week(1週間以内), year(1年以内)'),
  onlyMainContent: z.boolean().optional().describe('記事の本文だけを抽出するか').meta({ default: true }),
  formats: z.array(ScrapeFormatSchema).optional().describe('返す形式 (例: ["markdown", "tables"])。指定した形式だけを返し、evidence でも残す。X の投稿の結果は指定しなくても本文を残す。タイムラインのページは、realtime に同じアカウントの投稿があるときは本文を省く'),
  annotateTemporal: ANNOTATE_TEMPORAL_FIELD,
  highlightMaxCount: HIGHLIGHT_MAX_COUNT_FIELD,
  verbose: z.boolean().optional().describe('デバッグ用の内部メタデータを含めるか。true なら responseMode は "full" になる').meta({ default: false }),
  scrapeDeadlineMs: z.number().int().min(0).max(120_000).optional().describe('遅いページを待つ上限 (ミリ秒。0 は無効、省略時は運用者の既定)。半数が揃って5秒後か上限で打ち切り、deadlineExceeded:true とスニペットで返す。本文のある遅いページも落ちる'),
  videos: z.number().int().min(0).max(5).optional().describe('動画の中身が要るとき、上位の YouTube 動画の字幕を何本読むか。youtube モジュールが無効・scrapeContent: false・query に URL があるときは 0').meta({ default: 0 }),
  maxTotalChars: z.number().int().min(1000).max(500_000).optional().describe('本文 Markdown の合計の文字数上限（省略時は無制限）。上位ほど多く配分し、超過は段落境界で切り詰める (markdownTruncated 付与、highlights は残す)'),
  // 既定は evidence（ハイライト中心）。測定は docs/evaluations/response-compression/results.md。
  // 全文が要る呼び出し側は responseMode: 'full' を渡す。
  responseMode: IntegratedSearchResponseModeSchema.optional().default('evidence').describe('"evidence": 検索語に合う highlights を返し、安全条件を満たす結果だけ全文 Markdown を省く。日時・作詞者など局所的な事実の確認はこれでよい。"full": 全文を返す。全文要約、網羅的な列挙・調査、複数観点の比較、ページ全体の文脈が必要なときに指定する。evidence で必要項目が欠ける・根拠が曖昧・ソース間で矛盾するときは、full か formats:["markdown"]（evidence でも全文を残す）で取り直す。足りない項目は応答の contextSufficiency の reasons に出る（unmentioned: 語が無い、unanswered: 時刻・価格・日付が無い、few-success: 読めたページが 3 未満）。no_gap_detected は語の照合で欠けが無かっただけで、正しさの確認ではない。verbose: true なら "full"'),
};
export const IntegratedSearchRequestSchema = z.object(INTEGRATED_SEARCH_INPUT_SHAPE);
export const SuggestRequestSchema = z.object({
  query: z.string().min(1, 'query は必須です').describe('検索語句プレフィックス'),
  limit: z.number().int().min(1).max(20).optional().describe('取得するサジェスト候補件数 (デフォルト: 10)').meta({ default: 10 }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const DisasterWarningsRequestSchema = z.object({
  city: z.string().optional().describe('市区町村名 (例: "新宿区", "札幌", "札幌市中央区")。都道府県名 (例: "静岡県", "石川") は県全体で、気象台が複数ある北海道・鹿児島・沖縄は気象台を挙げたエラー。予報区の名前も可 (例: "富士五湖")。複数の市町村に当たる名前は都道府県名や市・町を付ける (例: "北海道森町", "川崎市")。省くと東京地方'),
  areaCode: z.string().optional().describe('気象庁エリアコード。7桁は市町村 (例: "1310400")、6桁は予報区または気象台 (例: "130010", "130000")、2桁は都道府県 (例: "27")。北海道・鹿児島・沖縄は気象台が複数あり6桁で指定。区域に分かれた市は応答の7桁をカンマでつないだもの (例: "1410011,1410012") も可'),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

/** P2P地震情報の震度コード。10=震度1 … 45=震度5弱, 50=震度5強, 55=震度6弱, 60=震度6強, 70=震度7 */
export const EARTHQUAKE_SCALE_CODES = [10, 20, 30, 40, 45, 50, 55, 60, 70] as const;
export const EarthquakeScaleSchema = z.literal(EARTHQUAKE_SCALE_CODES);

export const EarthquakeRequestSchema = z.object({
  limit: z.number().int().min(1).max(20).optional().describe('取得件数').meta({ default: 5 }),
  minIntensity: EarthquakeScaleSchema.optional()
    .describe('最小震度コード (10=震度1, 20=震度2, 30=震度3, 40=震度4, 45=震度5弱, 50=震度5強, 55=震度6弱, 60=震度6強, 70=震度7)')
    .meta({ default: 10 }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const RoadTrafficRequestSchema = z.object({
  pref: z.union([z.string(), z.number()]).optional().describe('都道府県名または都道府県コード (例: "東京都", "愛知県", "大阪府", 13)。解決できない値はエラー。road と併せるとその都道府県のページを road で絞る'),
  road: z.string().optional().describe('道路名 (例: "東名高速", "中央道", "名神高速", "東北道", "圏央道")。該当する道路の情報が無ければ、その旨を返す'),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const WatchRegisterRequestSchema = z.object({
  url: z.string().url('有効な URL を指定してください').describe('監視対象の Web ページ URL'),
  title: z.string().optional().describe('監視ターゲットの識別用タイトル (例: "チケット当落発表ページ")'),
  selector: z.string().optional().describe('ピンポイントで差分監視する CSS セレクタ (例: "#status", ".news-list")'),
  webhookUrl: z.string().url().optional().describe('差分検知時に通知を送信する Webhook URL'),
});

export const WatchCheckRequestSchema = z.object({
  id: z.string().optional().describe('特定の監視ターゲット ID (省略時は全ターゲットを一括スキャン)'),
});

export const SongSearchRequestSchema = z.object({
  query: z.string().min(1, 'query は必須です').describe('検索曲名・楽曲タイトル'),
  country: z.string().optional().describe('国コード').meta({ default: 'jp' }),
  limit: z.number().int().min(1).max(50).optional().describe('取得件数').meta({ default: 20 }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const ArtistSearchRequestSchema = z.object({
  query: z.string().min(1, 'query は必須です').describe('アーティスト名'),
  country: z.string().optional().describe('国コード').meta({ default: 'jp' }),
  entity: z.enum(['song', 'album', 'musicArtist']).optional().describe('検索エンティティ: "song" (楽曲一覧), "album" (アルバム一覧), "musicArtist" (アーティスト情報) (デフォルト: "song")').meta({ default: 'song' }),
  limit: z.number().int().min(1).max(50).optional().describe('取得件数').meta({ default: 20 }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const MusicSearchRequestSchema = z.object({
  query: z.string().min(1, 'query は必須です').describe('検索キーワード (曲名、アーティスト名、アルバム名)'),
  country: z.string().optional().describe('国コード').meta({ default: 'jp' }),
  entity: z.enum(['song', 'album', 'musicArtist']).optional().describe('検索エンティティ: "song", "album", "musicArtist"').meta({ default: 'song' }),
  attribute: z.enum(['songTerm', 'artistTerm', 'albumTerm']).optional().describe('属性絞り込み: "songTerm" (曲名), "artistTerm" (アーティスト名), "albumTerm" (アルバム名)'),
  limit: z.number().int().min(1).max(50).optional().describe('取得件数').meta({ default: 20 }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const LawSearchRequestSchema = z.object({
  keyword: z.string().min(1, 'keyword は必須です').describe('法令検索キーワード (法令名、単語)'),
  limit: z.number().int().min(1).max(50).optional().describe('取得件数').meta({ default: 20 }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const LawDataRequestSchema = z.object({
  lawId: z.string().min(1, 'lawId は必須です').describe('e-Gov 法令 ID (例: "129AC0000000089")'),
  article: z.string().optional().describe('本則の条の番号 1 つ (例: "709", "30条の2", "第三十条の二")。省くと全文 (民法で約 25 万字)'),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

/** search_diet_minutes の入力の決まり。引数の説明と OpenAPI の 400 に使う */
export const DIET_MINUTES_INPUT_RULE = 'keyword・speaker・nameOfMeeting のどれか 1 つは必須';

export const DietMinutesSearchRequestSchema = z.object({
  keyword: z.string().optional().describe(`国会会議録の検索キーワード・質問内容 (例: "人工知能", "少子化対策")。${DIET_MINUTES_INPUT_RULE}`),
  speaker: z.string().optional().describe(`発言者名・議員名・閣僚名 (例: "総理大臣", "河野太郎")。${DIET_MINUTES_INPUT_RULE}`),
  nameOfHouse: z.enum(['衆議院', '参議院']).optional().describe('院名 ("衆議院" または "参議院")'),
  nameOfMeeting: z.string().optional().describe(`委員会名・本会議名 (例: "予算委員会", "本会議", "内閣委員会")。${DIET_MINUTES_INPUT_RULE}`),
  from: z.string().optional().describe('開会日付範囲 開始 (YYYY-MM-DD)'),
  until: z.string().optional().describe('開会日付範囲 終了 (YYYY-MM-DD)'),
  limit: z.number().int().min(1).max(30).optional().describe('取得件数').meta({ default: 10 }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});
const TradeFabricFieldsShape = {
  fabricSurface: z.enum(['plain', 'raised']).optional().describe('衣料の生地の表面（plain: 平ら, raised: 起毛・フリース・パイル）。16 CFR 1610.1(d)(1) の判定に使う。不明なら省略'),
  fabricWeightOzPerSqYd: z.number().min(0.1).max(100).optional().describe('衣料の生地の重さ（oz/sq yd。g/m² なら 33.906 で割る）。平らな生地で 2.6 以上なら 16 CFR 1610.1(d)(1) の免除。不明なら省略'),
};

export const CpscCertificateCheckRequestSchema = z.object({
  htsCode: z.string().min(1, 'htsCode は必須です').describe('HTSコード（例: "9503.00.0073"）。判定の主軸キー'),
  targetAge: z.enum(['adult', 'child', 'unknown']).describe('対象年齢層（child: 12歳以下の子供向け, adult: 一般/大人向け, unknown: 未指定/不明）。12歳以下は GCC でなく CPC。【推測値のでっち上げ厳禁】不明な場合は"unknown"を指定すること。ツール側が不足項目としてユーザーへの確認質問を返却します'),
  material: z.string().optional().describe('主な素材。衣料では繊維の組成（"100% polyester" の形）で 16 CFR 1610.1(d)(2) の免除を決める。ほかでは確認の質問を出すか消すかだけ。【推測値の入力厳禁】不明な場合は省略すること'),
  hasBattery: z.boolean().optional().describe('電池を使う製品か。true で batteryType が button_coin なら 16 CFR 1263 を当てる。不明なら省略'),
  batteryType: z.enum(['button_coin', 'other']).optional().describe('電池の種類（button_coin: ボタン電池・コイン電池, other: リチウムイオン電池・空気亜鉛電池（16 CFR 1263.1(d) で対象外）など）。button_coin は hasBattery を省いても電池あり（false とは矛盾でエラー）。other は true のときだけ。不明なら省略'),
  ...TradeFabricFieldsShape,
});

export const FdaRegulatedCheckRequestSchema = z.object({
  htsCode: z.string().min(1, 'htsCode は必須です').describe('HTSコード（例: "3004.90.0000", "2106.90.9998"）'),
  foodContact: z.boolean().optional().describe('食品・飲料接触用途か（true: 接触, false: 非接触）。効くのは、HTSの4桁がFCSの表の品目（3924・4419・6911・6912・7013・7323）のときだけ。【推測値のでっち上げ厳禁】不明な場合は省略すること。ツール側が判定影響と確認質問を返却します'),
});

export const EudrCheckRequestSchema = z.object({
  cnCode: z.string().min(1, 'cnCode は必須です').describe('EU の CN・TARIC の番号（4・6・8・10 桁。例: "4419.90.00"。/trade/hs-predict の tariff: "eu" の cnCode・taricCode を渡せる）。米国の HTS は、共通の 6 桁まで。【推測値の入力厳禁】'),
  usesCommodity: z.boolean().optional().describe('附属書 I の行の産品（牛・カカオ・コーヒー・油ヤシ・天然ゴム・大豆・木材のうち、その行のもの）を含むか、使って作った品か。【推測値の入力厳禁】分からなければ省く（確認の質問を返す）'),
  exclusion: z.enum(['none', ...EUDR_EXCLUSIONS, ...EUDR_GENERAL_EXCLUSIONS]).optional().describe('当たる除外。none: どれでもない。行ごとの除外（その行にあるときだけ効く）: used 中古品・waste 廃棄物・recovered 古紙やくずだけから作った品・single_use_packing と reusable_packing ほかの商品を運ぶだけの包装・medicinal 医薬品の製造用・correspondence 添え状や販促物。どの行でも効く除外: sample 見本や検査で使い切る品・waste_only 廃棄物だけから作った品・produced_before_2023_06_29 原料の収穫などがその日より前。【推測値の入力厳禁】分からなければ省く（確認の質問を返す）'),
});

export const VerifyHsCodeRequestSchema = z.object({
  hsCode: z.string().min(1, 'hsCode は必須です').describe('検証したいコード（米国の HTS は例 "9503.00.0073"、EU の CN 8 桁・TARIC 10 桁は例 "6912.00.29.90"）。推測ではなく既知・候補のコードを指定すること'),
  productDescription: z.string().min(1, 'productDescription は必須です').describe('製品の説明（素材・用途・機能・加工度合い等）。必須。米国の照合では使わず根拠の記録として返す。EU の照合ではモデルに渡す（候補の並びに効く）'),
  tariff: z
    .enum(['us', 'eu'])
    .optional()
    .describe('どの国の表で照合するか。"us"（既定）は手元の USITC の HTS、"eu" はモデルの EU の小包の表（CN・TARIC。英国歳入関税庁の北アイルランド版の写し）')
    .meta({ default: 'us' }),
});

/** 関税分類の質問の答え（decisionPoints の選択肢の next が運ぶ） */
// 上限: 応答の next は、選択肢ごとに attrs の写しを運ぶので、大きな attrs は応答で何倍にも膨らむ（zeiban v0.9.0 の属性は 7 つ・名前 12 字・値 21 字・1 つの属性の値 16 個まで）
const HTS_ATTR_TEXT = z.string().max(64);
const HtsAttrsSchema = z
  .record(HTS_ATTR_TEXT, z.union([HTS_ATTR_TEXT, z.array(HTS_ATTR_TEXT).max(32), z.null()]))
  .refine((attrs) => Object.keys(attrs).length <= 16, 'attrs の属性は 16 個までです')
  .optional()
  .describe('属性の質問の答え（{ "<attr>": 値 }。値は文字列か文字列の並び、null は「分からない（飛ばす）」。属性は 16 個まで、名前と値は 64 字まで、並びは 32 個まで）。前の応答の decisionPoints の選択肢の next の値をそのまま渡す');
const HtsSkipSchema = z
  .array(z.string().regex(/^(\d{2}){1,5}$/, 'skip は 2・4・6・8・10 桁の数字の並びです'))
  .max(50)
  .optional()
  .describe('外す頭の桁の並び（「どれでもない」の答え）。前の応答の decisionPoints の noneOfThese の next の値をそのまま渡す');
const HS_PREFIX_DESCRIPTION = 'もう分かっている頭の桁（2・4・6・8・10 桁の数字）。前の応答の decisionPoints の選択肢の next の値をそのまま渡すと、その区分の下の行だけから選び直す';

export const ProductComplianceRequestSchema = z.object({
  url: z.string().url('有効なURLを指定してください').optional().describe('商品ページのURL（Amazon、ECサイト、メーカー公式等。指定時は自動でスクレイピングして商品情報を取得）'),
  productName: z.string().optional().describe('商品の一般名（宣伝文句やブランド名は除く。例: "Wooden Building Blocks", "自転車用ヘルメット"）。英語でも日本語でもよい'),
  description: z.string().optional().describe('商品の詳細説明・仕様・素材・用途など（英語でも日本語でもよい）。事実だけを書く（"not ceramic" のような否定の語は、読む前に外される）'),
  htsCode: z.string().optional().describe('ユーザーから明示された既知のHTSコード（指定時は最優先で検証）。推測・候補値は入れず、分類したいときは省略する（Sora の関税分類モデルが候補を出し、公式データと判例を添える）'),
  targetAge: z.enum(['adult', 'child', 'unknown']).optional().describe('対象年齢層（child: 12歳以下の子供向け, adult: 一般/大人向け, unknown: 未指定/不明）。【推測値のでっち上げ厳禁】不明な場合は省略しユーザーに確認すること'),
  material: z.string().optional().describe('主な素材（例: plastic, wood, metal, cotton）。【推測値のでっち上げ厳禁】不明な場合は省略しユーザーに確認すること。衣料は "100% polyester" の形（16 CFR 1610.1(d)(2)）'),
  productCategory: z.string().optional().describe('製品カテゴリ（例: toy, apparel, cosmetics, food, electronics, helmet）。推測のモデルには渡すが、CPSCの判定は読まない。【推測値の入力厳禁】不明な場合は省略すること'),
  foodContact: z.boolean().optional().describe('食品・飲料に接触する用途か（true: 飲み物や食べ物を入れる/口をつける等の食品接触用途, false: 装飾等の非食品接触用途）。効くのは、HTSの4桁がFCSの表の品目（3924・4419・6911・6912・7013・7323）のときだけ。【推測値のでっち上げ厳禁】不明な場合は省略しユーザーに確認すること'),
  hasBattery: z.boolean().optional().describe('電池・バッテリーを使用する製品か（true: ボタン電池・コイン電池またはリチウムイオン電池等を内蔵/同梱, false: 電池不使用）。HTSの推測には使わない（電池で動く品は品名か説明に書く）。batteryTypeがbutton_coinなら、CPSCの判定に16 CFR 1263を当て、注意書きを1行足す。falseでは何もしない（batteryType が button_coin だと 400）。【推測値のでっち上げ厳禁】不明な場合は省略しユーザーに確認すること'),
  batteryType: z.enum(['button_coin', 'other']).optional().describe('電池の種類（button_coin: ボタン電池・コイン電池, other: リチウムイオン電池・空気亜鉛電池（16 CFR 1263.1(d) で対象外）など）。button_coin は hasBattery を省いても電池あり（false とは矛盾で 400）。other は true のときだけ。【推測値のでっち上げ厳禁】不明な場合は省略しユーザーに確認すること'),
  ...TradeFabricFieldsShape,
  hsPrefix: z.string().optional().describe(`${HS_PREFIX_DESCRIPTION}（HTS の推測）`),
  attrs: HtsAttrsSchema,
  skip: HtsSkipSchema,
  tariff: z
    .enum(['us', 'eu', 'both'])
    .optional()
    .describe('国: "us"（HTS・CPSC・FDA）、"eu"（EU の番号 CN を推測し、森林破壊防止規則 EUDR の対象かだけを判定。htsCode は使えない）、"both"（米国の答えに EU を足す）')
    .meta({ default: 'us' }),
});

const GccPartyShape = {
  name: z.string().optional(), street: z.string().optional(), city: z.string().optional(),
  state: z.string().optional(), country: z.string().optional(), email: z.string().optional(), phone: z.string().optional(),
};
export const GccPartySchema = z.object(GccPartyShape);
export const GccIdentifierTypeSchema = z.enum(['sku', 'model', 'gtin', 'upc', 'serial', 'registered', 'other']);
export const GccItemInputSchema = z.object({
  htsCode: z.string().min(1).describe('10 桁の HTS コード（インボイス・通関業者の値。推測しない）'),
  productName: z.string().min(1).describe('英語の一般名（16 CFR 1110.11(a)(1)）'),
  identifier: z.string().optional().describe('製品を特定する番号（SKU・型番・GTIN など。16 CFR 1110.11(a)(1)）'),
  identifierType: GccIdentifierTypeSchema.optional().describe('identifier の種類').meta({ default: 'sku' }),
  brand: z.string().optional(),
  description: z.string().optional().describe('製品の説明（英語）'),
  targetAge: z.enum(['adult', 'child', 'unknown']).optional().describe('child: 12 歳以下（CPC が要る）、adult: 13 歳以上・一般'),
  material: z.string().optional().describe('衣料の繊維の組成（"100% polyester" の形。繊維は一般名）'),
  fabricSurface: z.enum(['plain', 'raised']).optional().describe('衣料の生地の表面（raised: 起毛・フリース・パイル）'),
  fabricWeightOzPerSqYd: z.number().min(0.1).max(100).optional().describe('衣料の生地の重さ（oz/sq yd。g/m² なら 33.906 で割る）'),
  hasBattery: z.boolean().optional(),
  batteryType: z.enum(['button_coin', 'other']).optional().describe('button_coin: ボタン・コイン電池（空気亜鉛電池は other）'),
  foodContact: z.boolean().optional().describe('食品・飲料に触れるか（FDA の案内に使う）'),
  citations: z.array(z.string()).optional().describe('試験報告書の規則を 1 つずつ（例: "16 CFR 1203"）。当てはまる規則が無いと確かめたら []'),
  manufacture: z.object({ date: z.string().optional(), ...GccPartyShape }).optional().describe('製造の年月（YYYY-MM）と工場の連絡先（16 CFR 1110.11(a)(5)）'),
  testing: z.object({ date: z.string().optional(), reportNumber: z.string().optional(), parties: z.array(GccPartySchema).optional() }).optional()
    .describe('最も新しい試験の日（YYYY-MM-DD）と、試験した者ごとの連絡先（16 CFR 1110.11(a)(6)）'),
  url: z.string().url().optional().describe('商品ページ。番号・名前の候補を返すだけで、証明書には載せない（1 回に 5 件まで）'),
});
export const GenerateGccCertificateRequestSchema = z.object({
  items: z.array(GccItemInputSchema).min(1).max(50).describe('1 件 1 製品'),
  certifier: GccPartySchema.optional().describe('証明者（輸入品は輸入者。16 CFR 1110.7）。省くと証明書にしない（サーバーの既定は無い）'),
  recordCustodian: GccPartySchema.optional().describe('試験の記録を持つ人（役職でよい。16 CFR 1110.11(a)(4)）。省くと証明書にしない'),
  orderNumber: z.string().optional(),
  awbNumber: z.string().optional(),
  carrier: z.string().optional(),
  invoiceNumber: z.string().optional(),
  allowDraft: z.boolean().optional().describe('足りない項目があっても下書きを返す').meta({ default: false }),
});

export const PredictHtsCodeRequestSchema = z.object({
  productName: z.string().min(1, 'productName は必須です').describe('商品の一般名（宣伝文句やブランド名は除く。例: "Stainless Steel Water Bottle"、"メンズ 半袖 Tシャツ"）。英語でも日本語でもよい（日本語の文は、モデルの日本語用の層で読む）'),
  description: z.string().optional().describe('商品の詳細説明・仕様・用途など（英語でも日本語でもよい）。事実だけを書く（"not ceramic" のような否定の語は、読む前に外される）'),
  material: z.string().optional().describe('主な素材（例: wood, metal, ceramic, plastic, cotton, glass）。【推測値のでっち上げ厳禁】素材によりHTSコード・関税率が大きく分岐するため、不明な場合は省略すること。ツール側がユーザー確認質問を返却します'),
  productCategory: z.string().optional().describe('大まかな製品カテゴリ（例: toy, apparel, cosmetics, food, electronics, tableware）。推測のモデルには渡すが、CPSCの判定は読まない。【推測値の入力厳禁】不明な場合は省略すること'),
  targetAge: z.enum(['adult', 'child', 'unknown']).optional().describe('対象年齢層（child: 12歳以下の子供向け, adult: 一般/大人向け, unknown: 未指定/不明）。【推測値のでっち上げ厳禁】CPSC証明書およびeFiling要件が分岐するため、不明な場合は省略すること'),
  foodContact: z.boolean().optional().describe('食品・飲料に接触する用途か（true: 飲食・調理用, false: 非食品用途）。効くのは、HTSの4桁がFCSの表の品目（3924・4419・6911・6912・7013・7323）のときだけ。【推測値のでっち上げ厳禁】不明な場合は省略すること'),
  hasBattery: z.boolean().optional().describe('電池・バッテリーを使用する製品か。HTSの推測にもCPSC・FDAの判定にも使わない（電池で動く品は、品名か説明に書く）。【推測値のでっち上げ厳禁】不明な場合は省略すること'),
  hsPrefix: z.string().optional().describe(HS_PREFIX_DESCRIPTION),
  attrs: HtsAttrsSchema,
  skip: HtsSkipSchema,
  tariff: z
    .enum(['us', 'eu', 'both'])
    .optional()
    .describe('国: "us"（米国の HTS 10 桁。関税率・CPSC・FDA・CBP 判例つき）、"eu"（EU の CN 8 桁・TARIC 10 桁だけ。税率は無い）、"both"（米国の答えに eu を足す。hsPrefix は 6 桁まで）')
    .meta({ default: 'us' }),
});
export const ElevationRequestSchema = z.object({
  address: z.string().optional().describe('住所・地名文字列 (例: "東京都千代田区永田町1-7-1", "原宿")。番地まである住所は国土地理院、施設名・地名はNominatimで座標化し、Nominatimの未キャッシュ問い合わせは共有キューで1.1秒間隔を維持'),
  lat: z.number().min(-90).max(90).optional().describe('緯度 (住所未指定時に直接指定, 例: 35.681236)'),
  lon: z.number().min(-180).max(180).optional().describe('経度 (住所未指定時に直接指定, 例: 139.767125)'),
  noCache: z.boolean().optional().describe('座標解決・標高のキャッシュを使わず再取得する。1.1秒間隔は維持').meta({ default: false }),
});

export const PostalCodeRequestSchema = z.object({
  zipcode: z.string().trim().optional().describe('郵便番号 (例: "100-0014", "〒100-0014")。住所候補を引く。address とは排他'),
  address: z.string().trim().max(300).optional().describe('住所 (例: "東京都千代田区永田町1-7-1")。郵便番号を引く。zipcode とは排他'),
});

export const NormalizeAddressRequestSchema = z.object({
  address: z.string().trim().min(1).max(300).describe('正規化する住所。先頭の〒郵便番号は postalCode として分離する'),
  level: z.number().int().min(1).max(8).optional().describe('正規化する最大の階層 (1〜8、既定 8)。8 は番地・号まで').meta({ default: 8 }),
  zipcode: z.string().trim().optional().describe('住所と突き合わせる郵便番号。市区町村の無い住所は、この番号の市区町村を補って解決する。checks.zipcode に match / partial / mismatch / unknown を返す'),
  lat: z.number().min(-90).max(90).optional().describe('突き合わせる緯度 (lon とペア)。checks.coordinates を返す'),
  lon: z.number().min(-180).max(180).optional().describe('突き合わせる経度 (lat とペア)'),
  compareAddress: z.string().trim().max(300).optional().describe('名寄せの相手の住所。checks.compare に一致する最も深い階層と違いを返す'),
});

export const ReverseGeocodeRequestSchema = z.object({
  lat: z.number().min(-90).max(90).describe('緯度'),
  lon: z.number().min(-180).max(180).describe('経度'),
  maxDistanceMeters: z.number().int().min(1).max(2000).optional().describe('番地・号の点を探す範囲m (既定 300、最大 2000)').meta({ default: 300 }),
});

export const PoiSearchRequestSchema = z.object({
  query: z.string().trim().min(1).max(200).optional().describe('施設・住所キーワード (例: "ラーメン", "カフェ"。地名は center へ)'),
  lat: z.number().min(-90).max(90).optional().describe('中心緯度 (lon とペア指定)'),
  lon: z.number().min(-180).max(180).optional().describe('中心経度、経度が先 (lat とペア指定)'),
  radiusMeters: z.number().int().min(1).max(100000).optional().describe('中心からの半径m (bbox 指定時は無視)').meta({ default: 5000 }),
  center: z.string().trim().min(1).max(200).optional().describe('中心地名 (例: "渋谷", "原宿")。番地まである住所は国土地理院、それ以外はNominatimで座標化する。lat/lonとは排他。Nominatimの未キャッシュ問い合わせは共有キューで1.1秒間隔を守って取得'),
  bbox: z.string().regex(/^(-?\d+(\.\d+)?,){3}-?\d+(\.\d+)?$/, 'bbox は "minLng,minLat,maxLng,maxLat"（4 つの数をカンマでつなぐ）です').optional().describe('矩形範囲 "minLng,minLat,maxLng,maxLat" (center/radius より優先)'),
  limit: z.number().int().min(1).max(50).default(10).describe('最大件数 (1-50)'),
  noCache: z.boolean().optional().describe('地名解決の24時間キャッシュを使わず再取得する。1.1秒間隔の制限は維持').meta({ default: false }),
  withAddress: z.boolean().optional().describe('各施設の住所を正規化して郵便番号を付け、施設の座標と突き合わせて addressInfo として返す。住所データ未取得の地域では初回に取得を待つ（最大20秒）。待ち時間までに揃わなかった施設は addressIncomplete: true で、数秒後の再実行で完全になる').meta({ default: false }),
}).refine((v) => v.query !== undefined || v.bbox !== undefined || v.center !== undefined || (v.lat !== undefined && v.lon !== undefined), {
  message: 'query, bbox, center, または lat+lon のいずれかを指定してください',
}).refine((v) => (v.lat === undefined) === (v.lon === undefined), {
  message: 'lat と lon はペアで指定してください',
}).refine((v) => v.center === undefined || (v.lat === undefined && v.lon === undefined), {
  message: 'center と lat/lon は同時に指定できません',
});

export const FlightStatusRequestSchema = z.object({
  airport: z.string().optional().describe('対象空港名または空港コード (羽田・成田・伊丹・関西・中部の 5 空港だけ。「東京」「tokyo」は羽田で、成田は名前で指定。例: "羽田", "関空", "NGO", デフォルト: "羽田")。他の空港はエラー').meta({ default: '羽田' }),
  type: z.enum(['departure', 'arrival']).optional().describe('発着区分: "departure" (出発) または "arrival" (到着) (デフォルト: "departure")').meta({ default: 'departure' }),
  category: z.enum(['domestic', 'international']).optional().describe('路線区分: "domestic" (国内線) または "international" (国際線) (デフォルト: "domestic")').meta({ default: 'domestic' }),
  flightNumber: z.string().optional().describe('特定の便名で絞り込む場合 (例: "ANA2421", "JAL505")'),
  keyword: z.string().optional().describe('出発地・目的地・航空会社名などのキーワード絞り込み (例: "那覇", "全日本空輸")'),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});
export const InspectImageRequestSchema = z.object({
  url: z.string().url('有効な画像URLを指定してください').describe('読み取り対象の画像URL (https://...)'),
});
// ==========================================
// 荷物追跡 (Package Tracking)
// ==========================================
export const CARRIER_CODES = [
  'yamato',
  'sagawa',
  'japanpost',
  'seino',
  'fukutsu',
  'ups',
  'fedex',
  'dhl',
] as const;
export type CarrierCode = (typeof CARRIER_CODES)[number];
export type TrackingResolvedCarrier = CarrierCode | 'unknown';
export type TrackingStatus = 'delivered' | 'in_transit' | 'registered' | 'returned' | 'error' | 'not_found' | 'unknown';

export interface TrackingEvent {
  date?: string;
  status: string;
  location?: string;
  description?: string;
}

export interface TrackingResult {
  carrier: TrackingResolvedCarrier;
  carrierName: string;
  trackingNumber: string;
  status: TrackingStatus;
  statusText: string;
  events: TrackingEvent[];
  trackingUrl: string;
  /** Sora が発行する荷物ごとの表示ページ（設定したときだけ。services/tracking/page.ts） */
  pageUrl?: string;
  details?: {
    origin?: string;
    originPhone?: string;
    destination?: string;
    destinationPhone?: string;
    deliveryDate?: string;
    serviceType?: string;
    retrieval?: string;
  };
  postal?: {
    network?: 'upu';
    international?: boolean;
    issuingCountry?: string;
    serviceIndicator?: string;
  };
  resolvedCarrier?: {
    code: TrackingResolvedCarrier;
    name: string;
    confidence: 'exclusive' | 'strong' | 'weak';
    verification: 'strong' | 'weak' | 'none';
    method: string;
  };
  verification?: {
    level: 'strong' | 'weak' | 'none';
    reasons: string[];
  };
  error?: string;
  cached?: boolean;
  fetchedAt?: string;
}

export const TrackingRequestSchema = z.object({
  trackingNumber: z.string().min(1, '追跡番号は必須です').describe('荷物の追跡番号・送り状番号・お問い合わせ番号（ハイフン有無問わず）'),
  carrier: z.enum(['yamato', 'sagawa', 'japanpost', 'seino', 'fukutsu', 'ups', 'fedex', 'dhl', 'auto']).optional().describe('運送会社コード (yamato, sagawa, japanpost, seino, fukutsu, ups, fedex, dhl, auto)。未指定または "auto" の場合は自動判別'),
  preferredCarriers: z.array(z.enum(['yamato', 'sagawa', 'japanpost', 'seino', 'fukutsu', 'ups', 'fedex', 'dhl'])).optional().describe('優先的に検証する運送会社候補のヒント配列。自動判別（carrier を省く・auto）のときだけ効く'),
  noCache: z.boolean().optional().describe('キャッシュをバイパスして最新情報を強制取得するか').meta({ default: false }),
});
export interface TrackingRequest {
  trackingNumber: string;
  carrier?: CarrierCode | 'auto';
  preferredCarriers?: CarrierCode[];
  noCache?: boolean;
}




// ==========================================
// レスポンス用 Zod スキーマ (OpenAPI 3.0 自動展開用)
// ==========================================

// --- サブコンポーネント スキーマ ---
export const TableDataSchema = z.object({
  id: z.string().optional().describe('テーブル識別子'),
  caption: z.string().optional().describe('テーブルのキャプション・見出し'),
  headers: z.array(z.string()).describe('表ヘッダー列名一覧'),
  rows: z.array(z.record(z.string(), z.string())).describe('行データ配列 (キー: ヘッダー名, 値: セル文字列)'),
});

export const MediaInfoSchema = z.object({
  type: z.enum(['youtube', 'video', 'audio']).describe('メディア種別'),
  videoId: z.string().optional().describe('YouTube等の動画ID'),
  duration: z.string().optional().describe('再生時間'),
  thumbnail: z.string().optional().describe('サムネイル画像URL'),
  chapters: z.array(z.object({
    title: z.string().describe('チャプター名'),
    time: z.string().describe('表示時間文字列 (例: 01:23)'),
    seconds: z.number().describe('再生秒数'),
  })).optional().describe('動画チャプター情報'),
});

export const ImageItemSchema = z.object({
  url: z.string().describe('画像URL'),
  alt: z.string().optional().describe('代替テキスト (alt)'),
  title: z.string().optional().describe('画像タイトル'),
  caption: z.string().optional().describe('キャプション'),
  isMainImage: z.boolean().optional().describe('ページのメイン画像・アイキャッチか'),
  isImportant: z.boolean().optional().describe('重要画像フラグ'),
  imageType: z.enum(['flyer', 'timetable', 'diagram', 'chart', 'photo', 'general']).optional().describe('画像分類'),
  width: z.number().optional().describe('画像幅 (px)'),
  height: z.number().optional().describe('画像高さ (px)'),
});

export const EventItemSchema = z.object({
  name: z.string().describe('イベント名称'),
  startDate: z.string().optional().describe('開催開始日時 (ISO 8601)'),
  endDate: z.string().optional().describe('開催終了日時 (ISO 8601)'),
  location: z.string().optional().describe('開催場所・会場名'),
  performer: z.string().optional().describe('出演者・主催者'),
  description: z.string().optional().describe('イベント説明'),
  url: z.string().optional().describe('イベント詳細URL'),
  eventStatus: z.string().optional().describe('開催ステータス (開催予定、延期、中止等)'),
  eventAttendanceMode: z.string().optional().describe('参加形態 (オンライン、現地等)'),
  offers: z.object({
    price: z.string().optional().describe('チケット料金'),
    priceCurrency: z.string().optional().describe('通貨単位 (例: JPY)'),
    url: z.string().optional().describe('購入URL'),
    availability: z.string().optional().describe('販売状況 (販売中、完売等)'),
  }).optional().describe('チケット・料金情報'),
});

export const FieldEvidenceSchema = z.object({
  value: z.union([z.string(), z.number(), z.boolean()]).describe('抽出された値'),
  source: z.enum(['jsonld', 'dom', 'meta']).describe('抽出ソース'),
});

export const LyricsRequestSchema = z.object({
  title: z.string().trim().min(1, 'title は必須です').describe('曲名 (例: "夜に駆ける")'),
  artist: z.string().optional().describe('歌手・グループ名。省略できるが、LRCLIB に無い曲（ライブアイドル・インディーズ）を AWA や TuneCore で探すときは必須'),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const SongRecognitionRequestSchema = z.object({
  url: z.string().min(1, 'url は必須です').describe('音声・動画ファイルの URL（mp3・m4a・wav・ogg・webm・flac・mp4 など。20 MB まで）。YouTube などの動画のページの URL は読めない'),
  offsetSec: z.number().int().min(0).optional().describe('聞き始める位置（秒）。省略すると、36 秒を超える音は真ん中、続けて先頭から 12 秒ずつ、合わせて最大 3 回試す'),
  country: z.string().regex(/^[A-Za-z]{2}$/, 'country は 2 文字の国コードです').optional().describe('iTunes の国コード (デフォルト: "jp")').meta({ default: 'jp' }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

/** multipart/form-data で音を送るときの、ファイル以外の欄（文字列で届く）。 */
export const SongRecognitionFormSchema = z.object({
  offsetSec: z.coerce.number().int().min(0).optional().describe('聞き始める位置（秒）'),
  country: SongRecognitionRequestSchema.shape.country,
  noCache: z.enum(['true', 'false']).transform((v) => v === 'true').optional().describe('キャッシュをバイパスするか ("true" / "false")'),
});

/** 作り済みの指紋を受け取る入口（POST /music/recognize/signature）。REST だけ。 */
export const SongRecognitionSignatureRequestSchema = z.object({
  signature: z.string().max(65536).regex(/^[A-Za-z0-9+/]+={0,2}$/, 'signature は base64 の文字列です')
    .describe('指紋（16 kHz・モノラルの音から作った SigX のバイト列）の base64。data URI の接頭辞は付けない。65536 文字まで'),
  sampleMs: z.number().int().min(3000).max(12000).describe('指紋を作った音の長さ（ミリ秒、3000〜12000）。指紋のヘッダーのサンプル数と合わなければ 400'),
  country: SongRecognitionRequestSchema.shape.country,
});

export const YoutubeTranscriptRequestSchema = z.object({
  url: z.string().min(1, 'url は必須です').describe('YouTube の動画 URL (watch・youtu.be・shorts・live・embed) か 11 文字の動画 ID。URL の t= は requestedStartSec として返す'),
  lang: z.string().optional().describe('字幕の言語。この言語の手動字幕、自動字幕の順に選び、無ければ他の言語').meta({ default: 'ja' }),
  fromSec: z.number().int().min(0).max(86_400).optional().describe('この秒から返す (続きは nextFromSec を渡す)').meta({ default: 0 }),
  maxChars: z.number().int().min(1).max(50_000).optional().describe(`返す字幕の最大文字数 (デフォルト: ${DEFAULT_MAX_CHARS})`).meta({ default: DEFAULT_MAX_CHARS }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const YoutubeChannelRequestSchema = z.object({
  url: z.string().min(1, 'url は必須です').describe('YouTube のチャンネルの URL (/@ハンドル・/channel/UC…・/c/名前・/user/名前)、@ハンドル、UC で始まる 24 文字のチャンネル ID'),
  limit: z.number().int().min(1).max(15).optional().describe('返す動画の最大数').meta({ default: 10 }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});
