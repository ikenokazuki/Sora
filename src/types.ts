import { z } from 'zod';
import { isModuleActive } from './mcp/registry.js';
import { finalizeOpenApi } from './rest_operations.js';
import { CountryContextReportSchema, CountryContextRequestSchema } from './services/country_intel/types.js';
import { SocialFetchInputSchema, SocialFetchResultSchema, SocialSearchInputSchema, SocialSearchResultSchema } from './services/social/types.js';
import { EvidencePageSchema } from './services/country_intel/detail.js';
import { EUDR_EXCLUSIONS, EUDR_GENERAL_EXCLUSIONS } from './services/eudr_annex.js';

/**
 * サービスのバージョン。GET / のレスポンスと OpenAPI ドキュメントで共有する。
 * package.json の version と同じ値を保つこと（以前 OpenAPI 側だけ 2.0.0 のまま取り残されていた）。
 */
export const SORA_VERSION = '5.0.0';
export const DEFAULT_MAX_CHARS = 30_000;
/** 一括スクレイプ（REST の /scrape/batch と、MCP の scrape の urls）の、1 ページあたりの maxChars の上限 */
export const SCRAPE_BATCH_MAX_CHARS = 50_000;
/** ハイライトを選ぶ全文（maxChars で切る前の本文）の上限。docs/superpowers/specs/2026-11-04-v4-extraction-and-params-design.md の 4 */
export const HIGHLIGHT_SOURCE_MAX_CHARS = 200_000;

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

export interface CookieParam {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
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



export interface RhoOptimizerCertificate {
  scope: 'score_defined_objective_only';
  valid: boolean;
  solver: 'exact' | 'ar';
  lowerBound: number;
  upperBound: number;
  relativeGap: number;
  epsilon: number;
  exact: boolean;
  iterations: number;
  postProcessed: boolean;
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
export const SCRAPE_RESPONSE_MODE_FIELD = IntegratedSearchResponseModeSchema.optional().describe('返却モード (デフォルト: "full")。"evidence": query に合うハイライトがあれば、content をハイライトに置き換える。本文に合う節が無いときは、ページの説明文を補完の証拠として返す').meta({ default: 'full' });

/** scrape・crawl_site 共通の includeMedia（search_deep は説明が違うので別に持つ） */
export const SCRAPE_INCLUDE_MEDIA_FIELD = z.boolean().optional().describe('画像・動画の URL（本文中の画像、ogImage と media）を応答に含めるか (デフォルト: true)。false で省き、本文の画像は [画像: alt] にする。formats に images を指定したときの images は省かない。formats の rawHtml の <img> は消さない。html は、記事以外のページ（rs-trafilatura の本文を使うページ）では false のとき画像が入らず、記事（Readability の本文）では残る').meta({ default: true });

/** scrape（url・urls）共通の mode */
export const SCRAPE_MODE_FIELD = z.enum(['auto', 'fast', 'browser']).optional().describe('動作モード: "auto" (デフォルト。JS 必須・確認画面・取得拒否のページと、formats に screenshot があるときだけブラウザ), "fast" (静的取得のみ。screenshot は撮れず warnings が付く), "browser" (常にブラウザ)').meta({ default: 'auto' });

/** scrape（url・urls）共通の headers */
export const SCRAPE_HEADERS_FIELD = z.record(z.string(), z.string()).optional().describe('リクエスト時に送信するカスタム HTTP ヘッダー連想配列 (例: {"Accept-Language": "ja", "User-Agent": "..."})。ブラウザでは、User-Agent と、ブラウザが送れないもの（Host など。warnings で知らせる）は送らない');

/** scrape（url・urls）共通の maskPii */
export const SCRAPE_MASK_PII_FIELD = z.boolean().optional().describe('メール・電話番号・クレジットカード番号等の個人情報・機密情報を自動マスキングするか (デフォルト: false)').meta({ default: false });

/** scrape・crawl_site・search_deep 共通の annotateTemporal */
export const ANNOTATE_TEMPORAL_FIELD = z.boolean().optional().describe('相対日付（明日・N 日後・来週金曜・来月など。「来週」だけは対象外）に絶対日付 [YYYY-MM-DD] を注記するか。基準は公開日時、無ければ今日 (デフォルト: false)').meta({ default: false });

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
  highlightMaxCount: z.number().int().min(1).max(10).optional().describe('ハイライトの件数。省略時は上位 3 件に、合計約 1,600 字に収まる節を足し（8 件まで）、拾えていない検索語を含む節も 1 つ足す。指定するとその件数まで'),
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
    highlightMaxCount: z
      .number()
      .int()
      .min(1)
      .max(10)
      .optional()
      .describe('ハイライトの件数。省略時は上位 3 件に、合計約 1,600 字に収まる節を足し（8 件まで）、拾えていない検索語を含む節も 1 つ足す。指定するとその件数まで'),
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
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか (デフォルト: false)').meta({ default: false }),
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
  clear: z.boolean().optional().describe('fill・type 時に既存の入力をクリアするか (デフォルト: true)').meta({ default: true }),
  distance: z.number().optional().describe('スクロール移動量 (px, デフォルト: 800)').meta({ default: 800 }),
  direction: z.enum(['down', 'up']).optional().describe('スクロール方向 (デフォルト: "down")').meta({ default: 'down' }),
});

export const BrowserActionRequestSchema = z.object({
  url: z.string().optional().describe('操作対象の Web ページ URL (新規開始時に指定、既存セッション継続時は省略可能)'),
  sessionId: z.string().optional().describe('既存の対話セッションID (前回の操作に続けて同じタブで操作する場合に指定)'),
  createSession: z.boolean().optional().describe('新しい対話セッションを作成し、次回以降も状態を維持するか (デフォルト: false)').meta({ default: false }),
  closeSession: z.boolean().optional().describe('指定したセッションを終了してブラウザリソースを解放するか (デフォルト: false)').meta({ default: false }),
  actions: z.array(BrowserActionStepSchema).optional().describe('順次実行するブラウザアクションの配列'),
  extract: z.object({
    markdown: z.boolean().optional().describe('操作後のページ本文を Markdown で抽出するか (デフォルト: true)').meta({ default: true }),
    html: z.boolean().optional().describe('操作後の生 HTML を抽出するか (デフォルト: false)').meta({ default: false }),
    screenshot: z.boolean().optional().describe('操作後の画面スクリーンショット（Base64 PNG）を取得するか (デフォルト: false)。セッションで撮影の指定なしに開いたページの CSS の背景画像と Web フォントは、次の遷移から出る').meta({ default: false }),
    screenshotFullPage: z.boolean().optional().describe('フルページスクリーンショットにするか (デフォルト: true)').meta({ default: true }),
    clipSelector: z.string().optional().describe('特定要素のみを切り抜く CSS セレクタ。セッションで撮影の指定なしに開いたページの CSS の背景画像と Web フォントは、次の遷移から出る'),
    maxChars: z.number().optional().describe('最大抽出文字数 (デフォルト: 30000)').meta({ default: 30000 }),
  }).optional().describe('操作完了後に抽出するデータ指定'),
  timeout: z.number().min(1).optional().describe('ページ遷移 (最初の URL・navigate) の待ち時間 (ミリ秒, デフォルト: 30000)。全体の制限時間ではない').meta({ default: 30000 }),
});

export const CrawlRequestSchema = z.object({
  url: z.string().min(1, 'url は必須です').describe('クロール開始のベース URL (例: "https://example.com/docs")'),
  maxPages: z.number().int().min(1).max(50).optional().describe('巡回する最大ページ数 (デフォルト: 10, 最大: 50)').meta({ default: 10 }),
  maxDepth: z.number().int().min(1).max(5).optional().describe('リンク探索の最大深度 (デフォルト: 2, 上限: 5)').meta({ default: 2 }),
  includePatterns: z.array(z.string()).optional().describe('対象を絞り込むワイルドカードパターン (例: ["/docs/**", "/guide/*"])'),
  excludePatterns: z.array(z.string()).optional().describe('クロールから除外するワイルドカードパターン (例: ["/tag/**", "*.pdf"])'),
  formats: z.array(ScrapeFormatSchema).optional().describe('取得する形式配列 (デフォルト: ["markdown"])。markdown を含めなければ content を省く').meta({ default: ['markdown'] }),
  onlyMainContent: z.boolean().optional().describe('記事本文のみ抽出するか (デフォルト: true)').meta({ default: true }),
  query: z.string().optional().describe('巡回ページからハイライトを抽出するキーワード'),
  responseMode: SCRAPE_RESPONSE_MODE_FIELD,
  highlightMaxCount: z.number().int().min(1).max(10).optional().describe('ハイライトの件数。省略時は上位 3 件に、合計約 1,600 字に収まる節を足し（8 件まで）、拾えていない検索語を含む節も 1 つ足す。指定するとその件数まで'),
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
  limit: z.number().int().min(1).max(1000).optional().describe('取得する最大 URL 件数 (デフォルト: 200, 最大: 1000)').meta({ default: 200 }),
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
  updated: VideoSearchUpdatedSchema.optional().describe('投稿日の期間 (デフォルト: "all")').meta({ default: 'all' }),
  platform: VideoPlatformSchema.optional().describe('動画サイト (デフォルト: "all")').meta({ default: 'all' }),
  transcripts: z.number().int().min(0).max(5).optional().describe('上位の YouTube 動画の何本に、検索語に関係する字幕の部分を付けるか (デフォルト: 0, 最大: 5)。youtube モジュールが無効なら付かない').meta({ default: 0 }),
  transcriptChars: z.number().int().min(500).max(10_000).optional().describe('字幕を付ける動画 1 本あたりの最大文字数 (デフォルト: 2000)').meta({ default: 2000 }),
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
  limit: z.number().int().min(1).max(50).optional().describe('取得件数 (デフォルト: 10, 最大 10 件。大きい値を指定しても 10 件)').meta({ default: 10 }),
  page: z.number().int().min(1).max(100).optional().describe('ページ番号 (1-based, 上限: 100)。limit によらず 10 件ずつ進む。漏れなく続けるには limit を省く'),
  status: ChiebukuroStatusSchema.optional()
    .describe('回答状況: "all"(すべて, デフォルト), "open"(回答受付中), "vote"(投票受付中), "solved"(解決済み)')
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
  page: z.number().int().min(1).max(100).optional().describe('ページ番号 (1-based, デフォルト: 1, 上限: 100。limit 件ずつ進む)').meta({ default: 1 }),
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
    'date は実在する日付 (YYYYMMDD) にしてください').optional().describe('検索日 (YYYYMMDD形式, 例: "20260825")'),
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
  useAirline: z.boolean().optional().describe('空路を使う (デフォルト: true)').meta({ default: true }),
  useShinkansen: z.boolean().optional().describe('新幹線を使う (デフォルト: true)').meta({ default: true }),
  useExpress: z.boolean().optional().describe('有料特急を使う (デフォルト: true)').meta({ default: true }),
  useHighwayBus: z.boolean().optional().describe('高速バスを使う (デフォルト: true)').meta({ default: true }),
  useLocalBus: z.boolean().optional().describe('路線バスを使う (デフォルト: true)').meta({ default: true }),
  useFerry: z.boolean().optional().describe('フェリーを使う (デフォルト: true)').meta({ default: true }),
};

// REST だけが受ける日時の指定。date・time より優先される
export const TransitRouteRequestSchema = z.object({
  ...TRANSIT_ROUTE_INPUT_SHAPE,
  year: z.number().int().min(2000).max(2100).optional().describe('年 (date より優先)'),
  month: z.number().int().min(1).max(12).optional().describe('月 (date より優先)'),
  day: z.number().int().min(1).max(31).optional().describe('日 (date より優先)'),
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
  days: z.number().int().min(1).max(8).optional().describe('取得する予報日数 (1〜8日, デフォルト: 7)').meta({ default: 7 }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const SEARCH_WEB_INPUT_SHAPE = {
  query: z.string().min(1, 'query は必須です').describe('Web 検索キーワード'),
  includeDomains: z.array(z.string()).optional().describe('結果を絞り込むドメイン配列 (例: ["natalie.mu"])'),
  excludeDomains: z.array(z.string()).optional().describe('結果から除外するドメイン配列'),
  updated: z.enum(['all', 'day', 'week', 'year']).optional().describe('期間指定: "all"(全期間), "day"(24h以内), "week"(1週間以内), "year"(1年以内)'),
  formats: z.array(ScrapeFormatSchema).optional().describe('指定時のみ上位検索結果をスクレイプし、要求形式を付与する'),
  limit: z.number().int().min(1).max(20).optional().describe('取得件数 (最大: 20。formats指定時に省略した場合は5。formats未指定かつlimit省略時は軽量provider searchの既定結果件数を維持)'),
  maxChars: z.number().int().min(1).max(50_000).optional().describe('formats指定時の各ページ最大文字数 (デフォルト: 30000)').meta({ default: 30000 }),
  onlyMainContent: z.boolean().optional().describe('formats指定時に本文領域のみ抽出するか (デフォルト: true)').meta({ default: true }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか (デフォルト: false)').meta({ default: false }),
  verbose: z.boolean().optional().describe('デバッグ用: retrievalQueries 等の検索診断を含めるか (デフォルト: false)').meta({ default: false }),
};
export const SearchWebQuerySchema = z.object(SEARCH_WEB_INPUT_SHAPE);
export const SearchWebRequestSchema = SearchWebQuerySchema;
export type SearchWebRequest = z.infer<typeof SearchWebRequestSchema>;

export const INTEGRATED_SEARCH_INPUT_SHAPE = {
  query: z.string().min(1, 'query は必須です').describe('検索キーワード (例: "TypeScript 5.5 新機能", "最新AI動向")'),
  limit: z.number().int().min(1).max(20).optional().describe('本文取得する上位結果件数 (デフォルト: 5, 最大: 20)。取得に失敗したページは次の候補で補うため results が limit を超えることがあり、adaptiveScrape:true では証拠不足の間 scrapeBudget まで増える。X 投稿は別枠 (realtimeLimit)').meta({ default: 5 }),
  scrapeContent: z.boolean().optional().describe('上位結果のページ本文を取得するか (デフォルト: true)').meta({ default: true }),
  adaptiveScrape: z.boolean().optional().describe('回答根拠が不足する場合に候補ページを追加取得するか (デフォルト: false、scrapeContent: true の場合のみ有効)').meta({ default: false }),
  scrapeBudget: z.number().int().min(1).max(20).optional().describe('adaptiveScrape 有効時の取得上限 (デフォルト: 8、最大: 20)。limit 未満を指定した場合は limit まで引き上げます').meta({ default: 8 }),
  includeRealtime: z.boolean().optional().describe('リアルタイム最新速報 (X) も併せて取得するか (デフォルト: true)').meta({ default: true }),
  realtimeSort: z.enum(['recent', 'popular']).optional().describe('リアルタイム速報のソート順: "recent"(新着順, デフォルト), "popular"(人気順)').meta({ default: 'recent' }),
  realtimeFocus: z.enum(['official', 'public']).optional().describe('X 投稿で優先する発信者。official: 本人・公式（予定・告知・事実確認）、public: 本人以外（評判・感想・炎上・現地の様子）。省略時はクエリの語から判定（評判・炎上・口コミ などがあれば public）'),
  realtimeAnchor: z.string().max(100).optional().describe('X 検索で守る固有名詞（人名・グループ名・作品名・会場名など、クエリ中の語）。分かる場合は渡すと、緩和検索でこの語を落とさない。クエリの語に無ければ無視して推定する'),
  realtimeLimit: z.number().int().min(1).max(100).optional().describe('返す X 投稿の上限（公式の投稿は別枠）。省いた件数は realtime.omittedCount に入る。20 より大きくすると取得も増やす（1 回の取得は 40 件まで）。公式アカウントの投稿は別枠で追加されるため realtime.items は上限に公式枠（official は5件まで、public は2件まで）を足した数になる (デフォルト: 20)').meta({ default: 20 }),
  officialAccountId: z.string().optional().describe('公式XアカウントID (例: "kimisora_JPN")。指定時は公式アカウントの最新告知を優先取得して先頭に配置します（realtimeFocus が public の時は後ろに最大2件）'),
  includeMedia: z.boolean().optional().describe('画像・動画の URL（X 投稿の media、各ページの ogImage と media、本文中の画像）を応答に含めるか (デフォルト: true)。false で省く。画像の内容が必要な質問では省かない。formats に images を指定したときの images は省かない').meta({ default: true }),
  maxChars: z.number().int().min(1).max(50_000).optional().describe('各ページの markdown とハイライトの最大文字数 (デフォルト: 30000。html には効かない)').meta({ default: 30000 }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか (デフォルト: false)').meta({ default: false }),
  includeDomains: z.array(z.string()).optional().describe('結果を絞り込むドメイン配列'),
  excludeDomains: z.array(z.string()).optional().describe('結果から除外するドメイン配列'),
  updated: z.enum(['all', 'day', 'week', 'year']).optional().describe('期間指定: "all"(全期間), "day"(24h以内), "week"(1週間以内), "year"(1年以内)'),
  onlyMainContent: z.boolean().optional().describe('記事本文のみを抽出するか (デフォルト: true)').meta({ default: true }),
  formats: z.array(ScrapeFormatSchema).optional().describe('指定フォーマット配列 (例: ["markdown", "tables"])。指定時は要求形式のみを抽出し、evidenceモードでも明示要求された形式を保持します。X の投稿の結果は指定しなくても本文を残す。タイムラインのページは、realtime に同じアカウントの投稿があるときは本文を省く'),
  annotateTemporal: ANNOTATE_TEMPORAL_FIELD,
  highlightMaxCount: z.number().int().min(1).max(10).optional().describe('ハイライトの件数。省略時は上位 3 件に、合計約 1,600 字に収まる節を足し（8 件まで）、拾えていない検索語を含む節も 1 つ足す。指定するとその件数まで'),
  verbose: z.boolean().optional().describe('デバッグ用: 内部詳細メタデータを含めるか (デフォルト: false)。true なら responseMode は "full" になる').meta({ default: false }),
  scrapeDeadlineMs: z.number().int().min(0).max(120_000).optional().describe('遅いページの打ち切り上限 (ms。省略時は運用者の既定、未設定なら0=無効)。半数が揃って5秒後または上限到達で打ち切り、deadlineExceeded:true とスニペットで返す。本文のある遅いページも落ちる'),
  videos: z.number().int().min(0).max(5).optional().describe('動画の中身が要るとき、上位の YouTube 動画の字幕を何本読むか (デフォルト: 0, 最大: 5)。youtube モジュールが無効・scrapeContent: false・query に URL があるときは 0').meta({ default: 0 }),
  maxTotalChars: z.number().int().min(1000).max(500_000).optional().describe('本文 Markdown 合計の文字数上限。上位ほど多く配分し、超過は段落境界で切り詰める (markdownTruncated 付与、highlights は残す。切り詰めのとき本文の塊を先に残し、短いリンクだけのナビの塊を先に落とす)。未指定なら無制限'),
  // 既定は evidence（ハイライト中心）。測定は docs/evaluations/response-compression/results.md。
  // 全文が要る呼び出し側は responseMode: 'full' を渡す。
  responseMode: IntegratedSearchResponseModeSchema.optional().default('evidence').describe('返却モード (デフォルト: "evidence"。verbose: true なら "full")。"evidence": 検索語に合う highlights を返し、安全条件を満たす結果だけ全文 Markdown を省く（highlights が本文とほぼ同じ長さの結果は highlights の代わりに全文を返す。ただし本文が maxChars で切れた結果は、highlights を切る前の全文から選ぶので、入れ替えずに highlights を返す）。日時・作詞者など局所的な事実の確認はこのままでよい。"full": 全文と周辺文脈を返す。全文要約、網羅的な列挙・調査、複数観点の比較、ページ全体の文脈が必要な場合は full を指定する。evidence で必要項目が欠ける・根拠が曖昧・ソース間で矛盾する場合は full または formats:["markdown"] で再取得する。formats:["markdown"] を明示した場合は evidence でも全文 Markdown を保持する。'),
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
  limit: z.number().int().min(1).max(20).optional().describe('取得件数 (1〜20, デフォルト: 5)').meta({ default: 5 }),
  minIntensity: EarthquakeScaleSchema.optional()
    .describe('最小震度コード (10=震度1, 20=震度2, 30=震度3, 40=震度4, 45=震度5弱, 50=震度5強, 55=震度6弱, 60=震度6強, 70=震度7, デフォルト: 10)')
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
  country: z.string().optional().describe('国コード (デフォルト: "jp")').meta({ default: 'jp' }),
  limit: z.number().int().min(1).max(50).optional().describe('取得件数 (1〜50, デフォルト: 20)').meta({ default: 20 }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const ArtistSearchRequestSchema = z.object({
  query: z.string().min(1, 'query は必須です').describe('アーティスト名'),
  country: z.string().optional().describe('国コード (デフォルト: "jp")').meta({ default: 'jp' }),
  entity: z.enum(['song', 'album', 'musicArtist']).optional().describe('検索エンティティ: "song" (楽曲一覧), "album" (アルバム一覧), "musicArtist" (アーティスト情報) (デフォルト: "song")').meta({ default: 'song' }),
  limit: z.number().int().min(1).max(50).optional().describe('取得件数 (1〜50, デフォルト: 20)').meta({ default: 20 }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const MusicSearchRequestSchema = z.object({
  query: z.string().min(1, 'query は必須です').describe('検索キーワード (曲名、アーティスト名、アルバム名)'),
  country: z.string().optional().describe('国コード (デフォルト: "jp")').meta({ default: 'jp' }),
  entity: z.enum(['song', 'album', 'musicArtist']).optional().describe('検索エンティティ: "song", "album", "musicArtist" (デフォルト: "song")').meta({ default: 'song' }),
  attribute: z.enum(['songTerm', 'artistTerm', 'albumTerm']).optional().describe('属性絞り込み: "songTerm" (曲名), "artistTerm" (アーティスト名), "albumTerm" (アルバム名)'),
  limit: z.number().int().min(1).max(50).optional().describe('取得件数 (1〜50, デフォルト: 20)').meta({ default: 20 }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const LawSearchRequestSchema = z.object({
  keyword: z.string().min(1, 'keyword は必須です').describe('法令検索キーワード (法令名、単語)'),
  limit: z.number().int().min(1).max(50).optional().describe('取得件数 (1〜50, デフォルト: 20)').meta({ default: 20 }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const LawDataRequestSchema = z.object({
  lawId: z.string().min(1, 'lawId は必須です').describe('e-Gov 法令 ID (例: "129AC0000000089")'),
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
  limit: z.number().int().min(1).max(30).optional().describe('取得件数 (1〜30, デフォルト: 10)').meta({ default: 10 }),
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
  htsCode: z.string().optional().describe('ユーザーから明示された既知のHTSコード（指定時は最優先で検証）。推測・候補値は入れず、分類したいときは省略する（Sora が公式データと判例から特定する）'),
  targetAge: z.enum(['adult', 'child', 'unknown']).optional().describe('対象年齢層（child: 12歳以下の子供向け, adult: 一般/大人向け, unknown: 未指定/不明）。【推測値のでっち上げ厳禁】不明な場合は省略しユーザーに確認すること'),
  material: z.string().optional().describe('主な素材（例: plastic, wood, metal, cotton）。【推測値のでっち上げ厳禁】不明な場合は省略しユーザーに確認すること。衣料は "100% polyester" の形（16 CFR 1610.1(d)(2)）'),
  productCategory: z.string().optional().describe('製品カテゴリ（例: toy, apparel, cosmetics, food, electronics, helmet）。推測の検索語には入るが、CPSCの判定は読まない。【推測値の入力厳禁】不明な場合は省略すること'),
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
const GccIdentifierTypeSchema = z.enum(['sku', 'model', 'gtin', 'upc', 'serial', 'registered', 'other']);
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
  items: z.array(GccItemInputSchema).min(1).max(50).describe('1 件 1 製品（最大 50 件）'),
  certifier: GccPartySchema.optional().describe('証明者（輸入品は輸入者。16 CFR 1110.7）。省くと証明書にしない（サーバーの既定は無い）'),
  recordCustodian: GccPartySchema.optional().describe('試験の記録を持つ人（役職でよい。16 CFR 1110.11(a)(4)）。省くと証明書にしない（サーバーの既定は無い）'),
  orderNumber: z.string().optional(),
  awbNumber: z.string().optional(),
  carrier: z.string().optional(),
  invoiceNumber: z.string().optional(),
  allowDraft: z.boolean().optional().describe('足りない項目があっても下書きを返す（false ではエラー）').meta({ default: false }),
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
// 住所データ（ABR）: 郵便番号・正規化・逆ジオコーディング。結果は内部の型をそのまま返すので、主要項目だけを定義する。
const AddressDatasetSchema = z.object({
  source: z.string(),
  updatedAt: z.string().nullable().describe('使ったデータのうち最も古い取得元の最終更新日 (YYYY-MM-DD)'),
  stale: z.boolean().describe('確認日時が期限の2倍を超えたデータを使った'),
}).describe('答えに使ったデータの新しさ');
/** 住所に当たる郵便番号（逆引き・正規化・逆ジオコーディング・施設の住所） */
const AddressPostalCodeSchema = z.object({
  zipcode: z.string(),
  town: z.string().describe('町域（括弧の注記を除いた名前。市区町村の既定番号は空）'),
  townRaw: z.string().describe('郵便番号データの町域の欄のまま'),
  exact: z.boolean().describe('括弧の注記（丁目・番地の範囲、通り名）まで解釈して、この住所に当たる'),
  fallback: z.boolean().describe('町字の専用番号が無く、市区町村の既定番号を返した'),
});
const addressResultBase = {
  incomplete: z.boolean().optional().describe('待ち時間までにデータが揃わず、取れている範囲で答えた。数秒後の再呼び出しで完全になる'),
  pending: z.array(z.string()).optional().describe('取得中のデータ'),
  unavailable: z.array(z.object({ artifact: z.string(), message: z.string() })).optional().describe('取得に失敗したか、Sora の構築の順番・予算で断られたデータ (artifact) と理由。取れている範囲で答えた (incomplete)'),
  dataset: AddressDatasetSchema,
  attribution: z.string().describe('出典・加工の明記。結果を表示・公開する際に必ず併記する'),
};

export const PostalCodeRequestSchema = z.object({
  zipcode: z.string().trim().optional().describe('郵便番号 (例: "100-0014", "〒100-0014")。住所候補を引く。address とは排他'),
  address: z.string().trim().max(300).optional().describe('住所 (例: "東京都千代田区永田町1-7-1")。郵便番号を引く。zipcode とは排他'),
});
export const PostalCodeResultSchema = z.looseObject({
  zipcode: z.string().optional().describe('順引き時の 7 桁の郵便番号'),
  count: z.number().int().optional().describe('順引き時の候補数。該当なしは 0'),
  candidates: z.array(z.looseObject({
    kind: z.enum(['general', 'office', 'po_box']), prefecture: z.string(), city: z.string(), town: z.string(),
    townRaw: z.string().describe('郵便番号データの町域の欄のまま'),
    detail: z.string().optional().describe('事業所の小字・丁目・番地等'),
    office: z.string().optional().describe('事業所名 (office / po_box のみ)'),
    lgCode: z.string().optional(), machiazaIds: z.array(z.string()).optional().describe('当たる町字の ID (アドレス・ベース・レジストリ)'),
    lat: z.number().optional(), lon: z.number().optional(),
    locationLevel: z.number().int().optional().describe('座標の細かさ。2 市区町村 / 3 町字 / 8 番地'),
  })).optional(),
  address: z.string().optional(), normalized: z.string().optional(), level: z.number().int().optional(),
  postalCodes: z.array(AddressPostalCodeSchema).optional().describe('逆引き時の郵便番号。fallback は市区町村の既定番号'),
  ...addressResultBase,
});

export const NormalizeAddressRequestSchema = z.object({
  address: z.string().trim().min(1).max(300).describe('正規化する住所。先頭の〒郵便番号は postalCode として分離する'),
  level: z.number().int().min(1).max(8).optional().describe('正規化する最大の階層 (1〜8、既定 8)。8 は番地・号まで').meta({ default: 8 }),
  zipcode: z.string().trim().optional().describe('住所と突き合わせる郵便番号。市区町村の無い住所は、この番号の市区町村を補って解決する。checks.zipcode に match / partial / mismatch / unknown を返す'),
  lat: z.number().min(-90).max(90).optional().describe('突き合わせる緯度 (lon とペア)。checks.coordinates を返す'),
  lon: z.number().min(-180).max(180).optional().describe('突き合わせる経度 (lat とペア)'),
  compareAddress: z.string().trim().max(300).optional().describe('名寄せの相手の住所。checks.compare に一致する最も深い階層と違いを返す'),
});
export const NormalizeAddressResultSchema = z.looseObject({
  input: z.string(), postalCode: z.string().optional(),
  pref: z.string().optional(), city: z.string().optional(), town: z.string().optional(), addr: z.string().optional(),
  other: z.string().describe('正規化できなかった残り (建物名など)'),
  normalized: z.string().describe('pref + city + town + addr'),
  level: z.number().int().describe('0 不明 / 1 都道府県 / 2 市区町村 / 3 町字 / 8 番地・号'),
  numberSource: z.enum(['rsdt', 'chiban', 'mlit']).nullable().describe('番地・号を何で照合したか。存在確認は証拠であって証明ではない。mlit は国土交通省の街区レベル位置参照情報で、街区符号まで（号は未照合。point.level は 7）。null は整形のみで未照合'),
  keys: z.record(z.string(), z.unknown()).describe('結合キー (prefCode, lgCode, machiazaId, blk, rsdt, prc)'),
  point: z.object({ lat: z.number(), lon: z.number(), level: z.number().int() }).optional().describe('代表点。level は 8 番地・号の点 / 7 街区の代表点 (国土交通省) / 3 町字 / 2 市区町村。精度は level で判断する'),
  pointSource: z.enum(['mlit']).optional().describe('point を国土交通省の街区の点で補ったとき mlit (ABR の地番に位置参照が無い場合。point.level は 7)'),
  postalCodes: z.array(AddressPostalCodeSchema),
  checks: z.looseObject({
    zipcode: z.looseObject({
      status: z.enum(['match', 'partial', 'mismatch', 'unknown']).describe('match 町域の番号に含まれる / partial 同じ市区町村の別の町・既定の番号 / mismatch 別の市区町村・存在しない / unknown 住所を解釈できない'),
      zipcode: z.string(), reason: z.string(),
      expected: z.array(z.looseObject({ zipcode: z.string() })).describe('この住所に当たる郵便番号'),
    }).optional().describe('zipcode 指定時 (または住所の先頭の郵便番号) の、住所との突き合わせ'),
    coordinates: z.looseObject({
      status: z.enum(['match', 'partial', 'mismatch', 'unknown']).describe('match 住所が主張する階層まで一致 (番地・号は 150m 以内) / partial 同じ町字で番地・号が違う・同じ市区町村で町が違う / mismatch 市区町村が違う / unknown 住所を解釈できない'),
      reason: z.string(),
      distanceMeters: z.number().optional().describe('最寄りの住所の点までの距離'),
      nearest: z.looseObject({ normalized: z.string().optional(), level: z.number().int() }).nullable().describe('渡された座標の最寄りの住所'),
      incomplete: z.boolean().optional().describe('突き合わせに使うデータが間に合わなかった。最寄りの住所が町字止まりになるので、判定は暫定。数秒後の再呼び出しで確かめる'),
      pending: z.array(z.string()).optional().describe('取得中のデータ'),
    }).optional().describe('lat / lon 指定時の、住所との突き合わせ'),
    compare: z.looseObject({
      relation: z.enum(['identical', 'same-block', 'same-town', 'same-city', 'same-prefecture', 'different']),
      sameLevel: z.number().int().describe('キーが一致した最も深い階層 (0 / 1 / 2 / 3 / 8)'),
      differences: z.array(z.string()).describe('違いのある部分'),
      other: z.looseObject({ input: z.string(), normalized: z.string(), level: z.number().int() }),
    }).optional().describe('compareAddress 指定時の、2 つの住所の名寄せ'),
  }).optional().describe('指定した突き合わせ (zipcode / coordinates / compare)'),
  ...addressResultBase,
});

export const ReverseGeocodeRequestSchema = z.object({
  lat: z.number().min(-90).max(90).describe('緯度'),
  lon: z.number().min(-180).max(180).describe('経度'),
  maxDistanceMeters: z.number().int().min(1).max(2000).optional().describe('番地・号の点を探す範囲m (既定 300、最大 2000)').meta({ default: 300 }),
});
export const ReverseGeocodeResultSchema = z.looseObject({
  lat: z.number(), lon: z.number(),
  found: z.boolean(),
  reason: z.string().optional().describe('found が false の理由'),
  address: z.looseObject({
    pref: z.string(), city: z.string(), town: z.string().optional(), addr: z.string().optional().describe('番地・号 (level 8 のみ)'),
  }).optional().describe('見つけた住所の構成要素'),
  normalized: z.string().optional(),
  level: z.number().int().describe('8 番地・号 / 3 町字 / 2 市区町村 / 0 見つからない'),
  numberSource: z.enum(['rsdt', 'chiban', 'mlit']).nullable().describe('番地・号の点の出所。mlit は国土交通省の街区の点で、ABR の点が範囲内に無いときだけ (point.level は 7、号は無い)'),
  point: z.object({ lat: z.number(), lon: z.number(), level: z.number().int() }).optional().describe('見つけた点 (番地・号、街区、町字、市区町村の代表点)'),
  distanceMeters: z.number().optional().describe('最寄りの点までの距離。ポリゴンの包含判定ではなく代表点による最寄り判定'),
  approximate: z.boolean().optional(),
  keys: z.record(z.string(), z.unknown()),
  postalCodes: z.array(AddressPostalCodeSchema).optional(),
  alternatives: z.array(z.object({
    normalized: z.string(), level: z.number().int(), distanceMeters: z.number(),
    numberSource: z.enum(['rsdt', 'chiban', 'mlit']).nullable(),
  })).optional().describe('近くのほかの住所の候補'),
  ...addressResultBase,
});

export const PoiSearchRequestSchema = z.object({
  query: z.string().trim().min(1).max(200).optional().describe('施設・住所キーワード (例: "ラーメン", "カフェ"。地名は center へ)'),
  lat: z.number().min(-90).max(90).optional().describe('中心緯度 (lon とペア指定)'),
  lon: z.number().min(-180).max(180).optional().describe('中心経度、経度が先 (lat とペア指定)'),
  radiusMeters: z.number().int().min(1).max(100000).optional().describe('中心からの半径m (デフォルト: 5000、bbox 指定時は無視)').meta({ default: 5000 }),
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
export const PoiItemSchema = z.object({
  name: z.string().describe('施設名'),
  nameKana: z.string().optional().describe('施設名カナ'),
  prefecture: z.string().optional().describe('都道府県'),
  city: z.string().optional().describe('市区町村'),
  address: z.string().optional().describe('所在地'),
  category: z.string().optional().describe('正規化カテゴリ'),
  lat: z.number().optional().describe('緯度 (WGS84)'),
  lng: z.number().optional().describe('経度 (WGS84)'),
  level: z.number().int().optional().describe('ジオコーディング精度'),
  source: z.string().optional().describe('代表出所 (jff/overture 等)'),
  licenses: z.array(z.string()).describe('保存時に保持する出所ライセンス一覧'),
  attributions: z.array(z.string()).describe('保存時に保持する帰属表示'),
  addressInfo: z.object({
    normalized: z.string().describe('正規化した住所'),
    level: z.number().int().describe('正規化レベル (2 市区町村 / 3 町字 / 8 番地・号)'),
    numberSource: z.enum(['rsdt', 'chiban', 'mlit']).nullable().describe('番地・号を何で照合したか。mlit は街区符号まで。null は未照合'),
    keys: z.record(z.string(), z.unknown()).describe('結合キー (lgCode, machiazaId など)'),
    postalCodes: z.array(AddressPostalCodeSchema),
    check: z.object({
      status: z.enum(['match', 'partial', 'mismatch', 'unknown']).describe('住所と施設の座標の突き合わせ結果'),
      distanceMeters: z.number().optional(),
    }),
  }).optional().describe('withAddress 指定時だけ。住所を解釈できた施設に付く'),
  addressIncomplete: z.boolean().optional().describe('withAddress 指定時だけ。住所データが揃う前に調べた（addressInfo が無い、または町字止まりなど暫定）。解釈できない住所には付かない'),
});
export const PoiSearchResultSchema = z.object({
  query: z.string().optional().describe('検索クエリ'),
  centerResolved: z.object({
    input: z.string(), address: z.string().optional(), lat: z.number(), lon: z.number(),
    source: z.enum(['nominatim', 'gsi', 'abr']).optional(),
    attribution: z.string().optional().describe('座標解決の出典表示。結果を表示・公開する際に併記する'),
    needsVerification: z.boolean().describe('取得元の要確認フラグ。解決先が意図した地域か確認する'),
  }).optional().describe('center地名の解決結果（取得元・住所・座標・要確認フラグ）'),
  count: z.number().describe('返却件数'),
  pois: z.array(PoiItemSchema).describe('施設一覧'),
  source: z.literal('openpoi').describe('データソース'),
  attribution: z.string().describe('OpenPOI API の出典表示。公開時は pois[].attributions と併せて表示すること'),
  addressAttribution: z.string().optional().describe('withAddress 指定時だけ。addressInfo を付けた施設があるときの、住所データの出典・加工の明記。地番を使った結果には法務省の出典も含む。公開時は併せて表示すること'),
  addressIncomplete: z.boolean().optional().describe('withAddress 指定時だけ。待ち時間までに住所データが揃わなかった、または取得に失敗した施設がある'),
  addressPending: z.array(z.string()).optional().describe('withAddress 指定時だけ。取得中の住所データ'),
  addressUnavailable: z.array(z.object({ artifact: z.string(), message: z.string() })).optional().describe('withAddress 指定時だけ。取得に失敗した住所データと理由'),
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

export const ScheduleItemSchema = EventItemSchema.extend({
  sources: z.array(z.string()).describe('この予定を載せていたページの URL'),
});

export const FieldEvidenceSchema = z.object({
  value: z.union([z.string(), z.number(), z.boolean()]).describe('抽出された値'),
  source: z.enum(['jsonld', 'dom', 'meta']).describe('抽出ソース'),
});

export const TemporalAnchorSchema = z.object({
  expression: z.string().describe('検出された相対時間表現 (例: "明日", "来週金曜日")'),
  referenceDate: z.string().describe('基準日時 (例: "2026-09-01")'),
  resolvedDate: z.string().describe('絶対日時解決結果 (例: "2026-09-02")'),
  resolvedDayOfWeek: z.string().optional().describe('解決された曜日 (例: "水曜日")'),
  confidence: z.enum(['high', 'medium']).describe('信頼度'),
});

export const HighlightItemSchema = z.object({
  text: z.string().describe('抽出された重要文（ハイライト）本文'),
  score: z.number().describe('関連性・重要度スコア'),
});


export const EvidenceDiagnosticsSchema = z.object({
  queryCoverage: z.number().describe('クエリ語句網羅率 (0.0〜1.0)'),
  matchedTerms: z.array(z.string()).describe('本文中にマッチした検索語句リスト'),
  missingTerms: z.array(z.string()).describe('マッチしなかった未充足語句リスト'),
  candidateCount: z.number().describe('スコア > 0 の候補ブロック数'),
  topScore: z.number().describe('最高関連スコア'),
  weakEvidenceSignal: z.boolean().describe('根拠薄弱フラグ (coverage < 0.35 または candidateCount === 0)'),
  reasons: z.array(z.string()).describe('判定理由 (例: ["low_query_coverage", "no_matching_blocks"])'),
});

// --- 1. システム系 レスポンススキーマ ---
export const SystemInfoResponseSchema = z.object({
  service: z.string().describe('サービス識別名 ("sora")'),
  description: z.string().describe('サービス概要説明'),
  version: z.string().describe('現在の API バージョン'),
  endpoints: z.record(z.string(), z.string()).describe('公開エンドポイント一覧マッピング'),
});

const DependencyStatusSchema = z.object({
  status: z.enum(['ok', 'error', 'unavailable']).describe('疎通状態'),
  latencyMs: z.number().optional().describe('応答時間 (ms)'),
  message: z.string().optional().describe('失敗・利用不可の理由'),
});

/** キャッシュから返した応答に付く項目。キャッシュを使うエンドポイントの応答スキーマに共通で足す。 */
const CACHE_META_SHAPE = {
  cached: z.boolean().optional().describe('キャッシュから返したか（キャッシュから返した時だけ true）'),
  cachedAt: z.string().optional().describe('キャッシュに保存した日時 (ISO 8601。キャッシュから返した時のみ)'),
  ageSeconds: z.number().optional().describe('キャッシュに保存してからの経過秒数（キャッシュから返した時のみ）'),
};

/** 隔離の状態（SORA_ISOLATION=strict のとき、管理者の鍵の関所の中だけ。standard は付かない） */
export const IsolationStatusSchema = z
  .object({
    level: z.literal('strict').describe('運用の水準'),
    browser: z.object({
      sandbox: z.enum(['on', 'off', 'unknown']).describe('直近に起動した Chromium のサンドボックス。起動する前は unknown'),
      connection: z.enum(['pipe', 'port']).describe('Chromium との接続。pipe は TCP のデバッグポートを開かない。port は 127.0.0.1 で待ち受ける'),
      processes: z.object({
        active: z.number().describe('tenant ごとの Chromium のプロセスのうち、いま番号（uid）を持っている数'),
        max: z.number().describe('同時に持てる上限'),
      }),
    }),
    egressGateway: z.object({
      enabled: z.boolean().describe('出口のゲートウェイを使う設定か'),
      started: z.boolean().describe('ゲートウェイを始めている（待ち受けている）か'),
    }),
    authKeys: z
      .object({
        keys: z.number().describe('いま使っている鍵の表の、鍵の数'),
        tenants: z.number().describe('いま使っている鍵の表の、利用者（name）の数'),
        stale: z.boolean().describe('鍵ファイルを読み直せず、前の表で動いているか（消した鍵・管理者から外した鍵が、まだ有効な状態）'),
        staleSeconds: z.number().describe('stale のとき、前の表で動き始めてからの秒数。stale でなければ 0'),
      })
      .optional()
      .describe('鍵の表（鍵ファイルを使っていて、表があるときだけ）'),
  })
  .describe('隔離の状態（strict のとき、管理者の鍵の関所の中だけ）');

export const HealthResponseSchema = z.object({
  status: z.string().describe('稼働ステータス ("ok"。detailed で SQLite 障害時は "degraded")'),
  service: z.string().describe('サービス名 ("sora")'),
  version: z.string().optional().describe('API バージョン'),
  uptimeSeconds: z.number().optional().describe('プロセス稼働時間 (秒、detailed のみ)'),
  activeBrowserSessions: z.number().optional().describe('対話型ブラウザセッション数 (detailed のみ)'),
  dependencies: z.object({
    sqlite: DependencyStatusSchema,
    chromium: DependencyStatusSchema,
    yahooMcp: DependencyStatusSchema,
    jma: DependencyStatusSchema,
    p2pquake: DependencyStatusSchema,
    egov: DependencyStatusSchema,
  }).optional().describe('依存先ごとの疎通状態 (detailed のみ)'),
  isolation: IsolationStatusSchema.optional().describe('隔離の状態 (detailed かつ SORA_ISOLATION=strict のみ。管理者の鍵が要る)'),
  cachedEntries: z.number().optional().describe('キャッシュエントリ数'),
  chromiumAvailable: z.boolean().optional().describe('Chromium ブラウザの利用可否'),
  yahooMcpAvailable: z.boolean().optional().describe('Yahoo MCP バイナリの利用可否'),
  activeMcpSessions: z.number().optional().describe('アクティブな MCP セッション数'),
  timestamp: z.string().describe('ヘルスチェック実行日時 (ISO 8601)'),
});

export const MetricsResponseSchema = z.object({
  status: z.string().describe('ステータス ("ok")'),
  service: z.string().describe('サービス名 ("sora")'),
  version: z.string().describe('API バージョン'),
  uptimeSeconds: z.number().describe('プロセス稼働時間 (秒)'),
  cache: z.object({
    size: z.number().describe('現在のキャッシュ件数'),
    maxSize: z.number().describe('キャッシュ件数の上限'),
    bytes: z.number().describe('メモリキャッシュの容量 (JSON の UTF-8 のバイト数の合計)'),
    maxBytes: z.number().describe('メモリキャッシュの容量の上限 (SORA_ISOLATION の水準で決まる)'),
    dbEntries: z.number().optional().describe('DB（永続）キャッシュの行数 (DB が読めないときは出ない)'),
    dbBytes: z.number().optional().describe('DB（永続）キャッシュの容量 (JSON の UTF-8 のバイト数の合計。DB が読めないときは出ない)'),
    hits: z.number().describe('キャッシュヒット累計回数'),
    misses: z.number().describe('キャッシュミス累計回数'),
    hitRatio: z.number().describe('キャッシュヒット率 (0.0〜1.0)'),
  }).describe('メモリキャッシュ統計'),
  botDetection: z.object({
    upgradeCount: z.number().describe('Bot遮断/SPA検知によりブラウザへ自動昇格した回数'),
    retryCount: z.number().describe('ブラウザ描画後の再試行回数'),
  }).describe('Bot検知・ブラウザ昇格統計'),
  activeSessions: z.number().describe('アクティブな対話型ブラウザセッション数'),
  counters: z.record(z.string(), z.number()).describe('セキュリティ・取得系のカウンタ (名前 → 累計)'),
  isolation: IsolationStatusSchema.optional().describe('隔離の状態 (SORA_ISOLATION=strict のみ。管理者の鍵が要る)'),
  chromium: z.object({
    available: z.boolean().describe('Chromium 実行ファイルの有無'),
    sharedConnected: z.boolean().describe('常駐共有ブラウザインスタンスの接続状態'),
  }).describe('Chromium 状態'),
  memory: z.object({
    rssMb: z.number().describe('常駐セットサイズ (MB)'),
    heapUsedMb: z.number().describe('使用中ヒープメモリ (MB)'),
    heapTotalMb: z.number().describe('確保済みヒープメモリ (MB)'),
  }).describe('メモリ使用量'),
  timestamp: z.string().describe('メトリクス取得日時 (ISO 8601)'),
});

export const CacheClearResponseSchema = z.object({
  status: z.string().describe('ステータス ("ok")'),
  scope: z.enum(['all', 'tenant']).describe('消した範囲。all: 全員分（共有のキャッシュも。管理者だけ）、tenant: 呼んだ利用者の分だけ'),
  cleared: z.number().describe('削除されたキャッシュエントリ総数'),
});

// --- 2. スクレイピング & クロール系 レスポンススキーマ ---
export const ScrapeResponseSchema = z.object({
  url: z.string().describe('取得した完全な URL'),
  title: z.string().describe('Web ページのタイトル'),
  content: z.string().optional().describe('抽出・整形された本文 (Markdown またはプレーンテキスト)。formats に markdown を含めなければ省く'),
  contentStatus: ScrapeContentStatusSchema.optional().describe('取得状態: body=DOM本文、structured_data=構造化イベント情報、metadata_only=メタデータのみ、unavailable=本文取得不可'),
  isTruncated: z.boolean().optional().describe('文字数上限による切り詰め。通常応答は true の場合だけ返す'),
  contentType: z.string().optional().describe('verbose 時の MIME タイプ (例: "text/html", "application/pdf")'),
  source: z.literal('web').optional().describe('verbose 時の取得ソース種別'),
  renderedWithBrowser: z.boolean().optional().describe('Stealth Chromium ブラウザで JS 描画されたか'),
  ogImage: z.string().optional().describe('OGP アイキャッチ画像 URL'),
  description: z.string().optional().describe('メタディスクリプション'),
  publishedTime: z.string().optional().describe('記事公開日時 (ISO 8601)'),
  author: z.string().optional().describe('著者・発信者名'),
  siteName: z.string().optional().describe('Web サイト名'),
  twitterHandle: z.string().optional().describe('メタタグ (twitter:site / twitter:creator) で宣言された X アカウント (@handle)。本文中のリンクは socialLinks'),
  socialLinks: z.record(z.string(), z.string()).optional().describe('ページ内公式SNSリンク連想配列'),
  highlights: z.array(z.string()).optional().describe('キーワードに関連する重要文（ハイライト）一覧'),
  highlightItems: z.array(HighlightItemSchema).optional().describe('出所情報・スコア付きハイライト詳細配列'),
  temporalAnchors: z.array(TemporalAnchorSchema).optional().describe('相対日付表現の絶対日時解決結果一覧（verbose: true のときだけ。crawl では返らない）'),
  highlightDiagnostics: EvidenceDiagnosticsSchema.optional().describe('ハイライト選択の診断情報（verbose 時のみ）'),
  textFragmentUrl: z.string().optional().describe('ハイライト該当箇所へジャンプする Chrome URL'),
  characterCount: z.number().optional().describe('本文の総文字数（verbose: true のときだけ）'),
  wordCount: z.number().optional().describe('単語数（verbose: true のときだけ）'),
  readingTimeMin: z.number().optional().describe('想定読了時間 (分)（verbose: true のときだけ）'),
  media: MediaInfoSchema.optional().describe('YouTube・動画・音声等のリッチメディア情報'),
  links: z.array(z.string()).optional().describe('ページ内抽出リンク URL 一覧'),
  images: z.array(ImageItemSchema).optional().describe('抽出された重要画像一覧'),
  jsonLd: z.array(z.record(z.string(), z.any())).optional().describe('構造化データ (Schema.org JSON-LD)'),
  availability: z.string().optional().describe('EC 在庫状況 (InStock, OutOfStock 等)'),
  price: z.string().optional().describe('商品価格文字列'),
  priceCurrency: z.string().optional().describe('価格通貨単位 (例: JPY)'),
  brand: z.string().optional().describe('ブランド・メーカー名'),
  sku: z.string().optional().describe('商品 SKU コード'),
  tables: z.array(TableDataSchema).optional().describe('ページ内構造化テーブル配列'),
  events: z.array(EventItemSchema).optional().describe('イベント・チケット情報'),
  breadcrumb: z.array(z.string()).optional().describe('パンくずリスト階層'),
  extracted: z.record(z.string(), z.union([z.string(), z.null()])).optional().describe('CSS セレクタ指定抽出結果'),
  metadata: z.record(z.string(), z.any()).optional().describe('メタタグ生データ連想配列（verbose: true のときだけ）'),
  estimatedTokens: z.number().optional().describe('推定トークン消費量（verbose: true のときだけ）'),
  html: z.string().optional().describe('クリーン整形済み HTML 本文'),
  rawHtml: z.string().optional().describe('取得時の完全な生 HTML'),
  screenshot: z.string().optional().describe('スクリーンショット画像 (Base64 PNG)'),
  warnings: z.array(z.string()).optional().describe('いつもの結果にできなかった旨 (本文の抽出を別の方式にした場合など。例: formats に screenshot があるのに、mode "fast" のため画像を取れなかった)'),
  quality: z.number().optional().describe('ページ品質スコア (0〜100)'),
  completeness: z.number().optional().describe('必須フィールド充足度 (0〜100)'),
  pageType: z.enum(['article', 'product', 'qa', 'generic']).optional().describe('自動判定されたページ種別'),
  qualityReasons: z.array(z.string()).optional().describe('品質評価理由リスト'),
  missingFields: z.array(z.string()).optional().describe('未検出のメタデータ項目'),
  evidence: z.record(z.string(), FieldEvidenceSchema).optional().describe('各フィールドの抽出出所情報'),
  ...CACHE_META_SHAPE,
});

/** 一括・crawl の、取得できなかった URL */
const FailedUrlSchema = z.object({
  url: z.string().describe('失敗した URL'),
  error: z.string().describe('エラー原因説明'),
  errorCode: z.string().optional().describe('Sora の側の混み合いで断られたときだけ (RESOURCE_BUSY・BROWSER_BUSY)。retryAfterSec 秒あとに、もう一度試せる'),
  retryAfterSec: z.number().optional().describe('混み合いで断られたとき、もう一度試せるまでの秒'),
});

export const BatchScrapeResponseSchema = z.object({
  total: z.number().describe('一括リクエスト URL 総数'),
  successful: z.number().describe('スクレイピング成功件数'),
  failed: z.number().describe('失敗件数'),
  results: z.array(ScrapeResponseSchema).describe('成功したページのスクレイピング結果一覧。入力の順ではなく、取得が終わった順'),
  errors: z.array(FailedUrlSchema).describe('失敗した URL とエラー内容一覧'),
});

export const MapResponseSchema = z.object({
  url: z.string().describe('対象サイトのベース URL'),
  links: z.array(z.string()).describe('発見されたサイトマップまたは巡回 URL リスト'),
  count: z.number().describe('取得 URL 総件数'),
  source: z.enum(['sitemap', 'links']).describe('検出ソース (sitemap.xml または HTML リンク解析)'),
  warnings: z.array(z.string()).optional().describe('上限で打ち切って、一覧に含まれていない URL がありうる知らせ'),
  ...CACHE_META_SHAPE,
});

export const CrawlResponseSchema = z.object({
  url: z.string().describe('クロール開始 URL'),
  baseUrl: z.string().describe('基準ドメイン URL'),
  count: z.number().describe('クロール成功ページ数'),
  totalPages: z.number().describe('探索対象総ページ数'),
  pages: z.array(ScrapeResponseSchema).describe('クロールされた各ページのスクレイプ結果配列'),
  warnings: z.array(z.string()).optional().describe('取得できなかったページ (件数と理由) と、上限で打ち切って、取得できていないページがありうる知らせ'),
  errors: z.array(FailedUrlSchema).optional().describe('起点のほかの、取得できなかったページの一覧'),
});

// --- 3. ブラウザ自動操作 レスポンススキーマ ---
export const BrowserActionResponseSchema = z.object({
  success: z.boolean().describe('アクション実行が正常完了したか'),
  url: z.string().describe('操作完了後の最終到達 URL'),
  sessionId: z.string().optional().describe('対話セッション ID (セッション継続時)'),
  sessionClosed: z.boolean().optional().describe('セッションが終了・破棄されたか'),
  warnings: z.array(z.string()).optional().describe('思っていたセッションと違うものになった・画像を取れなかった知らせ (指定した sessionId のセッションが無くて新しく作った・数の上限で別のセッションを閉じた・screenshot・clipSelector で撮れなかった)'),
  markdown: z.string().optional().describe('操作後のページ本文 Markdown'),
  screenshot: z.string().optional().describe('操作後の画面スクリーンショット (Base64 PNG)'),
  html: z.string().optional().describe('操作後の HTML 本文'),
  actionOutputs: z.array(z.object({
    step: z.number().describe('アクション実行ステップ番号 (1から)'),
    type: z.string().describe('実行されたアクション種別'),
    result: z.any().optional().describe('評価結果・抽出値 (evaluate 等)'),
    error: z.string().optional().describe('ステップ実行時エラー (発生時)'),
  })).optional().describe('各ステップの実行結果トレース'),
  error: z.string().optional().describe('全体の失敗エラーメッセージ'),
  renderedWithBrowser: z.boolean().optional().describe('ブラウザ描画フラグ'),
  source: z.literal('browser').describe('実行ソース ("browser")'),
});

// --- 4. 検索系 レスポンススキーマ ---
export const SearchWebItemSchema = z.object({
  title: z.string().describe('検索結果タイトル'),
  url: z.string().describe('リンク先 URL'),
  snippet: z.string().optional().describe('スニペット・要約文'),
  description: z.string().optional().describe('スニペット (snippet と同じ文)'),
  domain: z.string().optional().describe('結果のページのドメイン'),
  directFetch: z.boolean().optional().describe('Yahoo の検索結果のページを直接読んだ結果なら true'),
  siteName: z.string().optional().describe('サイト名・メディア名'),
  publishedTime: z.string().optional().describe('公開日時'),
  author: z.string().optional().describe('著者名'),
  source: z.string().optional().describe('ソース識別子'),
  // formats を指定したときに、結果のページから足す欄（scrape と同じ）
  contentStatus: ScrapeResponseSchema.shape.contentStatus,
  markdown: z.string().optional().describe('formats に markdown を含めたとき: 結果のページの本文 (Markdown)'),
  isSnippetFallback: z.boolean().optional().describe('本文が短すぎて、スニペットから作った Markdown を返したとき true'),
  html: ScrapeResponseSchema.shape.html,
  rawHtml: ScrapeResponseSchema.shape.rawHtml,
  links: ScrapeResponseSchema.shape.links,
  screenshot: ScrapeResponseSchema.shape.screenshot,
  jsonLd: ScrapeResponseSchema.shape.jsonLd,
  images: ScrapeResponseSchema.shape.images,
  tables: ScrapeResponseSchema.shape.tables,
  events: ScrapeResponseSchema.shape.events,
  warnings: ScrapeResponseSchema.shape.warnings,
  scrapeError: z.string().optional().describe('formats を指定したとき、結果のページを読めなかった理由'),
});

export const SearchWebResponseSchema = z.object({
  query: z.string().describe('実行された検索キーワード'),
  source: z.string().describe('検索ソース ("web")'),
  type: z.string().describe('検索タイプ ("web")'),
  data: z.object({
    count: z.number().optional().describe('検索結果総数'),
    items: z.array(SearchWebItemSchema).describe('検索ヒット一覧'),
    source: z.literal('web').optional().describe('ソース ("web")'),
    originalQuery: z.string().optional().describe('指定された検索キーワード (検索語を足した答え・制限で止めた答えのとき)'),
    effectiveQuery: z.string().optional().describe('結果を得た検索語 (緩めた検索語のこともある)'),
    isFallback: z.boolean().optional().describe('元の検索語を緩めた検索語が結果に寄与したか'),
    adaptiveUnion: z.boolean().optional().describe('初回の結果が弱く、追加の検索語の結果とまとめたとき true'),
    confidenceReasons: z.array(z.string()).optional().describe('追加の検索をした理由 (adaptiveUnion のとき)'),
    partial: z.boolean().optional().describe('検索語の取得が失敗したあとに得た、欠けうる結果のとき true (providerErrors を伴う)。この応答は 1 分だけキャッシュする'),
    stopReason: z.string().optional().describe('検索を途中でやめた理由 (throttled のとき "provider_rate_limited")'),
    throttled: z.boolean().optional().describe('Yahoo に制限され (HTTP 429)、検索を途中でやめたとき true (stopReason は provider_rate_limited)。この応答はキャッシュしない'),
    stale: z.boolean().optional().describe('失敗・制限のあいだ、前に取った古い結果を返したとき true。この応答はキャッシュしない'),
    failed: z.boolean().optional().describe('どの経路も答えず、items が空のとき true (本当の 0 件と見分ける)'),
    providerErrors: z.array(z.object({ query: z.string(), message: z.string() })).optional().describe('失敗した取得の検索語と理由の一覧'),
  }).describe('Web 検索結果データ'),
  cached: z.boolean().describe('キャッシュから返却されたか'),
  cachedAt: CACHE_META_SHAPE.cachedAt,
  ageSeconds: CACHE_META_SHAPE.ageSeconds,
});

export const RealtimeItemSchema = z.object({
  id: z.string().optional().describe('X投稿ID'),
  text: z.string().describe('ツイート・投稿本文'),
  url: z.string().describe('ポスト URL'),
  created_at: z.union([z.number(), z.string()]).optional().describe('投稿タイムスタンプ (Unix秒または文字列)'),
  publishedTime: z.string().optional().describe('正規化された投稿日時 (ISO 8601)'),
  author_name: z.string().optional().describe('投稿者名'),
  author_handle: z.string().optional().describe('アカウント名 (@handle)'),
  author: z.string().optional().describe('正規化された著者表示名'),
  siteName: z.string().optional().describe('プラットフォーム名 ("X (Twitter)")'),
  source: z.literal('x').optional().describe('ソース ("x")'),
  isOfficial: z.boolean().optional().describe('公式アカウントの発言・一次告知なら true。それ以外は省略（verbose では false も返す）'),
  images: z.array(z.string()).optional().describe('投稿に添付された画像 URL 配列'),
  media: z.array(z.string()).optional().describe('投稿に添付されたメディア URL 配列'),
  like_count: z.number().optional().describe('いいね数（0 のときは省略。verbose では 0 も返す）'),
  reply_count: z.number().optional().describe('返信数（0 のときは省略）'),
  repost_count: z.number().optional().describe('リポスト数（0 のときは省略）'),
  retrievalSources: z.array(z.enum(['web', 'realtime'])).optional().describe('同一投稿を取得した経路。同一投稿IDはモードに関係なく統合する'),
});

const REALTIME_MISSING_TERMS_DESCRIPTION = 'クエリ語のうち、1件の投稿に揃って現れなかった語（別名で見つかった語と、第三者優先での評判・感想などの目印の語は含めない）。空なら省略';
const REALTIME_ALIAS_TERMS_DESCRIPTION = '固有名詞の代わりに検索した別名（公式アカウントのハッシュタグから検出。例: =LOVE → イコラブ）。使った時のみ';
const REALTIME_FOCUS_DESCRIPTION = '適用した優先する発信者。official: 本人・公式を先に、public: 本人以外を先に並べる（評判・炎上などの調査）';
const REALTIME_OMITTED_DESCRIPTION = '上限で省いた投稿の数（省いた時のみ）。上限を上げるか page で追加取得できる';

export const RealtimeSearchResponseSchema = z.object({
  query: z.string().describe('指定された検索キーワード'),
  effectiveQuery: z.string().describe('実際に使用された有効クエリ (フォールバック適用後)'),
  isFallback: z.boolean().describe('元の検索意図を緩めたクエリが結果に寄与したか'),
  partial: z.boolean().optional().describe('一部の取得が失敗し成功分のみを返す場合に true。providerErrors を伴う'),
  providerErrors: z.array(z.object({ query: z.string(), message: z.string() })).optional().describe('失敗した取得クエリと理由の一覧'),
  sort: z.enum(['recent', 'popular']).describe('ソート順 ("recent" または "popular")'),
  source: z.literal('x').describe('ソース ("x")'),
  type: z.literal('realtime').describe('タイプ ("realtime")'),
  focus: z.enum(['official', 'public']).optional().describe(REALTIME_FOCUS_DESCRIPTION),
  missingTerms: z.array(z.string()).optional().describe(REALTIME_MISSING_TERMS_DESCRIPTION),
  aliasTerms: z.array(z.string()).optional().describe(REALTIME_ALIAS_TERMS_DESCRIPTION),
  omittedCount: z.number().int().optional().describe(REALTIME_OMITTED_DESCRIPTION),
  data: z.object({
    count: z.number().describe('取得件数'),
    // REST の項目は、取得の順位の欄も付けて返す（MCP は省く）
    items: z.array(RealtimeItemSchema.extend({
      providerRank: z.number().optional().describe('Yahoo の結果の中の順位 (0 から)'),
      providerSort: z.string().optional().describe('その順位の並べ方 (recent・popular)'),
      retrievalQuery: z.string().optional().describe('その投稿を得た検索語'),
      retrievalQueryIndex: z.number().optional().describe('その検索語の番号 (0 から)'),
      retrievalWave: z.number().optional().describe('その検索語を出した回 (0 から)'),
    })).describe('リアルタイムポスト一覧'),
  }).describe('ポストデータ'),
  cached: z.boolean().describe('キャッシュから返却されたか'),
  cachedAt: CACHE_META_SHAPE.cachedAt,
  ageSeconds: CACHE_META_SHAPE.ageSeconds,
});

export const TrendItemSchema = z.object({
  rank: z.number().describe('トレンドランキング順位 (1-based)'),
  keyword: z.string().describe('急上昇キーワード・ハッシュタグ'),
  url: z.string().describe('Yahoo リアルタイム検索 URL'),
});

export const TrendSearchResponseSchema = z.object({
  source: z.literal('x').describe('ソース ("x")'),
  type: z.literal('trend').describe('タイプ ("trend")'),
  count: z.number().describe('トレンド件数'),
  items: z.array(TrendItemSchema).describe('急上昇トレンド一覧'),
  timestamp: z.string().describe('取得日時 (ISO 8601)'),
  ...CACHE_META_SHAPE,
});

export const IntegratedSearchItemSchema = ScrapeResponseSchema.omit({ content: true }).extend({
  source: z.enum(['web', 'x', 'youtube']).optional().describe('本文の取得元 ("youtube" は videos で足した動画。本文は字幕)'),
  markdown: z.string().optional().describe('取得本文。evidence モードで省略する場合がある'),
  snippet: z.string().optional().describe('検索エンジン由来の抜粋'),
  domain: z.string().optional().describe('検索先ドメイン'),
  directFetch: z.boolean().optional().describe('Yahoo検索を直接HTTP取得したか。対象ページの本文取得成功は示さない'),
  scrapeError: z.string().optional().describe('本文取得エラー'),
  isSnippetFallback: z.boolean().optional().describe('本文の代わりに検索抜粋を返したか'),
  isOfficial: z.boolean().optional().describe('公式アカウントの投稿であるか'),
  retrievalSources: z.array(z.enum(['web', 'realtime'])).optional().describe('同一の取得物を取得した経路'),
  scrapeAttemptIndex: z.number().int().optional().describe('本文取得を試行した順序 (0-based)'),
  markdownTruncated: z.object({
    totalChars: z.number().int().describe('切り詰め前の本文文字数'),
    keptChars: z.number().int().describe('返却した本文文字数'),
  }).optional().describe('maxTotalChars により本文を段落境界で切り詰めた場合に付与。highlights は削らない'),
  deadlineExceeded: z.boolean().optional().describe('scrapeDeadlineMs の締切までに本文取得が終わらず、スニペット代替で返した場合に true'),
  highlightsSameAs: z.string().optional().describe('同じハイライトが先の結果（この URL）にあるため省いた場合に付与（PC版とスマホ版など）'),
});

export const IntegratedRealtimeItemSchema = IntegratedSearchItemSchema.partial().extend(RealtimeItemSchema.shape);

export const IntegratedSearchResponseSchema = z.object({
  query: z.string().describe('検索キーワード'),
  source: z.literal('integrated').describe('ソース ("integrated")'),
  count: z.number().describe('重複統合後の results 件数。同一X投稿は realtime.items 側に集約する'),
  schedule: z.array(ScheduleItemSchema).optional().describe('上位ページの構造化データ（Event）の予定を、日付と名称が同じものにまとめた一覧。開催中・今後は近い順、過去はその後ろ。通常応答では results[].events の代わりにここに入る（verbose では results[].events のまま）。maxTotalChars の対象外'),
  results: z.array(IntegratedSearchItemSchema).describe('本文取得・整形済みの深層検索結果'),
  degraded: z.array(z.enum(['web', 'realtime', 'videos'])).optional().describe('欠けた部分（web: Web 検索が制限中か失敗で、古い結果か空。検索語の失敗のあとの答え（緩めた検索語の答えと、主の検索語の答えが弱いときの追加の検索だけが失敗した答え）も。結果のページの補い（予備の候補・追加取得）が混み合いで断られたときも。realtime: X の検索の失敗・一部の失敗。videos: 動画の検索か読み取りの失敗。Sora の順番・予算で断られたときも）。この応答は 1 分だけキャッシュする（断られたときは、キャッシュしない）'),
  realtime: z.object({
    source: z.literal('x'),
    sort: z.enum(['recent', 'popular']),
    count: z.number(),
    effectiveQuery: z.string(),
    isFallback: z.boolean(),
    officialAccountId: z.string().optional(),
    focus: z.enum(['official', 'public']).optional().describe(REALTIME_FOCUS_DESCRIPTION),
    missingTerms: z.array(z.string()).optional().describe(REALTIME_MISSING_TERMS_DESCRIPTION),
    aliasTerms: z.array(z.string()).optional().describe(REALTIME_ALIAS_TERMS_DESCRIPTION),
    omittedCount: z.number().int().optional().describe(REALTIME_OMITTED_DESCRIPTION),
    items: z.array(IntegratedRealtimeItemSchema),
  }).optional().describe('Xリアルタイム検索のメタデータと投稿一覧'),
  responseMode: z.literal('evidence').optional().describe('evidence（既定）のとき返す。full および verbose 時は省略'),
  contextSufficiency: z.object({
    level: z.enum(['no_gap_detected', 'partial', 'insufficient']).describe('no_gap_detected: 欠落を検出しなかった（十分の保証ではない） / partial: 不足の根拠あり / insufficient: 本文を取得できたページも投稿も無い'),
    reasons: z.array(z.string()).describe('few-success（取得成功が3件未満） / unmentioned:語（クエリ語がどの証拠にも無い） / unanswered:語（時刻・金額・日付などの回答値が見つからない） / no-usable-content'),
  }).optional().describe('根拠が足りているかの語彙ベースの信号。応答内容は変えない。scrapeContent:true で、本文（formats に markdown）かハイライトを取得したとき付与'),
  ...CACHE_META_SHAPE,
});

const YahooEnvelopeShape = {
  ok: z.boolean().optional().describe('上流の成功フラグ'),
  provider: z.string().optional().describe('上流プロバイダ名'),
  vertical: z.string().optional().describe('検索種別'),
  query: z.string().optional().describe('検索クエリ'),
  page: z.number().optional().describe('ページ番号'),
  count: z.number().optional().describe('取得件数'),
};
// related_queries の要素型と next_page の型は 2026-10-03 の実測では確定できなかったため緩く定義する。
// 実応答で型が分かったら狭めてよい。
const YahooImageRefSchema = z.object({ url: z.string(), width: z.number().optional(), height: z.number().optional() });

export const ImageSearchItemSchema = z.object({
  id: z.string().optional().describe('画像ID'),
  title: z.string().describe('画像タイトル・周辺テキスト'),
  source_url: z.string().optional().describe('画像掲載元ページのURL'),
  source_site: z.string().optional().describe('掲載元ドメイン'),
  file_format: z.string().optional().describe('画像形式 (例: "jpeg")'),
  original: YahooImageRefSchema.optional().describe('元画像'),
  thumbnail: YahooImageRefSchema.optional().describe('サムネイル'),
  cached: YahooImageRefSchema.optional().describe('Yahoo キャッシュ画像'),
  platform: z.string().optional().describe('上流が返した配信元'),
  source: z.literal('image').describe('ソース ("image")'),
});
export const ImageSearchResponseSchema = z.object({
  ...YahooEnvelopeShape,
  next_page: z.number().nullable().optional().describe('次ページ番号'),
  related_queries: z.array(z.unknown()).optional().describe('関連検索語'),
  source: z.literal('image').describe('ソース ("image")'),
  items: z.array(ImageSearchItemSchema).describe('画像検索結果一覧'),
});

/** 検索結果に付ける、YouTube の字幕のうち検索語に関係する部分（search_media の type: video の transcripts、search_deep の videos）。 */
export const YoutubeExcerptSchema = z.object({
  status: z.enum(['ok', 'none', 'unavailable']).describe('"ok"(本文あり), "none"(字幕が無い・返さない), "unavailable"(取得できなかった。時間をおいて再試行)'),
  reason: z.enum(['no-captions', 'live-now', 'language-mismatch', 'blocked', 'request-failed', 'video-unavailable']).optional().describe('status が ok 以外の理由 (get_youtube の動画と同じ。"video-unavailable" は再生できない動画)'),
  message: z.string().optional().describe('status が ok 以外のときの説明 (話の中身を推測で補わないよう求める)'),
  source: z.enum(['manual', 'auto']).optional().describe('字幕の種類: "manual"(手動の字幕), "auto"(YouTube の自動字幕)'),
  language: z.string().optional().describe('字幕の言語コード'),
  note: z.string().optional().describe('自動字幕の注意 (音声認識なので聞き間違いを含み、固有名詞や句読点が正しくないことがある)'),
  excerpt: z.enum(['relevant', 'head']).optional().describe('"relevant"(検索語を含む段落), "head"(検索語を含む段落が無いので先頭から)'),
  text: z.string().optional().describe('選んだ段落を時刻順に並べた本文。各行の先頭に [m:ss]。全文は get_youtube で読む'),
  chars: z.number().optional().describe('text の文字数'),
  totalChars: z.number().optional().describe('動画全体の字幕の文字数'),
});

export const VideoSearchItemSchema = z.object({
  id: z.string().optional().describe('動画ID'),
  title: z.string().describe('動画タイトル'),
  url: z.string().describe('動画ページ URL'),
  duration: z.string().optional().describe('動画の長さ (例: "10:30")'),
  summary: z.string().optional().describe('概要'),
  thumbnail: z.string().optional().describe('サムネイル画像 URL'),
  upload_date: z.string().optional().describe('投稿日 (上流表記。例: "6日前")'),
  uploader: z.string().optional().describe('投稿者'),
  platform: z.string().optional().describe('配信プラットフォーム (例: "YouTube")'),
  source: z.literal('video').describe('ソース ("video")'),
  transcript: YoutubeExcerptSchema.optional().describe('YouTube の字幕のうち検索語に関係する部分 (transcripts を指定したときの上位の YouTube 動画だけ)'),
});
export const VideoSearchResponseSchema = z.object({
  ...YahooEnvelopeShape,
  source: z.literal('video').describe('ソース ("video")'),
  items: z.array(VideoSearchItemSchema).describe('動画検索結果一覧'),
  message: z.string().optional().describe('検索しなかった理由と代わりの読み方 (検索語が URL のとき)'),
});

export const NewsSearchItemSchema = z.object({
  title: z.string().describe('ニュース見出し・記事タイトル'),
  url: z.string().describe('ニュース記事 URL'),
  publisher: z.string().optional().describe('配信元メディア名 (例: "朝日新聞デジタル")'),
  author: z.string().optional().describe('著者・配信元'),
  publishedTime: z.string().optional().describe('記事配信日時'),
  published_at: z.string().optional().describe('記事配信日時 (上流の欄。publishedTime と同じ)'),
  snippet: z.string().optional().describe('記事リード文・スニペット'),
  siteName: z.string().optional().describe('掲載サイト名 ("Yahoo!ニュース")'),
  source: z.literal('news').optional().describe('ソース ("news")'),
});

export const NewsSearchResponseSchema = z.object({
  source: z.literal('news').describe('ソース ("news")'),
  query: z.string().optional().describe('検索クエリ'),
  count: z.number().optional().describe('取得件数'),
  items: z.array(NewsSearchItemSchema).describe('ニュース記事一覧'),
});

export const ChiebukuroSearchItemSchema = z.object({
  title: z.string().describe('質問タイトル'),
  url: z.string().describe('知恵袋質問ページ URL'),
  postedAt: z.string().optional().describe('投稿日時'),
  updatedAt: z.string().optional().describe('更新日時'),
  publishedTime: z.string().optional().describe('投稿日時 (無ければ更新日時)'),
  posted_at: z.string().optional().describe('投稿日時 (上流の欄。postedAt と同じ)'),
  updated_at: z.string().optional().describe('更新日時 (上流の欄。updatedAt と同じ)'),
  status: z.string().optional().describe('解決ステータス (解決済み、投票受付中など)'),
  answer_count: z.number().optional().describe('回答数'),
  snippet: z.string().optional().describe('回答または質問のスニペット要約'),
  siteName: z.string().optional().describe('サイト名 ("Yahoo!知恵袋")'),
  source: z.literal('chiebukuro').optional().describe('ソース ("chiebukuro")'),
});

export const ChiebukuroSearchResponseSchema = z.object({
  source: z.literal('chiebukuro').describe('ソース ("chiebukuro")'),
  query: z.string().optional().describe('検索クエリ'),
  count: z.number().optional().describe('ヒット件数'),
  items: z.array(ChiebukuroSearchItemSchema).describe('Q&A 検索結果一覧'),
});

export const SuggestResponseSchema = z.object({
  ...YahooEnvelopeShape,
  source: z.literal('suggest').describe('ソース ("suggest")'),
  suggestions: z.array(z.object({
    keyword: z.string().describe('候補キーワード'),
    search_url: z.string().optional().describe('Yahoo検索URL'),
  })).describe('キーワード補完候補'),
});

// --- 5. 交通・気象・防災系 レスポンススキーマ ---
export const TransitSectionSchema = z.object({
  line: z.string().optional().describe('利用路線・列車名 (例: "ＪＲ山手線外回り")'),
  from: z.string().optional().describe('乗車駅名 (例: "新宿")'),
  to: z.string().optional().describe('降車駅名 (例: "品川")'),
  departureTime: z.string().optional().describe('発車時刻 (例: "14:35")'),
  arrivalTime: z.string().optional().describe('到着時刻 (例: "14:54")'),
});

export const TransitRouteDetailSchema = z.object({
  index: z.number().describe('ルート候補番号 (1-based)'),
  totalTime: z.string().optional().describe('所要時間 (例: "19分")'),
  transfers: z.string().optional().describe('乗換回数 (例: "乗換0回")'),
  fare: z.string().optional().describe('運賃 (例: "210円")'),
  sections: z.array(TransitSectionSchema).optional().describe('区間ごとの乗換詳細'),
  summary: z.string().optional().describe('フォールバック時のルート要約'),
});

export const TransitRouteResponseSchema = z.object({
  source: z.literal('transit').describe('ソース ("transit")'),
  from: z.string().describe('出発駅・出発地'),
  to: z.string().describe('到着駅・目的地'),
  via: z.array(z.string()).max(3).optional().describe('経由駅リスト (最大3駅)'),
  routeCount: z.number().optional().describe('検索されたルート数'),
  routes: z.array(TransitRouteDetailSchema).describe('乗換案内ルート候補配列'),
  note: z.string().optional().describe('パース補足メモ'),
  rawText: z.string().optional().describe('フォールバック時の生テキスト'),
  ...CACHE_META_SHAPE,
});

export const WeatherDayForecastSchema = z.object({
  date: z.string().describe('予報対象日 (YYYY-MM-DD)'),
  dateLabel: z.string().describe('日付ラベル ("今日", "明日", "明後日" 等)'),
  telop: z.string().describe('天気テロップ (例: "晴れ", "曇時々雨")'),
  detail: z.object({
    weather: z.string().describe('天候詳細説明'),
    wind: z.string().nullable().optional().describe('風の状況 (例: "北の風 やや強く")'),
    wave: z.string().nullable().optional().describe('波の高さ (例: "1.5メートル")'),
  }).optional().describe('天候詳細情報（3日目以降の週間予報では省略）'),
  reliability: z.string().optional().describe('週間予報の信頼度 (A/B/C)'),
  temperature: z.object({
    min: z.string().nullable().describe('最低気温 (例: "18℃")'),
    max: z.string().nullable().describe('最高気温 (例: "28℃")'),
  }).describe('予想気温'),
  chanceOfRain: z.object({
    allDay: z.string().optional().describe('全日の降水確率 (週間予報)'),
    T00_06: z.string().describe('00-06時の降水確率 (例: "10%")'),
    T06_12: z.string().describe('06-12時の降水確率'),
    T12_18: z.string().describe('12-18時の降水確率'),
    T18_24: z.string().describe('18-24時の降水確率'),
  }).describe('時間帯別降水確率'),
  image: z.string().optional().describe('気象庁公式天気アイコン SVG URL（天気の符号が無い日は省く）'),
});

export const WeatherResponseSchema = z.object({
  source: z.literal('weather').describe('ソース ("weather")'),
  cityId: z.string().describe('気象庁 6桁地点ID (例: "130010")'),
  title: z.string().describe('予報対象地域タイトル (例: "東京 の天気")'),
  publishedTime: z.string().optional().describe('気象庁発表日時 (ISO 8601)'),
  publicTime: z.string().optional().describe('publishedTime と同じ（livedoor 天気互換）'),
  publishingOffice: z.string().optional().describe('発表した気象台 (例: "山形地方気象台")'),
  location: z.object({
    area: z.string().optional().describe('予報区名'),
    prefecture: z.string().optional().describe('予報区名（livedoor 天気互換。都道府県名とは限らない）'),
    city: z.string().optional().describe('指定した地名'),
  }).optional().describe('対象地域（livedoor 天気互換）'),
  temperatureArea: z.string().optional().describe('今日・明日・明後日の気温の地点名 (例: "八幡")'),
  overview: z.string().optional().describe('気象概況テキスト'),
  description: z.object({
    headline: z.string().optional().describe('概況の見出し'),
    body: z.string().optional().describe('概況の本文'),
    text: z.string().optional().describe('概況の本文（body と同じ）'),
    publicTime: z.string().optional().describe('概況の発表日時'),
  }).optional().describe('気象概況（livedoor 天気互換）'),
  forecasts: z.array(WeatherDayForecastSchema).describe('日別天気予報配列 (1〜8日分)'),
  link: z.string().optional().describe('気象庁の予報ページ URL'),
  warnings: z.array(z.string()).optional().describe('欠けた部分の知らせ (概況を取得できなかったなど)'),
  ...CACHE_META_SHAPE,
});

export const WarningItemSchema = z.object({
  code: z.string().describe('警報・注意報コード (例: "03")'),
  name: z.string().describe('警報・注意報名称 (例: "大雨危険警報", "雷注意報")'),
  level: z.enum(['special', 'warning', 'advisory']).describe('警報レベル: "special"(特別警報), "warning"(警報・危険警報), "advisory"(注意報)'),
  alertLevel: z.number().int().min(2).max(5).optional().describe('段階 (レベル2〜5: 注意報・警報・危険警報・特別警報)。大雨・土砂災害・高潮だけ'),
  status: z.string().optional().describe('発令ステータス (発表、継続等。解除は含まない)'),
});

export const AreaWarningsResponseSchema = z.object({
  areaCode: z.string().describe('解決した気象庁エリアコード (7桁は市町村、6桁は予報区または気象台)。区域に分かれた市 (横浜市など) は区域の番号をカンマでつなぐ (例: "1410011,1410012")'),
  areaName: z.string().describe('解決した市町村・予報区・気象台の地域の名前 (例: "新宿区", "東京地方")'),
  prefecture: z.string().describe('都道府県名'),
  reportTime: z.string().describe('使った報のうち最も新しい発表日時 (ISO 8601)'),
  specialWarnings: z.array(WarningItemSchema).describe('発表中の特別警報一覧'),
  warnings: z.array(WarningItemSchema).describe('発表中の警報・危険警報一覧'),
  advisories: z.array(WarningItemSchema).describe('発表中の注意報一覧'),
  hasActiveAlerts: z.boolean().describe('発表中の特別警報・警報・注意報が1つでもあるか'),
  ...CACHE_META_SHAPE,
});

export const EarthquakeHypocenterSchema = z.object({
  name: z.string().describe('震央地名 (例: "茨城県南部", "能登半島沖")'),
  magnitude: z.number().describe('マグニチュード (M)'),
  depthKm: z.number().optional().describe('震源の深さ (km)'),
  latitude: z.number().optional().describe('震源の緯度'),
  longitude: z.number().optional().describe('震源の経度'),
});

export const EarthquakeItemSchema = z.object({
  id: z.string().describe('地震情報 ID'),
  time: z.string().describe('発生日時 (例: "2026/09/10 12:00:00")'),
  hypocenter: EarthquakeHypocenterSchema.describe('震源情報'),
  maxScale: z.string().describe('最大震度表示名 (例: "震度3", "震度5弱")'),
  maxScaleRaw: z.number().describe('最大震度コード (10=震度1, 45=震度5弱, 70=震度7等)'),
  tsunami: z.string().describe('津波の有無・影響 (例: "この地震による津波の心配はありません。")'),
  source: z.enum(['p2pquake', 'jma']).describe('情報ソース'),
  points: z.array(z.object({
    pref: z.string().describe('都道府県'),
    addr: z.string().describe('観測地点名'),
    scale: z.string().describe('観測震度'),
  })).optional().describe('各地の観測震度一覧'),
});

export const EarthquakeSearchResultSchema = z.object({
  count: z.number().describe('取得件数'),
  earthquakes: z.array(EarthquakeItemSchema).describe('地震情報履歴配列 (新着順)'),
  ...CACHE_META_SHAPE,
});

export const TrafficItemSchema = z.object({
  roadName: z.string().describe('道路名 (例: "東名高速", "首都高C1")'),
  direction: z.string().describe('進行方向 (例: "上り", "下り", "内回り")'),
  status: z.string().describe('規制・混雑状況 (例: "順調", "渋滞 5km", "通行止")'),
  section: z.string().optional().describe('対象区間・IC間'),
  cause: z.string().optional().describe('原因 (事故、工事、故障車等)'),
  detail: z.string().optional().describe('詳細説明テキスト'),
});

export const RoadTrafficResponseSchema = z.object({
  pref: z.string().optional().describe('対象都道府県名'),
  prefCode: z.number().optional().describe('都道府県コード (1〜47)'),
  road: z.string().optional().describe('指定道路名'),
  updatedAt: z.string().describe('情報更新日時'),
  hasIssues: z.boolean().describe('事故・通行止等の規制情報が存在するか'),
  summary: z.string().describe('道路交通サマリーテキスト'),
  items: z.array(TrafficItemSchema).describe('路線別交通情報配列'),
  source: z.literal('yahoo-roadway').describe('情報提供元 ("yahoo-roadway"。Yahoo! 道路交通情報のページ)'),
  ...CACHE_META_SHAPE,
});

export const FlightItemSchema = z.object({
  scheduledTime: z.string().describe('定刻時刻 (例: "14:20")'),
  estimatedTime: z.string().optional().describe('変更後・見込み時刻 (例: "14:45")'),
  airline: z.string().describe('運航航空会社名 (例: "全日本空輸", "日本航空")'),
  flightNumber: z.string().describe('便名 (例: "ANA241", "JAL513")'),
  isCodeshare: z.boolean().optional().describe('共同運航便 (コードシェア) か'),
  destinationOrOrigin: z.string().describe('目的地 (出発時) または 出発地 (到着時)'),
  status: z.string().describe('運航ステータス (例: "定刻", "遅延", "欠航", "搭乗手続き中")'),
  detail: z.string().optional().describe('遅延理由・搭乗口・備考'),
});

export const FlightStatusResultSchema = z.object({
  airportName: z.string().describe('対象空港名 (例: "羽田空港", "成田国際空港")'),
  airportCode: z.string().describe('3レター空港コード (例: "HND", "NRT")'),
  type: z.enum(['departure', 'arrival']).describe('発着区分: "departure"(出発) または "arrival"(到着)'),
  category: z.enum(['domestic', 'international']).describe('路線区分: "domestic"(国内線) または "international"(国際線)'),
  updatedAt: z.string().describe('運航情報更新日時'),
  count: z.number().describe('運航便数'),
  hasDelaysOrCancellations: z.boolean().describe('遅延便または欠航便が存在するか'),
  summary: z.string().describe('運航状況の日本語要約サマリー'),
  flights: z.array(FlightItemSchema).describe('各フライトの運航明細配列'),
  source: z.literal('yahoo-transit').describe('情報提供元 ("yahoo-transit"。Yahoo! 路線情報の運航情報のページ)'),
  ...CACHE_META_SHAPE,
});

// --- 6. 公共データ・法令系 レスポンススキーマ ---
export const LawSearchResultItemSchema = z.object({
  id: z.string().describe('e-Gov 法令 ID (例: "129AC0000000089")'),
  title: z.string().describe('法令名 (例: "民法", "日本国憲法")'),
  lawNum: z.string().describe('法令番号 (例: "明治二十九年法律第八十九号")'),
  promulgationDate: z.string().optional().describe('公布年月日 (例: "明治29年4月27日")'),
  category: z.string().optional().describe('法令種別 (法律, 政令, 府省令等)'),
});

export const LawSearchResultSchema = z.object({
  count: z.number().describe('検索ヒット法令件数'),
  items: z.array(LawSearchResultItemSchema).describe('ヒットした法令一覧'),
  source: z.literal('e-gov').describe('ソース ("e-gov")'),
  warnings: z.array(z.string()).optional().describe('欠けの知らせ (法令名の検索に失敗し、法令名が一致する法令が一覧に無いことがある。1 分だけキャッシュ)'),
  ...CACHE_META_SHAPE,
});

export const LawDataResultSchema = z.object({
  id: z.string().describe('e-Gov 法令 ID'),
  title: z.string().describe('正式法令名称'),
  lawNum: z.string().describe('法令番号'),
  era: z.string().optional().describe('制定元号 (明治、大正、昭和、平成、令和)'),
  lawType: z.string().optional().describe('法令種別'),
  enforcementDate: z.string().optional().describe('返した本文の版の施行日（YYYY-MM-DD。e-Gov の revision_info.amendment_enforcement_date。無ければ省く）'),
  markdown: z.string().describe('法令条文全文 Markdown (章・条・項・号階層化)'),
  articleCount: z.number().optional().describe('収録条文数'),
  source: z.literal('e-gov').describe('ソース ("e-gov")'),
  ...CACHE_META_SHAPE,
});

export const DietSpeechRecordSchema = z.object({
  speechId: z.string().describe('発言 ID (NDL 会議録固有識別子)'),
  issueId: z.string().optional().describe('会議録号 ID'),
  session: z.number().optional().describe('国会回次 (例: 213)'),
  house: z.string().describe('院名 ("衆議院" または "参議院")'),
  meeting: z.string().describe('委員会・本会議名 (例: "予算委員会")'),
  issue: z.string().optional().describe('号数 (例: "第1号")'),
  date: z.string().describe('開会日付 (YYYY-MM-DD)'),
  speaker: z.string().describe('発言者氏名 (例: "岸田文雄", "河野太郎")'),
  speakerPosition: z.string().optional().describe('発言者の役職・肩書 (例: "内閣総理大臣")'),
  speakerGroup: z.string().optional().describe('所属会派・政党名'),
  speakerRole: z.string().optional().describe('発言時の役割 (委員長、政府参考人、証人等)'),
  speech: z.string().describe('発言録本文テキスト'),
  speechUrl: z.string().describe('国会会議録公式 Web ページ URL'),
  meetingUrl: z.string().optional().describe('該当会議全体の議事録 URL'),
  pdfUrl: z.string().optional().describe('会議録原本 PDF URL'),
});

export const DietMinutesSearchResultSchema = z.object({
  count: z.number().describe('今回返却された発言件数'),
  totalHits: z.number().describe('検索条件にマッチした全発言総件数'),
  items: z.array(DietSpeechRecordSchema).describe('国会議事録発言レコード配列'),
  source: z.literal('kokkai-ndl').describe('情報提供元 ("kokkai-ndl")'),
  ...CACHE_META_SHAPE,
});

export const ElevationResultSchema = z.object({
  query: z.string().optional().describe('指定された検索クエリ文字列'),
  address: z.string().optional().describe('住所文字列'),
  matchedTitle: z.string().optional().describe('座標解決サービスが返した地名ラベル'),
  geocodingSource: z.enum(['nominatim', 'gsi', 'abr']).optional().describe('住所・地名からの座標解決の取得元'),
  geocodingAttribution: z.string().optional().describe('座標解決の出典表示。結果を表示・公開する際に併記する'),
  needsVerification: z.boolean().optional().describe('座標解決の取得元の要確認フラグ'),
  lat: z.number().describe('緯度 (10進数)'),
  lon: z.number().describe('経度 (10進数)'),
  elevationMeters: z.number().describe('海抜標高 (メートル単位。海水面・データの外は 0。取得できないときはエラー)'),
  dataAccuracy: z.string().optional().describe('標高データの計測精度区分'),
  formatted: z.string().describe('読みやすい日本語フォーマット済み文字列 (例: "富士山頂 (緯度: 35.3606, 経度: 138.7274): 標高 3776m")'),
  source: z.literal('gsi').describe('データ提供元 ("gsi": 国土地理院)'),
  ...CACHE_META_SHAPE,
});

// --- 7. 音楽・メディア系 レスポンススキーマ ---
export const MusicItemSchema = z.object({
  id: z.string().describe('楽曲・アルバム・アーティストの固有 ID'),
  type: z.enum(['song', 'album', 'artist']).describe('種別: "song"(曲), "album"(アルバム), "artist"(アーティスト)'),
  title: z.string().describe('楽曲名またはアルバム名・アーティスト名'),
  artist: z.string().describe('アーティスト名'),
  artistId: z.number().optional().describe('iTunes のアーティスト ID'),
  album: z.string().optional().describe('収録アルバム名'),
  artwork: z.object({
    thumbnail: z.string().optional().describe('サムネイル画像 URL (100x100)'),
    highRes: z.string().optional().describe('高解像度ジャケット画像 URL (600x600)'),
  }).optional().describe('ジャケット・アートワーク画像'),
  previewUrl: z.string().optional().describe('30秒無料試聴音源 AAC オーディオ URL'),
  releaseDate: z.string().optional().describe('リリース日 (ISO 8601)'),
  genre: z.string().optional().describe('音楽ジャンル (例: "J-Pop", "Rock")'),
  trackNumber: z.number().optional().describe('アルバム内のトラック番号'),
  trackTimeMillis: z.number().optional().describe('楽曲再生時間 (ミリ秒)'),
  url: z.string().optional().describe('Apple Music / iTunes 公式リンク URL'),
});

export const MusicSearchResultSchema = z.object({
  query: z.string().describe('検索キーワード'),
  country: z.string().describe('検索対象ストア国コード (例: "jp")'),
  entity: z.string().describe('検索エンティティ種別'),
  attribute: z.string().optional().describe('絞り込み属性'),
  count: z.number().describe('ヒット件数'),
  items: z.array(MusicItemSchema).describe('音楽メタデータ配列'),
  source: z.literal('itunes').describe('データソース ("itunes")'),
  ...CACHE_META_SHAPE,
});

export const LyricsRequestSchema = z.object({
  title: z.string().trim().min(1, 'title は必須です').describe('曲名 (例: "夜に駆ける")'),
  artist: z.string().optional().describe('歌手・グループ名。省略できるが、LRCLIB に無い曲（ライブアイドル・インディーズ）を AWA や TuneCore で探すときは必須'),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

export const LyricsCandidateSchema = z.object({
  title: z.string().describe('曲名'),
  artist: z.string().describe('歌手・グループ名'),
  album: z.string().optional().describe('アルバム名'),
});

export const LyricsResultSchema = z.object({
  found: z.boolean().describe('歌詞を取得できたか'),
  track: LyricsCandidateSchema.optional().describe('特定した曲（歌詞が無い場合も、曲を特定できたときは入る）'),
  lyrics: z.string().optional().describe('歌詞全文（found が true のときのみ。改行区切り）'),
  source: z.enum(['lrclib', 'awa', 'tunecore']).optional().describe('取得元: "lrclib"(利用者投稿の歌詞データベース), "awa"(AWA の公開の曲ページ), "tunecore"(TuneCore Japan の LinkCore)'),
  sourceUrl: z.string().optional().describe('取得元の URL。AWA は曲ページ、TuneCore は LinkCore の歌詞ページ（どちらもブラウザで開ける）、LRCLIB は記録の API URL'),
  reason: z.enum(['no-match', 'no-lyrics-registered', 'search-unavailable']).optional().describe('found が false の理由: "no-match"(見つからない), "no-lyrics-registered"(曲は特定できたが AWA にも TuneCore にも歌詞が無い), "search-unavailable"(取得元が使えず判断できない)'),
  candidates: z.array(LyricsCandidateSchema).describe('別の候補（表記ゆれの手がかり。LRCLIB の別曲、AWA と TuneCore の同じ歌手の曲名）'),
  notice: z.string().describe('利用上の注意（著作物。個人利用の範囲で使い、再配布・公開しない）'),
  ...CACHE_META_SHAPE,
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

export const ShazamTrackSchema = z.object({
  key: z.string().describe('Shazam の曲の ID'),
  title: z.string().describe('曲名（Shazam の表記）'),
  artist: z.string().describe('アーティスト名（Shazam の表記）'),
  isrc: z.string().optional().describe('ISRC'),
  appleMusicId: z.string().optional().describe('Apple Music / iTunes の曲の ID'),
  album: z.string().optional().describe('アルバム名'),
  label: z.string().optional().describe('レーベル'),
  released: z.string().optional().describe('発売の年（Shazam の表記）'),
  genre: z.string().optional().describe('ジャンル'),
  url: z.string().optional().describe('Shazam の曲のページ'),
  artwork: z.string().optional().describe('ジャケット画像の URL'),
});

export const SongRecognitionResultSchema = z.object({
  found: z.boolean().describe('曲を特定できたか'),
  reason: z.enum(['no-match', 'not-audio', 'too-short', 'too-large', 'download-failed']).optional().describe('found が false の理由: "no-match"(Shazam が特定できない), "not-audio"(音声・動画として読めない。ページの URL など), "too-short"(3 秒未満・無音), "too-large"(URL のファイルが 20 MB 超、または音が長すぎる〔上限は SORA_ISOLATION の水準で決まる。strict 15 分・standard 1 時間〕、または長さを読めない 4 MB 超のファイル), "download-failed"(URL を読めない)'),
  message: z.string().optional().describe('found が false のとき、当たりが確かでない（match.uncertain）とき、iTunes の照会に失敗したとき（itunes: null）の説明と次の手'),
  itunes: MusicItemSchema.nullable().describe('iTunes の曲（search_music の items と同じ形。id は trackId）。iTunes で見つからなければ null'),
  itunesMatch: z.enum(['apple-id', 'title-artist']).nullable().describe('iTunes の曲の見つけ方: "apple-id"(Shazam の Apple の曲 ID), "title-artist"(曲名とアーティストの一致)。見つからなければ null'),
  shazam: ShazamTrackSchema.optional().describe('Shazam が特定した曲'),
  match: z.object({
    songOffsetSec: z.number().optional().describe('当たった音が、曲の何秒目か'),
    clipOffsetSec: z.number().describe('渡した音の何秒目から聞いた窓で当たったか'),
    timeSkew: z.number().optional().describe('Shazam が返した時間のずれ（元の音源との速さの違い）'),
    frequencySkew: z.number().optional().describe('Shazam が返した周波数のずれ（元の音源との音の高さの違い）'),
    uncertain: z.boolean().optional().describe('ずれが大きく、別の曲のことがある当たり（ほかの窓で確かな当たりが無かったときだけ返す）。true のときだけ入る'),
  }).optional().describe('当たった位置'),
  attempts: z.array(z.object({
    offsetSec: z.number().describe('窓の始まり（秒）'),
    durationSec: z.number().describe('送った長さ（秒）'),
    matched: z.boolean().describe('この窓で当たったか'),
    uncertain: z.boolean().optional().describe('この窓の当たりはずれが大きく、確かでなかったか。true のときだけ入る'),
  })).describe('Shazam に送った窓'),
  audio: z.object({
    bytes: z.number().describe('受け取った音の大きさ（バイト）'),
    durationSec: z.number().optional().describe('音の長さ（秒）'),
    contentType: z.string().describe('受け取った音の形式（Content-Type）'),
  }).optional().describe('受け取った音'),
  ...CACHE_META_SHAPE,
});

export const YoutubeTranscriptRequestSchema = z.object({
  url: z.string().min(1, 'url は必須です').describe('YouTube の動画 URL (watch・youtu.be・shorts・live・embed) か 11 文字の動画 ID。URL の t= は requestedStartSec として返す'),
  lang: z.string().optional().describe('字幕の言語 (デフォルト: "ja")。この言語の手動字幕、自動字幕の順に選び、無ければ他の言語').meta({ default: 'ja' }),
  fromSec: z.number().int().min(0).max(86_400).optional().describe('この秒から返す (デフォルト: 0。続きは nextFromSec を渡す)').meta({ default: 0 }),
  maxChars: z.number().int().min(1).max(50_000).optional().describe(`返す字幕の最大文字数 (デフォルト: ${DEFAULT_MAX_CHARS})`).meta({ default: DEFAULT_MAX_CHARS }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

const YoutubeTrackSchema = z.object({
  language: z.string().describe('言語コード (例: "ja")'),
  source: z.enum(['manual', 'auto']).describe('"manual"(手動の字幕), "auto"(YouTube の自動字幕)'),
  name: z.string().describe('YouTube 上の表示名 (例: "日本語 (自動生成)")'),
});

export const YoutubeTranscriptSchema = z.object({
  status: z.enum(['ok', 'none', 'unavailable']).describe('"ok"(本文あり), "none"(字幕が無い・返さない), "unavailable"(取得できなかった。時間をおいて再試行)'),
  reason: z.enum(['no-captions', 'live-now', 'language-mismatch', 'blocked', 'request-failed']).optional().describe('status が ok 以外の理由: "no-captions"(自動字幕を含め字幕が無い), "live-now"(配信中), "language-mismatch"(自動字幕が題名と別の言語しか無い), "blocked"(YouTube が拒否、または空の応答), "request-failed"(通信の失敗)'),
  message: z.string().optional().describe('status が ok 以外のとき、または fromSec より後に字幕が無いときの説明 (話の中身を推測で補わないよう求める)'),
  source: z.enum(['manual', 'auto']).optional().describe('字幕の種類: "manual"(手動の字幕), "auto"(YouTube の自動字幕)'),
  language: z.string().optional().describe('字幕の言語コード'),
  note: z.string().optional().describe('自動字幕の注意 (音声認識なので聞き間違いを含み、固有名詞や句読点が正しくないことがある)'),
  fromSec: z.number().optional().describe('返した本文の開始秒'),
  toSec: z.number().optional().describe('返した本文の終了秒'),
  text: z.string().optional().describe('字幕の本文。約 30 秒ごとの段落で、各行の先頭に [m:ss] (1 時間以上は [h:mm:ss])'),
  chars: z.number().optional().describe('text の文字数'),
  totalChars: z.number().optional().describe('動画全体の本文の文字数'),
  truncated: z.boolean().optional().describe('maxChars で切ったか (切ったときは nextFromSec から続きを読める。最初の段落は maxChars を超えても丸ごと返す)'),
  nextFromSec: z.number().optional().describe('続きの開始秒。fromSec に渡すと続きを返す'),
});

export const YoutubeTranscriptResultSchema = z.object({
  found: z.boolean().describe('動画を再生できる状態で見つけたか'),
  videoId: z.string().describe('動画 ID'),
  url: z.string().describe('動画の URL (https://www.youtube.com/watch?v=...)'),
  reason: z.enum(['video-unavailable']).optional().describe('found が false の理由: "video-unavailable"(非公開・削除・年齢制限など)'),
  message: z.string().optional().describe('found が false のときの YouTube の説明'),
  title: z.string().optional().describe('動画の題名'),
  channel: z.string().optional().describe('投稿したチャンネル名'),
  publishedAt: z.string().optional().describe('公開日時 (ISO 8601)'),
  durationSec: z.number().optional().describe('長さ (秒)'),
  isLiveNow: z.boolean().optional().describe('配信中か'),
  category: z.string().optional().describe('YouTube のカテゴリ (例: "Music")'),
  description: z.string().optional().describe('説明文'),
  chapters: z.array(z.object({
    title: z.string().describe('チャプター名'),
    time: z.string().describe('表示時間文字列 (例: 1:23)'),
    seconds: z.number().describe('開始秒'),
  })).optional().describe('説明文の時刻行から読んだチャプター'),
  requestedStartSec: z.number().optional().describe('URL の t= で指定された秒 (利用者が注目している位置)'),
  transcript: YoutubeTranscriptSchema.optional().describe('字幕 (found が true のときのみ)'),
  availableTracks: z.array(YoutubeTrackSchema).optional().describe('動画にある字幕の一覧。lang に言語コードを渡すと別の字幕を返す'),
  warnings: z.array(z.string()).optional().describe('欠けの知らせ（動画のページを読めず、公開日などが無い。1 分だけキャッシュ）'),
  ...CACHE_META_SHAPE,
});

export const YoutubeChannelRequestSchema = z.object({
  url: z.string().min(1, 'url は必須です').describe('YouTube のチャンネルの URL (/@ハンドル・/channel/UC…・/c/名前・/user/名前)、@ハンドル、UC で始まる 24 文字のチャンネル ID'),
  limit: z.number().int().min(1).max(15).optional().describe('返す動画の最大数 (デフォルト: 10, 最大: 15)').meta({ default: 10 }),
  noCache: z.boolean().optional().describe('キャッシュをバイパスするか').meta({ default: false }),
});

const YoutubeChannelVideoSchema = z.object({
  videoId: z.string().describe('動画 ID'),
  url: z.string().describe('動画の URL (https://www.youtube.com/watch?v=...)'),
  title: z.string().describe('動画の題名'),
  publishedAt: z.string().optional().describe('公開日時 (ISO 8601)'),
  updatedAt: z.string().optional().describe('更新日時 (ISO 8601。題名や説明文を直すと変わる)'),
  description: z.string().optional().describe('説明文の先頭 500 字'),
  views: z.number().optional().describe('視聴回数 (フィードに載っていたときのみ。少し古いことがある)'),
});

export const YoutubeChannelResultSchema = z.object({
  found: z.boolean().describe('チャンネルを見つけたか'),
  reason: z.enum(['channel-not-found']).optional().describe('found が false の理由: "channel-not-found"(チャンネルが無い・削除された)'),
  message: z.string().optional().describe('found が false のときの説明'),
  channelId: z.string().optional().describe('チャンネル ID (UC で始まる 24 文字)'),
  title: z.string().optional().describe('チャンネル名'),
  url: z.string().optional().describe('チャンネルの URL (https://www.youtube.com/channel/UC...)'),
  videos: z.array(YoutubeChannelVideoSchema).optional().describe('最新の動画。新しい順 (found が true のときのみ。動画が無いチャンネルは空)'),
  ...CACHE_META_SHAPE,
});

export const InspectImageResultSchema = z.object({
  success: z.boolean().describe('画像解析・Base64変換が成功したか'),
  url: z.string().describe('取得元画像 URL'),
  mimeType: z.string().describe('判定された画像 MIME タイプ (image/jpeg, image/png, image/webp 等)'),
  sizeBytes: z.number().describe('画像ファイルサイズ (バイト)'),
  base64: z.string().describe('Base64 エンコードされた画像生データ'),
  markdown: z.string().optional().describe('マルチモーダル LLM 用埋め込み Markdown タグ'),
  imageContent: z.object({
    type: z.literal('image').describe('コンテンツタイプ ("image")'),
    data: z.string().describe('Base64 データ文字列'),
    mimeType: z.string().describe('画像 MIME タイプ'),
  }).describe('Anthropic Claude / OpenAI 互換画像ペイロード'),
  cached: z.boolean().optional().describe('キャッシュから返却されたか'),
});

// --- 8. 差分監視系 レスポンススキーマ ---
export const WatchTargetRecordSchema = z.object({
  id: z.string().describe('監視ターゲット一意 ID (UUID)'),
  url: z.string().describe('監視対象 Web ページ URL'),
  title: z.string().nullable().optional().describe('ターゲット識別用タイトル'),
  selector: z.string().nullable().optional().describe('監視対象 CSS セレクタ'),
  last_hash: z.string().nullable().optional().describe('直前チェック時のコンテンツ SHA-256 ハッシュ'),
  last_content: z.string().nullable().optional().describe('直前チェック時の本文スニペット'),
  webhook_url: z.string().nullable().optional().describe('差分検知通知先 Webhook URL'),
  interval_seconds: z.number().describe('保存された値 (秒, 既定 3600)。自動の巡回には使われない。差分は watch の check（REST は POST /watch/check）を呼んだときに前回と比べる'),
  last_checked_at: z.number().nullable().optional().describe('最終チェック日時 (Unixミリ秒)'),
  created_at: z.number().describe('ターゲット登録日時 (Unixミリ秒)'),
});

export const WatchCheckResultSchema = z.object({
  targetId: z.string().describe('監視ターゲット ID'),
  url: z.string().describe('対象 URL'),
  changed: z.boolean().describe('前回チェック時からコンテンツに差分（変更）があったか'),
  previousHash: z.string().optional().describe('変更前の SHA-256 ハッシュ'),
  currentHash: z.string().describe('最新の SHA-256 ハッシュ'),
  diffSummary: z.string().optional().describe('差分検出内容のサマリー説明'),
  snapshotSnippet: z.string().optional().describe('最新コンテンツの冒頭スニペット'),
  checkedAt: z.string().describe('チェック実行日時 (ISO 8601)'),
  webhookSent: z.boolean().optional().describe('Webhook が 2xx で受け取られたら true、送れなかったら false。Webhook の無い監視・差分の無い確認・保存しなかった確認では省略'),
  errorCode: z.string().optional().describe('失敗コード (WATCH_SELECTOR_NOT_FOUND、混み合いの RESOURCE_BUSY 等)'),
  skipped: z.boolean().optional().describe('同じウォッチの確認の最小の間隔の中なので、取得せずに見送った（id を省いた一括の確認だけ）'),
  retryAfterSec: z.number().optional().describe('見送ったとき・混み合いで断られたとき、もう一度確認できるまでの秒'),
});

export const WatchCheckResponseSchema = z.object({
  result: WatchCheckResultSchema.optional().describe('id 指定時の単一の結果'),
  results: z.array(WatchCheckResultSchema).optional().describe('id 省略時の全ターゲットの結果配列'),
}).describe('id 指定時は result、省略時は results を返す');

export const WatchRegisterResponseSchema = z.object({
  target: WatchTargetRecordSchema.describe('登録・保存された監視ターゲットレコード'),
  initialResult: WatchCheckResultSchema.optional().describe('初回ベースライン作成スキャンの結果'),
  initialError: z.object({ code: z.string(), message: z.string() }).optional().describe('初回取得失敗時の機械可読エラー'),
});

export const WatchTargetListSchema = z.object({
  count: z.number().describe('登録済み監視ターゲット総件数'),
  targets: z.array(WatchTargetRecordSchema).describe('監視ターゲット一覧配列'),
});

export const WatchDeleteResponseSchema = z.object({
  success: z.boolean().describe('ターゲット削除が成功したか'),
  id: z.string().describe('削除されたターゲット ID'),
});

// --- 9. 貿易コンプライアンス系 レスポンススキーマ ---
export const CpscApplicableRegulationSchema = z.object({
  cfr: z.string().describe('適用される米国連邦規則集 (CFR) 条項 (例: "16 CFR 1610")'),
  summary: z.string().describe('規制概要の日本語説明'),
  excerpt: z.string().describe('CPSC 公式ガイダンス抜粋英文'),
  sourceUrl: z.string().describe('規制条項の公式参照先 URL'),
});

export const CpscTestingExemptionSchema = z.object({
  exempt: z.boolean().describe('可燃性等の実試験が法定免除されるか'),
  citation: z.string().optional().describe('試験免除の根拠条文 (例: "16 CFR 1610.1(d)(1)", "16 CFR 1610.1(d)(2)")'),
  reason: z.string().describe('試験免除または適用除外の理由説明'),
  enforcementDiscretion: z.boolean().optional().describe('2016年CPSC執行裁量ポリシーにより大人用衣料品のGCC発行・eFilingも免除（ACE Disclaim B / 130.006）されるか'),
});

export const CpscCertificateCheckResultSchema = z.object({
  certificateRequired: z.union([z.boolean(), z.literal('unknown')]).describe('適合証明書 (GCCまたはCPC) が必要か'),
  certificateType: z.enum(['GCC', 'CCC', 'none', 'unknown']).describe('要求される証明書種別: "GCC"(一般品), "CCC"(子供向け品 CPC), "none"(不要), "unknown"(要確認)'),
  eFilingRequired: z.boolean().describe('2026年7月よりCBP ACEでの電子的提出(eFiling)が必須となる品目か'),
  applicableRegulations: z.array(CpscApplicableRegulationSchema).describe('適用される CPSC 安全基準・規制規格リスト'),
  disclaimerCodeHint: z.string().optional().describe('eFiling 非対象品申告時に使用する ACE Disclaimer コード目安 (例: "A", "B")'),
  testingExemption: CpscTestingExemptionSchema.optional().describe('16 CFR 1610.1(d) 等の法定試験免除・執行裁量免除の詳細'),
  missingInfo: z.array(z.string()).describe('判定に必要な不足情報項目'),
  nextActions: z.array(z.string()).describe('輸入者・輸出者が次に取るべき実務アクションリスト'),
  disclaimer: z.string().describe('免責事項文'),
  inputCompleteness: z.enum(['complete', 'partial']).optional().describe('入力情報の充足度'),
  missingInputs: z.array(z.string()).optional().describe('未指定のパラメータ一覧'),
  clarifyingQuestions: z.array(z.string()).optional().describe('LLM がユーザーに尋ねるべき確認質問リスト'),
  impactExplanation: z.string().optional().describe('不足情報が判定に与える影響の解説'),
});

export const CheckFdaRegulatedResultSchema = z.object({
  fdaRegulatedLikely: z.union([z.boolean(), z.literal('unknown')]).describe('米国 FDA 規制対象の可能性が高いか'),
  fdFlag: z.enum(['FD1', 'FD2', 'FD3', 'FD4', 'none']).describe('CBP ACE FDA 申告フラグ: "FD1"(条件付き要事前届出/Prior Notice不要), "FD2"(要FDA申告), "FD3"(事前届出・FDA申告双方必要), "FD4"(必須), "none"(非対象)'),
  possiblePrograms: z.array(z.string()).describe('該当する FDA 監視プログラムコード一覧 (FOO=食品, COS=化粧品, DEV=医療機器, DRU=医薬品等)'),
  priorNoticeMayApply: z.boolean().describe('輸入前の事前通知 (Prior Notice) 義務が発生する可能性があるか'),
  priorNoticeRequired: z.boolean().optional().describe('Prior Notice が明確に必須か'),
  matchedSubheading: z.string().optional().describe('合致した HTS 6桁コードプレフィックス'),
  matchedChapter: z.string().describe('合致した HTS 類 (Chapter 01〜97)'),
  confidence: z.enum(['hts-flag-match', 'chapter-level-estimate']).describe('判定信頼度区分'),
  requiredActions: z.array(z.string()).optional().describe('必須となる手続要件一覧 (DUNS番号登録、製造所登録、事前届出等)'),
  missingInfo: z.array(z.string()).describe('判定精度向上のための不足情報'),
  nextActions: z.array(z.string()).describe('輸入手続き上の推奨アクション一覧'),
  disclaimer: z.string().describe('免責事項文'),
  inputCompleteness: z.enum(['complete', 'partial']).optional().describe('入力充足度'),
  missingInputs: z.array(z.string()).optional().describe('未指定項目一覧'),
  clarifyingQuestions: z.array(z.string()).optional().describe('ユーザーへの確認質問リスト'),
  impactExplanation: z.string().optional().describe('判定分岐の影響説明'),
});

const EudrRowSchema = z.object({
  code: z.string().describe('附属書 I の番号（例: "9401 61 00"）'),
  ex: z.boolean().describe('「ex」: 番号の一部だけが対象'),
  commodity: z.enum(['cattle', 'cocoa', 'coffee', 'oil_palm', 'rubber', 'soya', 'wood']).describe('この行の産品'),
  commodityJa: z.string().describe('産品の日本語'),
  description: z.string().describe('行の公式の英語'),
  exclusions: z.array(z.object({ value: z.enum(EUDR_EXCLUSIONS).describe('exclusion に渡す値'), text: z.string().describe('参考訳') })).describe('この行の除外'),
  appliesFrom: z.string().describe('適用日 (YYYY-MM-DD)'),
  appliesFromSmall: z.string().describe('2024-12-31 までに設立された小さい事業者（個人・零細・小規模）の適用日'),
});

export const CheckEudrResultSchema = z.object({
  status: z.enum(['in_scope', 'needs_confirmation', 'out_of_scope', 'not_listed']).describe('in_scope: 対象 / needs_confirmation: 行に関わるが、事実が足りない（clarifyingQuestions） / out_of_scope: 行に当たるが、渡された答えで対象外 / not_listed: 附属書 I に無い'),
  cnCode: z.string().describe('判定した番号（数字だけ）'),
  matches: z.array(EudrRowSchema).describe('当たった行'),
  narrowerRows: z.array(EudrRowSchema).optional().describe('渡された番号より細かい行（番号が粗くて決められないとき）'),
  notes: z.array(z.string()).describe('どの行にもかかる除外'),
  nextActions: z.array(z.string()).describe('次にすること（対象か、対象かもしれないときは、規則が求めること）'),
  annexVersion: z.string().describe('附属書 I の統合版の日付 (YYYY-MM-DD)'),
  sourceUrl: z.string().describe('附属書 I の本文（EU 出版局の統合版）'),
  disclaimer: z.string().describe('免責事項文'),
  inputCompleteness: z.enum(['complete', 'partial']).describe('入力充足度'),
  missingInputs: z.array(z.string()).optional().describe('足りない引数（cnCode: 番号が粗いか、推測が確かでない・usesCommodity・exclusion）'),
  clarifyingQuestions: z.array(z.string()).optional().describe('ユーザーへの確認質問リスト'),
  impactExplanation: z.string().describe('答えの理由と適用日'),
});

export const HsCandidateSchema = z.object({
  code: z.string().describe('候補のコード（米国は "XXXX.XX.XXXX"、EU は 10 桁の数字）'),
  description: z.string().describe('説明（米国は USITC の公式の解説、EU は小包の表の英語の道筋）'),
});

export const VerifyHsCodeResultSchema = z.object({
  tariff: z.enum(['us', 'eu']).describe('照合した表の国'),
  hsCode: z.string().describe('検証対象のコード（入力の写し）'),
  productDescription: z.string().describe('指定された製品説明'),
  verified: z.boolean().describe('表に実在するコードか（米国は USITC、EU はモデルの EU の小包の表）'),
  matchLevel: z.enum(['exact', '6-digit-category', 'unmatched']).describe('一致レベル: "exact"(8桁または10桁の行が実在), "6-digit-category"(6桁類一致), "unmatched"(不一致)'),
  sixDigit: z.string().optional().describe('国際共通の 6 桁（"XXXX.XX"）'),
  description: z.string().optional().describe('説明（米国は USITC の公式の解説、EU は小包の表の英語の道筋。CN の 8 桁なら下の行に共通の部分）'),
  path: z.array(z.string()).optional().describe('公式の階層での位置（最上位の見出しから親まで。米国だけ）。"Other" のように説明だけでは分からないときの手がかり'),
  generalRate: z.string().optional().describe('基本関税率 (General Rate of Duty。米国だけ)。その行に率が無ければ最も近い祖先の率を継承した値'),
  otherRate: z.string().optional().describe('第2欄税率 (Column 2 Rate。米国だけ)'),
  specialRate: z.string().optional().describe('特恵関税・特定協定税率 (Special Rate。米国だけ)'),
  tableVersion: z.string().optional().describe('照合した表の版（EU だけ。例: "XI-20261216"）'),
  nearbyCandidates: z.array(HsCandidateSchema).describe('近隣・関連する候補コード一覧（EU はモデルの上位 5 件まで）'),
  disclaimer: z.string().describe('法的免責事項文'),
  source: z.enum(['usitc-hts', 'zeiban-eu-pack']).describe('情報提供元（"usitc-hts" は USITC の HTS、"zeiban-eu-pack" はモデルの EU の小包の表）'),
  inputCompleteness: z.enum(['complete', 'partial']).optional().describe('入力充足度'),
  missingInputs: z.array(z.string()).optional().describe('不足項目一覧'),
  clarifyingQuestions: z.array(z.string()).optional().describe('確認質問'),
  impactExplanation: z.string().optional().describe('関税・規制への影響説明'),
});

export const PredictHtsCandidateSchema = z.object({
  htsCode: z.string().describe('候補 HTS コード'),
  description: z.string().describe('候補品目の公式説明'),
  generalRate: z.string().describe('関税率'),
  score: z.number().describe('候補の中での割合 (0〜100)。正しい確率ではない'),
  path: z.array(z.string()).optional().describe('公式の階層での位置（最上位の見出しから親まで）'),
  sources: z.array(z.enum(['model', 'cbp-ruling'])).optional().describe('この候補の出どころ: "model"(関税分類モデル), "cbp-ruling"(照会した CBP 分類判例にも、同じ6桁を挙げたものがある)'),
});

const HtsNextArgsSchema = z.object({
  tariff: z.enum(['us', 'eu', 'both']).describe('国'),
  hsPrefix: z.string().optional(),
  attrs: z.record(z.string(), z.union([z.string(), z.array(z.string()), z.null()])).optional(),
  skip: z.array(z.string()).optional(),
}).describe('この選択肢を選んだときに、次に呼ぶときの引数に重ねる値（それまでの hsPrefix・attrs・skip を合わせたもの）');

export const HtsDecisionPointSchema = z.object({
  kind: z.enum(['attribute', 'heading6', 'heading8', 'leaf10']).describe('質問の段: attribute（素材などの属性）、heading6（6 桁）、heading8（EU の 8 桁）、leaf10（10 桁）'),
  tariff: z.enum(['us', 'eu']).optional().describe('国ごとの質問の国'),
  question: z.string().describe('分類の確認質問。モデルの候補が最初に分かれる段を尋ねる'),
  options: z.array(z.object({
    text: z.string().describe('選択肢の文（日本語があれば日本語 / 公式の英語）'),
    code: z.string().optional().describe('その区分の代表コード（属性の質問には無い）'),
    generalRate: z.string().optional().describe('その区分の代表コードの一般関税率（米国だけ）'),
    next: HtsNextArgsSchema,
  })).describe('選択肢。選んだ選択肢の next を引数に重ねて再実行すると、その答えで選び直す'),
  noneOfThese: z.object({ text: z.string(), next: HtsNextArgsSchema }).optional().describe('「どれでもない」。next を引数に重ねて再実行すると、選択肢の区分を外して選び直す'),
});

const PredictHtsRulingSchema = z.object({
  rulingNumber: z.string().describe('判例番号'),
  date: z.string().describe('判例の日付 (YYYY-MM-DD)'),
  subject: z.string().describe('判例の件名'),
  tariffs: z.array(z.string()).describe('判例が挙げた分類コード（数字のみ）'),
  url: z.string().describe('判例の URL (rulings.cbp.gov)'),
});

export const PredictHtsEvidenceSchema = z.object({
  dataFetchedAt: z.string().describe('参照した USITC HTS 全件データの取得日時 (ISO 8601)'),
  model: z.object({
    name: z.string().describe('関税分類モデルの名前'),
    version: z.string().describe('モデルの版'),
    htsRelease: z.string().describe('モデルが持つ関税率表の版（例: "2026HTSRev22"）。説明文と税率は、手元の最新の表から引く'),
    url: z.string().describe('モデルの配布元'),
  }).describe('推測に使った関税分類モデル'),
  crossStatus: z.enum(['ok', 'no_rulings', 'unavailable']).describe('CBP 判例(CROSS)の照会結果: "ok"(判例あり), "no_rulings"(該当なし。英語の語が無い品名では照会しない), "unavailable"(判例の索引の準備中・取得の失敗など)。判例は推測には使わず、根拠として添えるだけ'),
  crossQuery: z.string().optional().describe('判例が得られた照会語'),
  crossNote: z.string().optional().describe('判例を参照できなかった理由'),
  attribution: z.string().optional().describe('手元の判例の索引を使ったときの出典の表示'),
  rulings: z.array(PredictHtsRulingSchema).describe('照会した判例のうち、最有力の6桁を挙げているもの（上位3件）'),
  otherRulings: z.array(PredictHtsRulingSchema).optional().describe('照会した判例のうち、別の6桁を挙げているもの（上位3件）。商品がその判例の品と同じなら、判例の側を確かめる'),
});

const PredictHtsEuSchema = z.object({
  cnCode: z.string().describe('CN の 8 桁（数字だけ。例: "69120029"）'),
  taricCode: z.string().describe('TARIC の 10 桁（数字だけ。例: "6912002990"）'),
  description: z.string().describe('表の英語の道筋'),
  descriptionJa: z.string().optional().describe('6 桁までの公式の日本語（関税定率法の別表）'),
  sixDigit: z.string().describe('6 桁（例: "6912.00"）'),
  score: z.number().describe('モデルの「この 10 桁が正しい確率」(0〜100)'),
  confidence: z.enum(['high', 'medium', 'low']).describe('モデルの「6 桁までが正しい確率」から（米国と同じ線: high 0.9 以上、medium 0.5 以上）'),
  candidates: z.array(z.object({
    taricCode: z.string().describe('TARIC の 10 桁'),
    description: z.string().describe('表の英語の道筋'),
    score: z.number().describe('候補の中での割合 (0〜100)。正しい確率ではない'),
  })).describe('上位候補（最大 5 件。先頭は taricCode と同じ）'),
  tableVersion: z.string().describe('表の版（例: "XI-20261216"）'),
  source: z.string().describe('表の出どころ（英国 HMRC の Trade Tariff の北アイルランド版を、関税分類モデルの小包に収めたもの。EU の公式の表とは照合していない）'),
  model: z.object({ name: z.string(), version: z.string(), url: z.string() }).describe('推測に使った関税分類モデル'),
  note: z.string().optional().describe('米国と EU で 6 桁が違うときの注意（tariff: both）'),
}).describe('EU の CN・TARIC の答え（tariff: eu・both）。税率は無い');

export const PredictHtsCodeResultSchema = z.object({
  tariff: z.enum(['us', 'eu', 'both']).describe('国（要求の tariff）'),
  detectedSubheading: z.string().describe('推定された 6桁 HS 号 (例: "9503.00")。tariff: eu は EU の 6 桁'),
  category: z.string().optional().describe('最有力コードの属する公式の見出しの説明（米国だけ）'),
  bestMatch: z.object({
    htsCode: z.string().describe('最有力候補 HTS 10桁コード'),
    description: z.string().describe('最有力品目の説明'),
    parentDescription: z.string().optional().describe('公式の階層での位置（" › " 区切り）'),
    path: z.array(z.string()).optional().describe('公式の階層での位置（最上位の見出しから親まで）'),
    generalRate: z.string().describe('一般関税率。その行に率が無ければ最も近い祖先の率を継承。どこにも無ければ "N/A"'),
    rateFrom: z.string().optional().describe('率を継承した祖先のコード。その行自身の率なら無い'),
    score: z.number().describe('モデルの「この10桁が正しい確率」(0〜100)'),
    confidence: z.enum(['high', 'medium', 'low']).describe('推定信頼度。モデルの「6桁までが正しい確率」から決める。high: 0.9 以上（評価で6桁の約95%が一致）, medium: 0.5 以上（約6割）, low: それ未満（約3割）'),
    reason: z.string().describe('推論理由・分類根拠'),
    cpsc: CpscCertificateCheckResultSchema.optional().describe('該当品目の CPSC 規制判定結果'),
    fda: CheckFdaRegulatedResultSchema.optional().describe('該当品目の FDA 規制判定結果'),
  }).optional().describe('最適マッチ品目（米国だけ）'),
  candidates: z.array(PredictHtsCandidateSchema).optional().describe('上位候補（モデルの上位の10桁の行、最大5件。先頭は最有力と同じ。米国だけ）'),
  decisionPoints: z.array(HtsDecisionPointSchema).optional().describe('モデルの候補が、公式の階層のどこで最初に分かれるか。missingInputs に classificationDetail があるときは、利用者に確かめる（モデルが、聞いたほうがよいと判断したか、confidence が low）'),
  evidence: PredictHtsEvidenceSchema.optional().describe('根拠: 使ったモデル、参照したデータの取得日時、CBP 判例（米国だけ）'),
  eu: PredictHtsEuSchema.optional(),
  disclaimer: z.string().describe('法的免責事項文'),
  inputCompleteness: z.enum(['complete', 'partial']).optional().describe('入力充足度'),
  missingInputs: z.array(z.string()).optional().describe('未指定項目一覧（classificationDetail: 分類の確認が必要）'),
  clarifyingQuestions: z.array(z.string()).optional().describe('ユーザーへの確認質問リスト'),
  impactExplanation: z.string().optional().describe('関税・規制への影響説明'),
});

export const CheckProductComplianceResultSchema = z.object({
  product: z.object({
    name: z.string().optional().describe('商品名'),
    description: z.string().optional().describe('商品説明'),
    url: z.string().optional().describe('商品ページ URL'),
    detectedCategory: z.string().optional().describe('検出カテゴリ'),
    targetAge: z.enum(['adult', 'child', 'unknown']).describe('対象年齢層'),
    material: z.string().optional().describe('主な素材'),
    htsCode: z.string().optional().describe('判定に使用した HTS コード'),
    cnCode: z.string().optional().describe('EUDR の判定に使った番号（推測した CN の 8 桁。htsCode があれば、その共通の 6 桁か 4 桁。tariff: eu・both）'),
  }).describe('判定対象商品プロファイル'),
  overallStatus: z.enum(['action_required', 'potential_action_required', 'likely_exempt', 'needs_more_info']).describe('総合コンプライアンス判定: "action_required"(要手続/証明書必須), "potential_action_required"(条件付き要確認), "likely_exempt"(規制対象外の可能性高), "needs_more_info"(情報不足)'),
  summary: z.string().describe('コンプライアンス診断結果の日本語総括サマリー'),
  inputCompleteness: z.enum(['complete', 'partial']).optional().describe('入力情報の充足度'),
  missingInputs: z.array(z.string()).optional().describe('不足情報項目'),
  clarifyingQuestions: z.array(z.string()).optional().describe('LLM がユーザーに尋ねるべき確認質問リスト'),
  impactExplanation: z.string().optional().describe('不足項目が判定に与える影響解説'),
  htsVerification: VerifyHsCodeResultSchema.optional().describe('HTS コード実在検証結果'),
  htsPrediction: PredictHtsCodeResultSchema.optional().describe('HTS コード推論結果'),
  fda: CheckFdaRegulatedResultSchema.optional().describe('FDA 規制フラグ・Prior Notice 判定'),
  cpsc: CpscCertificateCheckResultSchema.optional().describe('CPSC 証明書・eFiling 義務化判定'),
  eudr: CheckEudrResultSchema.optional().describe('EU の森林破壊防止規則（EUDR）の対象か（tariff: eu・both）'),
  actionPlan: z.array(z.string()).describe('通関に向けた具体的な実務ToDoチェックリスト（米国・EU）'),
  disclaimer: z.string().describe('法的免責事項文'),
  warnings: z.array(z.string()).optional().describe('商品ページ (url) を読めず、ページの内容を判定に使っていない・EUDR を判定できなかった (tariff: both) 知らせ'),
});

export const GccItemSummarySchema = z.object({
  line: z.number().int().describe('行番号（1 始まり）'),
  status: z.enum(['generated', 'draft_needs_info', 'exempt_disclaim_b', 'exempt_no_gcc_needed', 'cpc_required_instead']).describe('generated: GCC ができた / draft_needs_info: 足りない記録がある下書き / exempt_disclaim_b: 16 CFR 1610.1(d) の免除の大人の衣料 / exempt_no_gcc_needed: 当てはまる規則が無い / cpc_required_instead: 子供用で CPC が要る'),
  htsCode: z.string().describe('HTS コード'),
  productName: z.string().describe('製品名'),
  identifier: z.string().optional().describe('製品を特定する番号'),
  certificateId: z.string().optional().describe('証明書の ID（generated のときだけ）'),
  cpscListCategory: z.string().optional().describe('CPSC の一覧の区分（完全一致のとき）'),
  citations: z.array(z.string()).optional().describe('証明する規則（GCC のとき）'),
  testingExclusions: z.array(z.string()).optional().describe('試験の除外（例: "16 CFR 1610.1(d)(2)"）'),
  disclaimCode: z.enum(['A', 'B']).optional().describe('ACE の Disclaimer のコード'),
  intendedUseCode: z.string().optional().describe('Intended Use Code（B のとき "130.006"）'),
  filingNote: z.string().describe('ACE での扱い'),
  fdaNote: z.string().optional().describe('FDA の案内'),
  missingFields: z.array(z.string()).optional().describe('この品の足りない項目'),
  clarifyingQuestions: z.array(z.string()).optional().describe('確認の質問'),
  warnings: z.array(z.string()).optional().describe('注意'),
  suggestions: z.object({
    identifier: z.string().optional(),
    identifierType: GccIdentifierTypeSchema.optional(),
    pageProductName: z.string().optional(),
    brand: z.string().optional(),
    variants: z.number().int().optional().describe('ページにある種類の数'),
  }).optional().describe('商品ページからの候補（url を付けて identifier を省いた品だけ。証明書には載らない）'),
});

export const GenerateGccCertificateResultSchema = z.object({
  packageId: z.string().describe('一式の ID（PKG- で始まる）'),
  generatedAt: z.string().describe('作成日時（ISO 8601、UTC）'),
  mode: z.enum(['single_product', 'order_package']).describe('single_product: 1 品 / order_package: 複数品か注文の情報あり'),
  overallStatus: z.enum(['ready', 'exempt', 'partial_or_draft', 'cpc_required']).describe('全体の状態'),
  counts: z.object({
    totalItems: z.number().int().describe('品の数'),
    gccGenerated: z.number().int().describe('GCC ができた数'),
    draftNeedsInfo: z.number().int().describe('下書きの数'),
    disclaimBExempt: z.number().int().describe('Disclaim B の数'),
    noGccNeeded: z.number().int().describe('GCC が要らない数'),
    cpcRequired: z.number().int().describe('CPC が要る数'),
  }).describe('状態ごとの数'),
  missingFields: z.array(z.string()).optional().describe('証明者・記録の担当の足りない項目'),
  items: z.array(GccItemSummarySchema).describe('品ごとの要約'),
  packageHtml: z.string().describe('印刷用の HTML（1 つ）'),
  disclaimer: z.string().describe('免責の文'),
});

// --- 10. 荷物追跡系 レスポンススキーマ ---
export const TrackingEventSchema = z.object({
  date: z.string().optional().describe('イベント発生日時 (例: "2026/09/10 09:30")'),
  status: z.string().describe('配送ステータス名 (例: "配達完了", "輸送中", "荷物受付", "持ち出し中")'),
  location: z.string().optional().describe('担当営業所・郵便局・取扱拠点名 (例: "銀座支店", "東京国際郵便局")'),
  description: z.string().optional().describe('ステータス詳細・備考説明'),
});

export const TrackingDetailsSchema = z.object({
  origin: z.string().optional().describe('発送元地域・引受（集荷）営業所 (例: "渋谷営業所")'),
  originPhone: z.string().optional().describe('origin の営業所の電話番号。運送会社が公開しているときだけ。形式は運送会社の表記のまま (例: "0570-01-0213")'),
  destination: z.string().optional().describe('配達先地域・配達担当営業所 (例: "那覇営業所")'),
  destinationPhone: z.string().optional().describe('destination の営業所の電話番号。運送会社が公開しているときだけ。形式は運送会社の表記のまま (例: "0570-01-0551")'),
  deliveryDate: z.string().optional().describe('お届け予定日時または配達完了日時。形式は運送会社の表記のまま (例: "2026-10-23T18:00:00+09:00", "10月23日 18時00分")'),
  serviceType: z.string().optional().describe('配送サービス種別 (例: "宅急便", "飛脚宅配便", "ゆうパック/ゆうパケット/EMS/国際郵便", "カンガルー便")'),
});

export const TrackingResultSchema = z.object({
  carrier: z.enum(['yamato', 'sagawa', 'japanpost', 'seino', 'fukutsu', 'ups', 'fedex', 'dhl', 'unknown']).describe('運送会社識別コード'),
  carrierName: z.string().describe('運送会社表示名 (例: "ヤマト運輸", "佐川急便", "日本郵便", "西濃運輸", "福山通運", "UPS", "FedEx", "DHL Express", "不明")'),
  trackingNumber: z.string().describe('追跡番号・送り状お問い合わせ番号'),
  status: z.enum(['delivered', 'in_transit', 'registered', 'returned', 'error', 'not_found', 'unknown']).describe('統一配送ステータスコード: "delivered"(配達完了), "in_transit"(輸送中), "registered"(荷物受付), "returned"(返送), "error"(エラー), "not_found"(未登録), "unknown"(不明)'),
  statusText: z.string().describe('配送ステータスの日本語表示テキスト (例: "配達完了", "配達中", "輸送中")'),
  events: z.array(TrackingEventSchema).describe('荷物の追跡履歴イベント配列 (時系列)'),
  trackingUrl: z.string().describe('各運送会社の公式追跡 Web ページ URL。佐川急便は送り状番号を URL で渡せないため入力ページ (https://e-customer.sagawa-exp.co.jp/k2k) で、開いた後に番号の入力が必要'),
  pageUrl: z.string().optional().describe('Sora が発行する荷物ごとの表示ページ URL (GET /t/{carrier}/{number})。利用者に案内できる、番号入りの URL。運送会社の公式ページではない。SORA_TRACKING_PAGE_SECRET と SORA_PUBLIC_URL を設定したときだけ付く'),
  details: TrackingDetailsSchema.optional().describe('荷物詳細情報 (発送元、お届け先、配達日、サービス種別等)'),
  postal: z.object({
    network: z.string().optional().describe('国際郵便ネットワーク (例: "upu")'),
    international: z.boolean().optional().describe('国際郵便か'),
    issuingCountry: z.string().optional().describe('UPU S10 発行国コード (ISO 2文字)'),
    serviceIndicator: z.string().optional().describe('UPU S10 サービス識別子 (例: "EE", "CP", "RA")'),
  }).optional().describe('国際郵便 (UPU S10) メタデータ'),
  resolvedCarrier: z.object({
    code: z.string().describe('確定した運送会社コード'),
    name: z.string().describe('確定した運送会社名称'),
    confidence: z.enum(['exclusive', 'strong', 'weak']).describe('判定信頼度'),
    verification: z.enum(['strong', 'weak', 'none']).describe('検証レベル'),
    method: z.string().describe('判定方式'),
  }).optional().describe('確定運送会社サマリー'),
  verification: z.object({
    level: z.enum(['strong', 'weak', 'none']).describe('検証レベル'),
    reasons: z.array(z.string()).describe('検証判定理由'),
  }).optional().describe('配送エビデンス検証情報'),
  error: z.string().optional().describe('追跡失敗時のエラーメッセージ'),
  fetchedAt: z.string().optional().describe('追跡情報取得日時 (ISO 8601)'),
  ...CACHE_META_SHAPE,
});


// ==========================================
// Zod -> OpenAPI 3.0 自動スキーマジェネレーター
// ==========================================
export function zodToOpenApiSchema(schema: z.ZodTypeAny): any {
  return withNullInNullableEnums(z.toJSONSchema(schema, {
    target: 'openapi-3.0',
    io: 'input',
    unrepresentable: 'any',
  }));
}

/**
 * OpenAPI 3.0 の nullable は、enum を広げない（3.0.3 で明記）。null を取りうる列挙（z.enum(…).nullable()）は、enum にも null を入れる
 * （入れないと、列挙を検証するクライアントが、実際の応答の null を断る）
 */
function withNullInNullableEnums(node: any): any {
  if (Array.isArray(node)) for (const item of node) withNullInNullableEnums(item);
  else if (node && typeof node === 'object') {
    if (node.nullable === true && Array.isArray(node.enum) && !node.enum.includes(null)) node.enum.push(null);
    for (const value of Object.values(node)) withNullInNullableEnums(value);
  }
  return node;
}

// 住所データ（ABR）の3機能。POST は JSON、GET は同じ項目をクエリで受ける。
function addressOpenApiPaths() {
  const operation = (
    summary: string, request: z.ZodTypeAny, result: z.ZodTypeAny, example: unknown,
    query: Array<{ name: string; required?: boolean }>,
  ) => ({
    post: {
      summary,
      requestBody: { content: { 'application/json': { schema: zodToOpenApiSchema(request), example } } },
      responses: { '200': { description: summary, content: { 'application/json': { schema: zodToOpenApiSchema(result) } } } },
    },
    get: {
      summary: `${summary} (GET クエリ指定)`,
      parameters: query.map(({ name, required }) => ({ name, in: 'query', required: required === true, schema: { type: 'string' } })),
      responses: { '200': { description: summary, content: { 'application/json': { schema: zodToOpenApiSchema(result) } } } },
    },
  });
  return {
    '/geo/postal-code': operation(
      '郵便番号 ⇄ 住所候補 API (ABR・日本郵便データを必要な範囲だけ取得して使う)',
      PostalCodeRequestSchema, PostalCodeResultSchema, { zipcode: '100-0014' },
      [{ name: 'zipcode' }, { name: 'address' }],
    ),
    '/geo/address/normalize': operation(
      '住所の正規化と、郵便番号・座標・住所同士の突き合わせ API (番地・号まで照合)',
      NormalizeAddressRequestSchema, NormalizeAddressResultSchema,
      { address: '東京都千代田区永田町1-7-1', zipcode: '100-0014' },
      [{ name: 'address', required: true }, { name: 'level' }, { name: 'zipcode' }, { name: 'lat' }, { name: 'lon' }, { name: 'compareAddress' }],
    ),
    '/geo/reverse': operation(
      '緯度経度 → 住所 (逆ジオコーディング) API。代表点による最寄り判定',
      ReverseGeocodeRequestSchema, ReverseGeocodeResultSchema, { lat: 35.675895, lon: 139.746306 },
      [{ name: 'lat', required: true }, { name: 'lon', required: true }, { name: 'maxDistanceMeters' }],
    ),
  };
}

export function generateOpenApiDocument() {
  const doc = {
    openapi: '3.0.0',
    info: {
      title: 'Sora Web スクレイピング / Deep Search / 乗換 / MCP API',
      version: SORA_VERSION,
      description: '日本のWeb空間と日常インフラをAIエージェントから利用するための Self-hosted MCP / REST 統合サーバー。Webスクレイピング、深層Web検索、Xリアルタイム検索、乗換・気象・防災データを単一コンテナで提供します。',
    },
    paths: {
      '/': {
        get: {
          summary: 'Sora サービス情報・利用可能エンドポイント一覧',
          responses: {
            '200': {
              description: 'サービスメタデータおよび利用可能な全エンドポイント一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(SystemInfoResponseSchema),
                },
              },
            },
          },
        },
      },
      '/health': {
        get: {
          summary: 'ヘルスチェック & コンポーネント稼働状態',
          parameters: [
            { name: 'detailed', in: 'query', schema: { type: 'string', enum: ['true', '1'] }, description: '外部依存先（SQLite・Chromium・Yahoo・気象庁・P2P地震情報・e-Gov）の疎通も確かめる。SQLite 障害時は 503 と status: "degraded"。SORA_ISOLATION=strict では、管理者の鍵（鍵ファイルの admin: true）が要る（無い・誤りは 401、管理者でない鍵は 403）' },
          ],
          responses: {
            '200': {
              description: 'ヘルスチェック結果および各コンポーネント稼働状態',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(HealthResponseSchema),
                },
              },
            },
            '401': { description: 'detailed=true を strict で呼ぶとき、管理者の鍵が無い・誤り' },
            '403': { description: 'detailed=true を strict で呼ぶとき、管理者でない鍵' },
            '503': {
              description: 'detailed=true で SQLite が使えないとき。本文は誤りの形ではなく、200 と同じ健康の報告（status: "degraded"）',
              content: { 'application/json': { schema: zodToOpenApiSchema(HealthResponseSchema) } },
            },
          },
        },
      },
      '/metrics': {
        get: {
          summary: 'Prometheus / JSON 運用メトリクス',
          parameters: [
            { name: 'format', in: 'query', schema: { type: 'string', enum: ['prometheus'] }, description: 'prometheus なら Prometheus のテキスト形式（text/plain）で返す。Accept: text/plain でも同じ' },
          ],
          responses: {
            '200': {
              description: 'プロセス稼働時間、キャッシュ統計、メモリ使用量などの運用メトリクス',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(MetricsResponseSchema),
                },
                'text/plain': {
                  schema: { type: 'string', description: 'Prometheus のテキスト形式（format=prometheus か Accept: text/plain のとき）' },
                },
              },
            },
            '401': { description: 'strict で、管理者の鍵が無い・誤り' },
            '403': { description: 'strict で、管理者でない鍵' },
          },
        },
      },
      '/cache/clear': {
        post: {
          summary: 'キャッシュのクリア（管理者は全員分、それ以外は呼んだ利用者の分だけ。鍵ファイルを使わない運用は、全員が管理者）',
          responses: {
            '200': {
              description: 'キャッシュクリア結果',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(CacheClearResponseSchema),
                },
              },
            },
          },
        },
      },
      '/scrape': {
        post: {
          summary: '単一 Web ページ / PDF スクレイピング (アセット高速遮断・DOM静止検知・イベント/パンくず/表構造化・読了時間・PII保護対応)',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(ScrapeRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: 'スクレイピング・本文抽出・メタデータ解析結果',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(ScrapeResponseSchema),
                },
              },
            },
          },
        },
      },
      '/scrape/stream': {
        post: {
          summary: '単一 Web ページ スクレイピング進行状況 SSE ストリーミング',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(ScrapeRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: 'Server-Sent Events (start, fetch, render, enrich, done)',
              content: {
                'text/event-stream': {
                  schema: {
                    type: 'string',
                    description: 'SSE ストリームイベント (data: JSON)',
                  },
                },
              },
            },
          },
        },
      },
      '/scrape/batch': {
        post: {
          summary: '複数 URL 一括並行スクレイピング (最大20件・ドメインスロットリング・イベント/パンくず構造化抽出)',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(BatchScrapeRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '一括並行スクレイピング結果一覧およびエラー情報',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(BatchScrapeResponseSchema),
                },
              },
            },
          },
        },
      },
      '/crawl': {
        post: {
          summary: '再帰的サブページクロール',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(CrawlRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '再帰クロール結果および巡回ページ一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(CrawlResponseSchema),
                },
              },
            },
          },
        },
      },
      '/crawl/stream': {
        post: {
          summary: '再帰的サブページクロール SSE ストリーミング',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(CrawlRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '再帰クロール進行状況 Server-Sent Events',
              content: {
                'text/event-stream': {
                  schema: {
                    type: 'string',
                    description: 'SSE ストリームイベント (data: JSON)',
                  },
                },
              },
            },
          },
        },
      },
      '/map': {
        post: {
          summary: 'サイトマップ & URL マッピング',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(MapRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: 'サイトマップまたはリンク解析による発見 URL 一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(MapResponseSchema),
                },
              },
            },
          },
        },
      },
      '/browser/action': {
        post: {
          summary: 'ステートレス / ステートフル ブラウザ自動操作',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(BrowserActionRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: 'ブラウザアクション実行結果・抽出本文・スクリーンショット',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(BrowserActionResponseSchema),
                },
              },
            },
          },
        },
      },
      '/action': {
        post: {
          summary: 'ブラウザ自動操作 (POST /browser/action の別名)',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(BrowserActionRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: 'ブラウザアクション実行結果・抽出本文・スクリーンショット',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(BrowserActionResponseSchema),
                },
              },
            },
          },
        },
      },
      '/search': {
        post: {
          summary: '万能深層Web検索 (Web + X/Twitter + Clean Markdown 本文一括スクレイプ・最新事実/スケジュール調査)',
          description: '取得した本文の回答値・対象との関連・日付整合性を用いて証拠を評価します。一律の新着順ではありません。年を省略した月日は次に到来する日付の年を仮定するため、過去の調査では年を明示してください。updated は検索プロバイダーの更新期間指定であり、イベント開催日の指定ではありません。adaptiveScrape は追加取得の明示 opt-in、verbose は診断情報の表示に使用します。応答の contextSufficiency は、取得できた本文・投稿に対して要件語の言及と回答値（時刻・金額・日付など）が揃っているかを示す信号です（no_gap_detected は十分の保証ではありません）。maxTotalChars は本文合計の上限で、明示指定した場合のみ働きます。scrapeDeadlineMs は遅いページの打ち切りで、省略時は運用者の既定（SORA_SEARCH_SCRAPE_DEADLINE_MS。未設定なら無効）です。応答の schedule は上位ページの予定（構造化データの Event）を日付と名称でまとめた一覧です。includeMedia: false で画像・動画の URL を省けます（既定は含める）。realtimeAnchor で X 検索で守る固有名詞（クエリ中の語）を指定できます（省略時は推定）。',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(IntegratedSearchRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '深層Web検索およびリアルタイムポスト統合結果',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(IntegratedSearchResponseSchema),
                },
              },
            },
          },
        },
      },
      '/search/web': {
        post: {
          summary: '万能Web検索・候補探索 (タイトル・URL・概要スニペット取得)',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(SearchWebQuerySchema),
              },
            },
          },
          responses: {
            '200': {
              description: 'Web 検索結果一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(SearchWebResponseSchema),
                },
              },
            },
          },
        },
      },
      '/social/search': {
        post: {
          summary: '公開SNS投稿検索 (Weibo新着 / Threads・Instagram・Facebook公開投稿)',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(SocialSearchInputSchema),
              },
            },
          },
          responses: {
            '200': {
              description: 'SNS検索結果（本文・日時・取得状態付き）',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(SocialSearchResultSchema),
                },
              },
            },
          },
        },
      },
      '/social/fetch': {
        post: {
          summary: '既知SNS投稿の取得（本文・日時・反応）',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(SocialFetchInputSchema),
              },
            },
          },
          responses: {
            '200': {
              description: 'SNS投稿の取得結果',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(SocialFetchResultSchema),
                },
              },
            },
          },
        },
      },
      '/search/image': {
        post: {
          summary: 'Yahoo! 画像検索',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(ImageSearchRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '画像検索結果一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(ImageSearchResponseSchema),
                },
              },
            },
          },
        },
      },
      '/search/video': {
        post: {
          summary: 'Yahoo! 動画検索',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(VideoSearchRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '動画検索結果一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(VideoSearchResponseSchema),
                },
              },
            },
            '502': { description: 'Yahoo の失敗 (SEARCH_UPSTREAM_ERROR。retryable: true)。Yahoo が待ち時間を示したときは Retry-After を付ける' },
          },
        },
      },
      '/search/news': {
        post: {
          summary: 'Yahoo! ニュース検索',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(NewsSearchRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: 'ニュース記事検索結果一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(NewsSearchResponseSchema),
                },
              },
            },
          },
        },
      },
      '/search/chiebukuro': {
        post: {
          summary: 'Yahoo! 知恵袋 Q&A 検索',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(ChiebukuroSearchRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '知恵袋 Q&A 検索結果一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(ChiebukuroSearchResponseSchema),
                },
              },
            },
          },
        },
      },
      '/search/trend': {
        post: {
          summary: 'Yahoo! リアルタイム急上昇トレンド (X/Twitter)',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(TrendSearchRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '急上昇トレンドキーワード一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(TrendSearchResponseSchema),
                },
              },
            },
            '502': { description: 'Yahoo の失敗 (SEARCH_UPSTREAM_ERROR。retryable: true)。Yahoo が待ち時間を示したときは Retry-After を付ける' },
          },
        },
      },
      '/search/realtime': {
        post: {
          summary: 'Yahoo! リアルタイム検索 (X/Twitter 生の声)',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(RealtimeSearchRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: 'リアルタイムポスト検索結果一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(RealtimeSearchResponseSchema),
                },
              },
            },
            '400': { description: '入力の誤り (INVALID_INPUT。検索の条件が無い・値の範囲の誤り)' },
            '429': { description: 'Sora の順番・予算で断った (RESOURCE_BUSY。Retry-After のあとに再試行できる)' },
            '502': { description: 'Yahoo の失敗 (SEARCH_UPSTREAM_ERROR。retryable: true)。Yahoo に制限されて (HTTP 429) 1 件も取れなかったときは、Yahoo の Retry-After を付ける' },
          },
        },
      },
      '/realtime/post': {
        post: {
          // Manual fragment mirroring fetchXPostDetail (no dedicated Zod schema).
          summary: 'X個別投稿の全文取得 (FxTwitter経由)',
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    statusId: { type: 'string', description: 'X投稿の数値ステータスID' },
                    url: { type: 'string', description: 'X投稿URL（statusIdの代わりに指定可）' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'ID突合検証済みの投稿詳細',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      found: { type: 'boolean' },
                      statusId: { type: 'string' },
                      reason: { type: 'string' },
                      detail: {
                        type: 'object',
                        properties: {
                          provider: { type: 'string', description: '取得元 ("fxtwitter")' },
                          statusId: { type: 'string' },
                          text: { type: 'string' },
                          isNoteTweet: { type: 'boolean' },
                          author: {
                            type: 'object',
                            properties: { name: { type: 'string' }, screenName: { type: 'string' } },
                          },
                          createdAt: { type: 'string' },
                          media: { type: 'array', items: { type: 'string' }, description: '画像・動画の URL' },
                        },
                      },
                    },
                    required: ['found'],
                  },
                },
              },
            },
            '400': {
              description: 'statusIdまたは有効なX投稿URLの指定が必要',
            },
            '404': {
              description: '投稿が見つからない（未検証の推測は返さない）',
            },
            '502': {
              description: 'FxTwitter の失敗（5xx・429・時間切れ・通信の失敗）。code は SEARCH_UPSTREAM_ERROR で、取り直せる（retryable: true）。FxTwitter の Retry-After を付ける',
            },
          },
        },
      },
      '/search/suggest': {
        post: {
          summary: 'Yahoo! サジェスト（キーワード自動補完）',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(SuggestRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: 'キーワード自動補完サジェスト候補一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(SuggestResponseSchema),
                },
              },
            },
          },
        },
      },
      '/transit/route': {
        post: {
          summary: 'Yahoo! 路線情報スクレイピング (乗換案内・料金・所要時間)',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(TransitRouteRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '乗換案内ルート候補・運賃・所要時間・乗換駅詳細',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(TransitRouteResponseSchema),
                },
              },
            },
          },
        },
      },
      '/weather': {
        post: {
          summary: '気象庁公式オープンデータ 天気予報・概況文',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(WeatherRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '気象庁公式天気予報・気温・降水確率・概況文',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(WeatherResponseSchema),
                },
              },
            },
          },
        },
        get: {
          summary: '気象庁公式オープンデータ 天気予報・概況文 (GET クエリ指定)',
          parameters: [
            { name: 'city', in: 'query', schema: { type: 'string' }, description: '市区町村名または都道府県名 (例: "東京", "大阪", "天童市")' },
            { name: 'days', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 8, default: 7 }, description: '取得日数 (1〜8日, デフォルト: 7)' },
            { name: 'noCache', in: 'query', schema: { type: 'boolean' }, description: 'キャッシュをバイパスするか' },
          ],
          responses: {
            '200': {
              description: '気象庁公式天気予報・気温・降水確率・概況文',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(WeatherResponseSchema),
                },
              },
            },
          },
        },
      },
      '/weather/{city}': {
        get: {
          summary: '気象庁公式オープンデータ 天気予報・概況文 (パス指定)',
          parameters: [
            { name: 'city', in: 'path', required: true, schema: { type: 'string' }, description: '市区町村名または都道府県名 (例: "天童市", "箱根")' },
            { name: 'days', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 8, default: 7 }, description: '取得日数 (1〜8日, デフォルト: 7)' },
            { name: 'noCache', in: 'query', schema: { type: 'boolean' }, description: 'キャッシュをバイパスするか' },
          ],
          responses: {
            '200': {
              description: '気象庁公式天気予報・気温・降水確率・概況文',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(WeatherResponseSchema),
                },
              },
            },
          },
        },
      },
      '/disaster/warnings': {
        post: {
          summary: '気象庁公式 特別警報・気象警報・注意報 リアルタイム取得',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(DisasterWarningsRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '発令中の気象警報・特別警報・注意報一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(AreaWarningsResponseSchema),
                },
              },
            },
          },
        },
      },
      '/disaster/earthquake': {
        post: {
          summary: '気象庁 リアルタイム地震情報・履歴取得（気象庁が使えない間は P2P地震情報）',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(EarthquakeRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: 'リアルタイム地震速報・震源地・最大震度・津波情報一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(EarthquakeSearchResultSchema),
                },
              },
            },
          },
        },
      },
      '/traffic/road': {
        post: {
          summary: 'Yahoo! 道路交通情報 リアルタイム道路交通情報取得 (事故・渋滞・通行止め・車線規制)',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(RoadTrafficRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: 'リアルタイム道路交通規制・渋滞情報サマリーおよび路線別詳細',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(RoadTrafficResponseSchema),
                },
              },
            },
          },
        },
        get: {
          summary: 'Yahoo! 道路交通情報 リアルタイム道路交通情報取得 (GET クエリ指定)',
          parameters: [
            { name: 'pref', in: 'query', schema: { type: 'string' }, description: '都道府県名 (例: "東京都", "神奈川県")' },
            { name: 'road', in: 'query', schema: { type: 'string' }, description: '路線名絞り込み (例: "東名", "中央道")' },
            { name: 'noCache', in: 'query', schema: { type: 'boolean' }, description: 'キャッシュをバイパスするか' },
          ],
          responses: {
            '200': {
              description: 'リアルタイム道路交通規制・渋滞情報サマリーおよび路線別詳細',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(RoadTrafficResponseSchema),
                },
              },
            },
          },
        },
      },
      '/traffic/road/{pref}': {
        get: {
          summary: 'Yahoo! 道路交通情報 リアルタイム道路交通情報取得 (都道府県パス指定)',
          parameters: [
            { name: 'pref', in: 'path', required: true, schema: { type: 'string' }, description: '都道府県名 (例: "東京", "神奈川")' },
            { name: 'road', in: 'query', schema: { type: 'string' }, description: '路線名絞り込み (例: "東名", "中央道")' },
            { name: 'noCache', in: 'query', schema: { type: 'boolean' }, description: 'キャッシュをバイパスするか' },
          ],
          responses: {
            '200': {
              description: 'リアルタイム道路交通規制・渋滞情報サマリーおよび路線別詳細',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(RoadTrafficResponseSchema),
                },
              },
            },
          },
        },
      },
      '/watch/register': {
        post: {
          summary: 'Web ページ差分監視ターゲット登録 (初期ハッシュ作成)',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(WatchRegisterRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '登録された監視ターゲット情報および初回スキャン結果',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(WatchRegisterResponseSchema),
                },
              },
            },
          },
        },
      },
      '/watch/check': {
        post: {
          summary: 'Web ページ差分スキャン実行 (差分検知時 Webhook 自動発火)',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(WatchCheckRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '差分スキャン実行結果・変更検知ステータス・ハッシュ比較',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(WatchCheckResponseSchema),
                },
              },
            },
          },
        },
      },
      '/tools': {
        get: {
          summary: '操作の一覧 (名前・メソッド・パス・カテゴリ・概要)。言語に依存せず、curl だけで使える。コード実行環境向け',
          parameters: [
            { name: 'q', in: 'query', required: false, schema: { type: 'string' }, description: '空白で区切った語をすべて含む操作だけ (名前・パス・カテゴリ・概要を、大文字小文字を区別せずに見る)' },
            { name: 'category', in: 'query', required: false, schema: { type: 'string' }, description: 'そのカテゴリ (MCP のモジュール名。例: web・disaster・trade) だけ' },
          ],
          responses: {
            '200': {
              description: '操作の一覧。SORA_MODULES で無効なモジュールの操作は出ない',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      count: { type: 'integer' },
                      tools: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            name: { type: 'string', description: 'GET /tools/<name> の名前 (operationId)' },
                            method: { type: 'string', enum: ['GET', 'POST', 'DELETE'] },
                            path: { type: 'string', description: 'OpenAPI の書き方 (パスの変数は {id})' },
                            category: { type: 'string' },
                            summary: { type: 'string' },
                          },
                          required: ['name', 'method', 'path', 'category', 'summary'],
                        },
                      },
                    },
                    required: ['count', 'tools'],
                  },
                },
              },
            },
          },
        },
      },
      '/tools/{name}': {
        get: {
          summary: '1 つの操作の定義 (入力のスキーマ・path と query の引数・文書にあるエラー・別名)。名前は GET /tools の name',
          parameters: [
            { name: 'name', in: 'path', required: true, schema: { type: 'string' }, description: 'GET /tools の name (例: search_postal_code)' },
            { name: 'response', in: 'query', required: false, schema: { type: 'string', enum: ['true'] }, description: 'true で、成功時の応答のスキーマも付ける (大きいことがある)' },
          ],
          responses: {
            '200': {
              description: '操作の定義 { name, method, path, category, summary, parameters?, request?, response?, errors?, alternatives? }',
              content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } },
            },
            '404': { description: '一覧に無い名前、またはモジュールが無効' },
          },
        },
      },
      '/watch/list': {
        get: {
          summary: '登録済み差分監視ターゲット一覧取得 (SQLite 永続化)',
          responses: {
            '200': {
              description: '登録済み監視ターゲット一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(WatchTargetListSchema),
                },
              },
            },
          },
        },
      },
      '/watch/{id}': {
        delete: {
          summary: '差分監視ターゲット削除',
          responses: {
            '200': {
              description: '監視ターゲット削除結果',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(WatchDeleteResponseSchema),
                },
              },
            },
          },
        },
      },
      '/search/song': {
        post: {
          summary: 'iTunes 公式 Search API 曲名指定 楽曲メタデータ検索',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(SongSearchRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '楽曲メタデータ検索結果一覧 (ジャケット・試聴音源付き)',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(MusicSearchResultSchema),
                },
              },
            },
          },
        },
      },
      '/search/artist': {
        post: {
          summary: 'iTunes 公式 Search API アーティスト名指定 音楽・アルバム・アーティストメタデータ検索',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(ArtistSearchRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: 'アーティスト指定 音楽メタデータ検索結果一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(MusicSearchResultSchema),
                },
              },
            },
          },
        },
      },
      '/search/music': {
        post: {
          summary: 'iTunes 公式 Search API 楽曲・アルバム・アーティストメタデータ検索 (汎用)',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(MusicSearchRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '汎用音楽メタデータ検索結果一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(MusicSearchResultSchema),
                },
              },
            },
          },
        },
      },
      '/search/music/song': {
        post: {
          summary: 'iTunes 公式 Search API 曲名指定 楽曲メタデータ検索 (エイリアス)',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(SongSearchRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '楽曲メタデータ検索結果一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(MusicSearchResultSchema),
                },
              },
            },
          },
        },
      },
      '/search/music/artist': {
        post: {
          summary: 'iTunes 公式 Search API アーティスト名指定 音楽・アルバム・アーティストメタデータ検索 (エイリアス)',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(ArtistSearchRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: 'アーティスト指定 音楽メタデータ検索結果一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(MusicSearchResultSchema),
                },
              },
            },
          },
        },
      },
      '/gov/laws': {
        post: {
          summary: 'e-Gov 法令 API v2 キーワード法令検索',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(LawSearchRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: 'e-Gov 法令キーワード検索結果一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(LawSearchResultSchema),
                },
              },
            },
          },
        },
      },
      '/gov/law-text': {
        post: {
          summary: 'e-Gov 法令 API v2 法令条文・本文詳細取得 (Markdown 構造化)',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(LawDataRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '法令条文本文 (階層構造化 Markdown) およびメタデータ',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(LawDataResultSchema),
                },
              },
            },
          },
        },
      },
      '/trade/cpsc-check': {
        post: {
          summary: '米国CPSC適合証明書 (GCC/CCC) eFiling完全義務化 & ACE免責判定 (動的ヒアリング誘導対応)',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(CpscCertificateCheckRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: 'CPSC 証明書要否・eFiling 義務化判定・適用安全規格一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(CpscCertificateCheckResultSchema),
                },
              },
            },
          },
        },
      },
      '/trade/fda-check': {
        post: {
          summary: '米国FDA規制対象 実務判定（PGAフラグ FD1〜FD4・Prior Notice・MoCRA要件・動的ヒアリング誘導対応）',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(FdaRegulatedCheckRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: 'FDA 規制フラグ・事前届出 Prior Notice 要否・該当プログラムコード',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(CheckFdaRegulatedResultSchema),
                },
              },
            },
          },
        },
      },
      '/trade/eudr-check': {
        post: {
          summary: 'EU の森林破壊防止規則（EUDR）の附属書 I の対象かを、CN・TARIC の番号から判定（産品・除外の確認質問つき）',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(EudrCheckRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '対象か・当たった行・適用日・確認質問',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(CheckEudrResultSchema),
                },
              },
            },
            '400': {
              description: '入力の誤り: cnCode が無い、4・6・8・10 桁の数字でない（INVALID_INPUT）',
            },
          },
        },
      },
      '/trade/hs-verify': {
        post: {
          summary: 'HS コードの実在確認・検証（米国は USITC の HTS、EU〔tariff: "eu"〕はモデルの EU の小包の表で照合。10 桁の特定の確認質問つき）',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(VerifyHsCodeRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '実在検証結果・説明・近隣候補（税率は米国だけ）',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(VerifyHsCodeResultSchema),
                },
              },
            },
          },
        },
      },
      '/trade/compliance': {
        post: {
          summary: '商品統合コンプライアンス一括判定（HTS検証・FDA判定・CPSC証明書/eFiling義務・総合ヒアリング誘導。tariff で EU の EUDR の対象かも）',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(ProductComplianceRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '商品統合コンプライアンス判定・実務アクション計画・不足確認事項',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(CheckProductComplianceResultSchema),
                },
              },
            },
          },
        },
      },
      '/trade/hs-predict': {
        post: {
          summary: '商品情報からのHTS/HSコード推測（関税分類モデルが10桁の候補を出し、USITC公式データの説明・関税率と、根拠のCBP分類判例、分岐点の確認質問を添える。tariff で EU の CN・TARIC も）。入力は英語でも日本語でもよい',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(PredictHtsCodeRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: 'HTS コード推論結果・最適マッチ品目・上位候補リスト',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(PredictHtsCodeResultSchema),
                },
              },
            },
            '400': {
              description: '入力の誤り: productName が空、hsPrefix が 2・4・6・8・10 桁の数字でない、tariff: both で hsPrefix が 8 桁以上、知らない属性の値、hsPrefix と skip で行が残らない（INVALID_INPUT）',
            },
          },
        },
      },
      '/trade/gcc-generate': {
        post: {
          summary: '米国CPSCの一般適合証明書（GCC）と、通関の保留に出す書類を作る（16 CFR 1110.11）',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(GenerateGccCertificateRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: 'GCC・免除の説明・表紙の HTML と、品ごとの要約',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(GenerateGccCertificateResultSchema),
                },
              },
            },
            '400': {
              description: '入力の誤り（スキーマ、10 桁でない HTS コード、日付、url の品が 6 件以上、証明書に載る値のラテン文字以外の文字、1 つの citations の文字列に 16 CFR が複数: INVALID_INPUT）、見本・仮置きに見える値（UNVERIFIED_PLACEHOLDER_INPUT）',
            },
            '422': {
              description: 'GCC にする品に足りない項目がある（MISSING_REQUIRED_GCC_FIELDS。details.missingFields と details.items。allowDraft: true なら下書きを返す）',
            },
          },
        },
      },
      '/gov/diet-minutes': {
        post: {
          summary: '国会会議録検索 API (衆参両院の本会議・委員会発言記録・議員答弁全文検索)',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(DietMinutesSearchRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '国会会議録発言検索結果一覧および該当号情報',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(DietMinutesSearchResultSchema),
                },
              },
            },
            '400': { description: `入力の誤り (INVALID_INPUT): ${DIET_MINUTES_INPUT_RULE}` },
          },
        },
        get: {
          summary: '国会会議録検索 API (GET クエリ指定)',
          parameters: [
            { name: 'keyword', in: 'query', schema: { type: 'string' }, description: `検索キーワード。${DIET_MINUTES_INPUT_RULE}` },
            { name: 'speaker', in: 'query', schema: { type: 'string' }, description: `発言者名 (例: "総理大臣", "大臣")。${DIET_MINUTES_INPUT_RULE}` },
            { name: 'nameOfHouse', in: 'query', schema: { type: 'string', enum: ['衆議院', '参議院'] }, description: '議院区分' },
            { name: 'nameOfMeeting', in: 'query', schema: { type: 'string' }, description: `会議・委員会名。${DIET_MINUTES_INPUT_RULE}` },
            { name: 'from', in: 'query', schema: { type: 'string' }, description: '期間開始日 (YYYY-MM-DD)' },
            { name: 'until', in: 'query', schema: { type: 'string' }, description: '期間終了日 (YYYY-MM-DD)' },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 30, default: 10 }, description: '取得件数 (1〜30, デフォルト: 10)' },
            { name: 'noCache', in: 'query', schema: { type: 'boolean' }, description: 'キャッシュをバイパスするか' },
          ],
          responses: {
            '200': {
              description: '国会会議録発言検索結果一覧および該当号情報',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(DietMinutesSearchResultSchema),
                },
              },
            },
            '400': { description: `入力の誤り (INVALID_INPUT): ${DIET_MINUTES_INPUT_RULE}` },
          },
        },
      },
      '/geo/elevation': {
        post: {
          summary: '住所・地名の座標解決（国土地理院・Nominatim）& 国土地理院 標高（海抜）取得 API',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(ElevationRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '解決した座標・地名ラベルと国土地理院の海抜標高',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(ElevationResultSchema),
                },
              },
            },
          },
        },
        get: {
          summary: '住所・地名の座標解決（国土地理院・Nominatim）& 国土地理院 標高（海抜）取得 API (GET クエリ指定)',
          parameters: [
            { name: 'address', in: 'query', schema: { type: 'string' }, description: '住所・地名 (例: "原宿")。番地まである住所は国土地理院、施設名・地名はNominatimで座標化し、Nominatimの未キャッシュ問い合わせは共有キューで1.1秒間隔を維持' },
            { name: 'lat', in: 'query', schema: { type: 'number' }, description: '緯度 (address 省略時の直接指定)' },
            { name: 'lon', in: 'query', schema: { type: 'number' }, description: '経度 (address 省略時の直接指定)' },
            { name: 'noCache', in: 'query', schema: { type: 'boolean' }, description: '座標解決・標高のキャッシュを使わず再取得する。1.1秒間隔は維持' },
          ],
          responses: {
            '200': {
              description: '解決した座標・地名ラベルと国土地理院の海抜標高',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(ElevationResultSchema),
                },
              },
            },
          },
        },
      },
      '/geo/poi': {
        post: {
          summary: 'OpenPOI直結 全国施設POI検索 API',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(PoiSearchRequestSchema),
                example: {
                  query: 'カフェ', center: '原宿',
                  radiusMeters: 5000, limit: 10, noCache: false,
                },
              },
            },
          },
          responses: {
            '200': {
              description: '緯度経度付き施設一覧（保存時は licenses/attributions を保持）',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(PoiSearchResultSchema),
                },
              },
            },
          },
        },
        get: {
          summary: 'OpenPOI直結 全国施設POI検索 API (GET クエリ指定)',
          parameters: [
            { name: 'query', in: 'query', schema: { type: 'string' }, description: '施設・住所キーワード (例: "ラーメン")' },
            { name: 'center', in: 'query', schema: { type: 'string' }, description: '中心地名 (例: "原宿")。番地まである住所は国土地理院、それ以外はNominatimで座標化。lat/lonとは排他。Nominatimへは共有キューで1.1秒間隔を維持' },
            { name: 'lat', in: 'query', schema: { type: 'number' }, description: '中心緯度 (lon とペア指定)' },
            { name: 'lon', in: 'query', schema: { type: 'number' }, description: '中心経度 (lat とペア指定)' },
            { name: 'radiusMeters', in: 'query', schema: { type: 'number' }, description: '中心からの半径m (bbox 指定時は無視)' },
            { name: 'bbox', in: 'query', schema: { type: 'string' }, description: '矩形範囲 "minLng,minLat,maxLng,maxLat"' },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50, default: 10 }, description: '最大件数 (1-50, デフォルト: 10)' },
            { name: 'noCache', in: 'query', schema: { type: 'boolean' }, description: '地名解決の24時間キャッシュを使わず再取得する。1.1秒間隔は維持' },
            { name: 'withAddress', in: 'query', schema: { type: 'boolean' }, description: PoiSearchRequestSchema.shape.withAddress.description },
          ],
          responses: {
            '200': {
              description: '緯度経度付き施設一覧（保存時は licenses/attributions を保持）',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(PoiSearchResultSchema),
                },
              },
            },
          },
        },
      },
      ...addressOpenApiPaths(),
      '/traffic/flight': {
        post: {
          summary: '5 空港 (羽田・成田・伊丹・関西・中部) フライト運航状況・欠航・遅延リアルタイム検索 API',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(FlightStatusRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '5 空港のフライト運航状況サマリーおよび便別詳細一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(FlightStatusResultSchema),
                },
              },
            },
          },
        },
        get: {
          summary: '5 空港 (羽田・成田・伊丹・関西・中部) フライト運航状況・欠航・遅延リアルタイム検索 API (GET クエリ指定)',
          parameters: [
            { name: 'airport', in: 'query', schema: { type: 'string' }, description: '空港名またはコード (羽田・成田・伊丹・関西・中部の 5 空港だけ。「東京」「tokyo」は羽田で、成田は名前で指定。例: "HND", "羽田", "NRT", "成田", "KIX", "関空")' },
            { name: 'type', in: 'query', schema: { type: 'string', enum: ['departure', 'arrival'] }, description: '出発/到着' },
            { name: 'category', in: 'query', schema: { type: 'string', enum: ['domestic', 'international'] }, description: '国内線/国際線' },
            { name: 'flightNumber', in: 'query', schema: { type: 'string' }, description: '便名絞り込み (例: "NH241", "JL516")' },
            { name: 'keyword', in: 'query', schema: { type: 'string' }, description: '航空会社名または行先キーワード' },
            { name: 'noCache', in: 'query', schema: { type: 'boolean' }, description: 'キャッシュをバイパスするか' },
          ],
          responses: {
            '200': {
              description: '5 空港のフライト運航状況サマリーおよび便別詳細一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(FlightStatusResultSchema),
                },
              },
            },
          },
        },
      },
      '/traffic/flight/{airport}': {
        get: {
          summary: '5 空港 (羽田・成田・伊丹・関西・中部) フライト運航状況・欠航・遅延リアルタイム検索 API (空港パス指定)',
          parameters: [
            { name: 'airport', in: 'path', required: true, schema: { type: 'string' }, description: '空港名またはコード (羽田・成田・伊丹・関西・中部の 5 空港だけ。「東京」「tokyo」は羽田で、成田は名前で指定。例: "HND", "羽田", "成田")' },
            { name: 'type', in: 'query', schema: { type: 'string', enum: ['departure', 'arrival'] }, description: '出発/到着' },
            { name: 'category', in: 'query', schema: { type: 'string', enum: ['domestic', 'international'] }, description: '国内線/国際線' },
            { name: 'flightNumber', in: 'query', schema: { type: 'string' }, description: '便名絞り込み' },
            { name: 'keyword', in: 'query', schema: { type: 'string' }, description: '航空会社名または行先キーワード' },
            { name: 'noCache', in: 'query', schema: { type: 'boolean' }, description: 'キャッシュをバイパスするか' },
          ],
          responses: {
            '200': {
              description: '5 空港のフライト運航状況サマリーおよび便別詳細一覧',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(FlightStatusResultSchema),
                },
              },
            },
          },
        },
      },
      '/media/inspect-image': {
        post: {
          summary: '画像取得 & MCP 視覚入力（Base64）変換 API',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(InspectImageRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: 'Base64 エンコード画像データおよびマルチモーダル連携ペイロード',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(InspectImageResultSchema),
                },
              },
            },
          },
        },
      },
      '/youtube/transcript': {
        post: {
          summary: 'YouTube 動画の題名・説明文・チャプターと時刻つきの字幕 (手動の字幕、無ければ YouTube の自動字幕)',
          requestBody: { content: { 'application/json': { schema: zodToOpenApiSchema(YoutubeTranscriptRequestSchema) } } },
          responses: {
            '200': {
              description: '動画と字幕 (動画が見つからない場合は found: false、字幕が無い場合は transcript.status: "none" も 200 で返す)',
              content: { 'application/json': { schema: zodToOpenApiSchema(YoutubeTranscriptResultSchema) } },
            },
            '502': { description: 'YouTube の失敗 (YOUTUBE_UPSTREAM_ERROR。retryable: true)。YouTube が待ち時間を示したときは Retry-After を付ける' },
          },
        },
      },
      '/youtube/channel': {
        post: {
          summary: 'YouTube チャンネルの最新の動画 (題名・公開日・説明文・視聴回数。新しい順に最大 15 件。字幕は /youtube/transcript で読む)',
          requestBody: { content: { 'application/json': { schema: zodToOpenApiSchema(YoutubeChannelRequestSchema) } } },
          responses: {
            '200': {
              description: 'チャンネルの最新の動画 (チャンネルが見つからない場合は found: false)',
              content: { 'application/json': { schema: zodToOpenApiSchema(YoutubeChannelResultSchema) } },
            },
            '502': { description: 'YouTube の失敗 (YOUTUBE_UPSTREAM_ERROR。retryable: true)。YouTube が待ち時間を示したときは Retry-After を付ける' },
          },
        },
      },
      '/tracking': {
        post: {
          summary: '主要運送会社・UPS 荷物追跡 API (POST JSON指定)',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(TrackingRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '統一荷物追跡ステータス・時系列追跡イベント・発送/お届け先詳細',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(TrackingResultSchema),
                },
              },
            },
          },
        },
      },
      '/tracking/{carrier}/{number}': {
        get: {
          summary: '主要運送会社・UPS 荷物追跡 API (運送会社 & 伝票番号指定)',
          parameters: [
            { name: 'carrier', in: 'path', required: true, schema: { type: 'string', enum: ['yamato', 'sagawa', 'japanpost', 'seino', 'fukutsu', 'ups', 'fedex', 'dhl'] }, description: '運送会社コード' },
            { name: 'number', in: 'path', required: true, schema: { type: 'string' }, description: '追跡番号・送り状番号' },
            { name: 'noCache', in: 'query', schema: { type: 'boolean' }, description: 'キャッシュをバイパスするか' },
          ],
          responses: {
            '200': {
              description: '統一荷物追跡ステータス・時系列追跡イベント・発送/お届け先詳細',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(TrackingResultSchema),
                },
              },
            },
          },
        },
      },
      '/tracking/{number}': {
        get: {
          summary: '主要運送会社・UPS 荷物追跡 API (伝票番号から自動判別)',
          parameters: [
            { name: 'number', in: 'path', required: true, schema: { type: 'string' }, description: '追跡番号・送り状番号' },
            { name: 'noCache', in: 'query', schema: { type: 'boolean' }, description: 'キャッシュをバイパスするか' },
          ],
          responses: {
            '200': {
              description: '統一荷物追跡ステータス・時系列追跡イベント・発送/お届け先詳細',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(TrackingResultSchema),
                },
              },
            },
          },
        },
      },
      '/t/{carrier}/{number}': {
        get: {
          summary: '荷物ごとの表示ページ (HTML。照会結果の pageUrl で発行される)',
          description: '利用者に案内するための HTML ページ。運送会社の公式ページではないことを先頭に表示する。SORA_TRACKING_PAGE_SECRET と SORA_PUBLIC_URL を設定したときだけ有効。認証は不要で、Sora が発行した署名 (sig) が合うときだけ表示し、それ以外は 404',
          parameters: [
            { name: 'carrier', in: 'path', required: true, schema: { type: 'string', enum: ['yamato', 'sagawa', 'japanpost', 'seino', 'fukutsu', 'ups', 'fedex', 'dhl'] }, description: '運送会社コード' },
            { name: 'number', in: 'path', required: true, schema: { type: 'string' }, description: '追跡番号・送り状番号' },
            { name: 'sig', in: 'query', required: true, schema: { type: 'string' }, description: 'Sora が発行した署名 (pageUrl に含まれる)' },
          ],
          responses: {
            '200': { description: '配達状況の HTML ページ', content: { 'text/html': { schema: { type: 'string' } } } },
            '404': { description: '署名が合わない、または表示ページが無効' },
            '429': { description: 'SORA_ISOLATION=strict の日次の上限（認証のない利用の分。RATE_LIMIT_EXCEEDED、Retry-After は次の UTC の日の始まりまでの秒）か、混み合い（RESOURCE_BUSY・BROWSER_BUSY、Retry-After つき）' },
            '500': { description: '照会の途中の失敗（INTERNAL_ERROR）' },
          },
        },
      },
      '/intelligence/country': {
        post: {
          summary: '国地域コンテキスト生成 (証拠基盤・永続化レポート)',
          requestBody: {
            content: {
              'application/json': {
                schema: zodToOpenApiSchema(CountryContextRequestSchema),
              },
            },
          },
          responses: {
            '200': {
              description: '国地域コンテキストレポート',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(CountryContextReportSchema),
                },
              },
            },
          },
        },
      },
      '/intelligence/context/{contextId}': {
        get: {
          summary: '永続化済み国地域コンテキスト取得',
          parameters: [
            { name: 'contextId', in: 'path', required: true, schema: { type: 'string' }, description: 'コンテキストID' },
          ],
          responses: {
            '200': {
              description: '国地域コンテキストレポート',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(CountryContextReportSchema),
                },
              },
            },
          },
        },
      },
      '/intelligence/context/{contextId}/evidence': {
        get: {
          summary: '根拠原文・構造化データのページ取得',
          parameters: [
            { name: 'contextId', in: 'path', required: true, schema: { type: 'string' }, description: 'コンテキストID' },
            { name: 'ids', in: 'query', required: false, schema: { type: 'string' }, description: '根拠IDのカンマ区切り (MCP の evidenceIds に当たる。省略時はページ走査)' },
            { name: 'cursor', in: 'query', required: false, schema: { type: 'string' }, description: '次ページカーソル' },
            { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 100, default: 40 }, description: '取得件数 (1〜100, デフォルト: 40)' },
          ],
          responses: {
            '200': {
              description: '根拠詳細ページ',
              content: {
                'application/json': {
                  schema: zodToOpenApiSchema(EvidencePageSchema),
                },
              },
            },
          },
        },
      },
    },
  };
  const paths = doc.paths as Record<string, any>;
  // GETも共有入力スキーマから型・既定値・enum・説明を取得する。
  // パスパラメーターのrequiredなど、GET固有の指定は保持する。
  const trackingGetSchema = z.object({
    number: TrackingRequestSchema.shape.trackingNumber,
    carrier: TrackingRequestSchema.shape.carrier,
    noCache: TrackingRequestSchema.shape.noCache,
  });
  const getInputSchemas: Record<string, z.ZodTypeAny> = {
    '/weather': WeatherRequestSchema,
    '/weather/{city}': WeatherRequestSchema,
    '/traffic/road': RoadTrafficRequestSchema,
    '/traffic/road/{pref}': RoadTrafficRequestSchema,
    '/gov/diet-minutes': DietMinutesSearchRequestSchema,
    '/geo/elevation': ElevationRequestSchema,
    '/geo/poi': PoiSearchRequestSchema,
    '/geo/postal-code': PostalCodeRequestSchema,
    '/geo/address/normalize': NormalizeAddressRequestSchema,
    '/geo/reverse': ReverseGeocodeRequestSchema,
    '/traffic/flight': FlightStatusRequestSchema,
    '/traffic/flight/{airport}': FlightStatusRequestSchema,
    '/tracking/{carrier}/{number}': trackingGetSchema,
    '/tracking/{number}': trackingGetSchema,
  };
  for (const [path, input] of Object.entries(getInputSchemas)) {
    const properties = zodToOpenApiSchema(input).properties;
    for (const parameter of paths[path].get.parameters) {
      parameter.schema = properties[parameter.name];
      parameter.description = parameter.schema.description;
    }
  }
  // 同一ハンドラの別名パス。実体と同一定義を参照させる（重複メンテ防止）。
  paths['/realtime'] = paths['/search/realtime'];
  paths['/search/deep'] = paths['/search'];
  paths['/search/integrated'] = paths['/search'];
  paths['/deep-search'] = paths['/search'];
  // 歌詞は SORA_MODULES に名前を挙げたときだけ公開する（自己責任の機能。既定では仕様書にも出さない）
  if (isModuleActive('lyrics')) {
    paths['/lyrics'] = {
      post: {
        summary: '歌手・曲名から歌詞全文を取得 (自己責任・個人利用。LRCLIB、無ければ AWA、TuneCore Japan の LinkCore の順)',
        requestBody: { content: { 'application/json': { schema: zodToOpenApiSchema(LyricsRequestSchema) } } },
        responses: {
          '200': {
            description: '歌詞の取得結果 (見つからない場合も 200 で found: false と reason を返す)',
            content: { 'application/json': { schema: zodToOpenApiSchema(LyricsResultSchema) } },
          },
        },
      },
    };
  }
  // 楽曲認識は SORA_MODULES に名前を挙げたときだけ公開する（Shazam の iPhone アプリと同じ窓口を使うため）
  if (isModuleActive('shazam')) {
    paths['/music/recognize'] = {
      post: {
        summary: '音声・動画ファイルの音から曲を特定し、iTunes の曲とつなぐ (Shazam。SORA_MODULES に shazam を挙げたときだけ)',
        requestBody: {
          content: {
            'application/json': { schema: zodToOpenApiSchema(SongRecognitionRequestSchema) },
            'multipart/form-data': {
              schema: {
                type: 'object',
                required: ['file'],
                properties: {
                  file: { type: 'string', format: 'binary', description: '音声・動画ファイル（10 MB まで）' },
                  offsetSec: { type: 'integer', minimum: 0, description: '聞き始める位置（秒）' },
                  country: { type: 'string', description: 'iTunes の国コード (デフォルト: "jp")' },
                  noCache: { type: 'boolean', description: 'キャッシュをバイパスするか' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: '曲の特定の結果 (特定できない場合も 200 で found: false と reason を返す)',
            content: { 'application/json': { schema: zodToOpenApiSchema(SongRecognitionResultSchema) } },
          },
        },
      },
    };
    paths['/music/recognize/signature'] = {
      post: {
        summary: '作り済みの音の指紋（16 kHz・モノラルの音から作った SigX）で曲を特定し、iTunes の曲とつなぐ (Shazam。SORA_MODULES に shazam を挙げたときだけ。REST だけ・キャッシュしない)',
        requestBody: {
          content: { 'application/json': { schema: zodToOpenApiSchema(SongRecognitionSignatureRequestSchema) } },
        },
        responses: {
          '200': {
            description: '曲の特定の結果 (/music/recognize と同じ形。attempts は 1 件、audio は無い。特定できない場合も 200 で found: false と reason を返す)',
            content: { 'application/json': { schema: zodToOpenApiSchema(SongRecognitionResultSchema) } },
          },
        },
      },
    };
  }
  // HTS の版の保存は SORA_MODULES に名前を挙げたときだけ公開する（1 日 1 回 USITC から全件を取る常駐の処理を伴うため）
  if (isModuleActive('hts-archive')) {
    const release = {
      type: 'object',
      properties: {
        id: { type: 'string', description: '保存した版の名前。ふつうは版の名前、同じ名前で中身が違えば取得の時刻（UTC）付き（例 2026HTSRev22-20261112T0412Z）' },
        release: { type: 'string', description: '取得したときに USITC の版の一覧で current だった版の名前' },
        title: { type: 'string' },
        description: { type: 'string' },
        date: { type: 'string', description: '版の一覧の date（MM/DD/YYYY）' },
        fetchedAt: { type: 'string', format: 'date-time' },
        sha256: { type: 'string', description: 'records をキーを並べ替え空白を入れない JSON にした SHA-256。同じなら中身が同じ' },
        rowCount: { type: 'integer' },
        bytes: { type: 'integer', description: '保存した gzip の大きさ' },
      },
    };
    paths['/trade/hts/releases'] = {
      get: {
        summary: '保存した HTS の版の一覧 (新しい順。SORA_MODULES に hts-archive を挙げたときだけ)',
        responses: {
          '200': {
            description: '保存した版と、最後に確かめた時刻・最後の失敗',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    checkedAt: { type: 'string', nullable: true },
                    lastError: { type: 'string', nullable: true },
                    releases: { type: 'array', items: release },
                  },
                },
              },
            },
          },
        },
      },
    };
    paths['/trade/hts/releases/{id}'] = {
      get: {
        summary: '保存した HTS の版の全件 ({id, release, title, description, date, fetchedAt, records}。records は USITC の exportList の応答のまま。Accept-Encoding に gzip があれば gzip のまま返す。SORA_MODULES に hts-archive を挙げたときだけ)',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', pattern: '^[0-9A-Za-z_-]{1,80}$' }, description: '一覧の id' }],
        responses: {
          '200': { description: '版の全件の JSON' },
          '400': { description: 'id の形が違う' },
          '404': { description: '保存されていない版、またはモジュールが無効' },
        },
      },
    };
  }
  return finalizeOpenApi(doc);
}
