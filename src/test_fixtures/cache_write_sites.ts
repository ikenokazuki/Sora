/**
 * 共有のキャッシュへの書き込みの場所を、型検査器（ast_calls.ts）で数える（v5 の前の 6 回目の再監査 C CHECK-B・F F6-7）。
 * src/cache_scope_coverage.test.ts（どの場所も 2 つの失敗のキャッシュの検査のどちらかの範囲に入る）と、
 * src/cache_failure_sweep.test.ts（検索・取得・メディアの範囲の場所は、どれも駆動に結び付く）が使う。
 *
 * 数えるもの:
 * - 書き込みの関数（CACHE_WRITERS）の呼び出し。別名・名前空間の import・出し直し・x['f']・f<T>(…)・.call/.apply・{ save: f } の欄を通しても数える（ast_calls の references）。
 *   関数が値として外へ出た場所（引数に渡す・返す・別名に入れる）は how が 'value'・'bind' の場所として返す（その先の呼び出しは、別名ならたどる）。
 * - キーを引数で受け取る包み（キーの引数が、囲む関数の引数そのもの）は、包みでなく、包みを呼ぶ場所（ほかのファイルからも。包みの包みもたどる）。
 *   呼ぶ場所を 1 つも見つけられない包み・メソッドや欄の包み（型の注釈を通した呼び出しは、たどれない）は、包みそのものも場所にする。
 * - モジュールの最上位の置き場（Map・Set・配列・オブジェクト・let など。ast_calls の moduleStores）への書き込み。キャッシュでない置き場は
 *   STORES_NOT_CACHE に、理由をつけて 1 つずつ挙げる（挙げたものが無くなったら、cache_scope_coverage が落ちる）。
 *   消す・空にする書き込み（delete・clear）は数えない。キーが引数そのものの set は、上と同じく包みとして呼ぶ場所をたどる。
 */
import { relative } from 'node:path';
import ts from 'typescript';
import { enclosingName, project, REPO_ROOT, type Project, type Store, type Target } from './ast_calls.js';

/** 共有のキャッシュに書く関数（キーの引数の位置） */
export const CACHE_WRITERS: ReadonlyArray<{ file: string; name: string; key: number }> = [
  { file: 'src/cache.ts', name: 'setToCache', key: 0 },
  { file: 'src/security/tenant_cache.ts', name: 'setToTenantCache', key: 1 },
  { file: 'src/db.ts', name: 'dbSetCache', key: 0 },
];

const FLAG = '一度だけの知らせ・仕組みの導入の印（上流の答えを持たない）';
const COUNTER = '数え（上流の答えを持たない）';
const PROCESS = 'プロセス・接続・外への出口の管理（上流の答えを持たない）';
const MEMO = '同じ入力（Sora の側の値・オブジェクト）からの計算の覚え（上流の答えでない）';
const LOADED = '取り込んだデータ（作れた・確かめられたものだけを置く。失敗は lastError・retryAt などで、時間をおいて作り直し、答えとして置かない）';
const TEST_HOOK = '試験の差し替え口（本番では書かない）';
const CONSTANT = '定数（関数に渡す・返すだけ。書き換えない）';

/** キャッシュでない、モジュールの最上位の置き場（「ファイル 名前」→ 理由） */
export const STORES_NOT_CACHE: Record<string, string> = {
  'src/auth.ts warnedNoKeyMode': FLAG,
  'src/auth.ts loggedAuthUnavailable': FLAG,
  'src/browser_cdp_transport.ts largeReplies': 'CDP の応答の大きさの測りの印（応答の中身は持たない）',
  'src/browser_engine.ts cachedChromiumMajorVersion': '手元の Chromium の版（--version の出力。上流の答えでない）',
  'src/browser_engine.ts warnedLaunchMessages': FLAG,
  'src/browser_stealth.ts mainDocuments': 'ページごとの、主のフレームで最後に確定した文書の ID（CDP の loaderId。ページが無くなれば消える WeakMap。上流の答えでない）',
  'src/cache.ts memoryCache': '共有のキャッシュそのもの（書き込むのは setToCache。CACHE_WRITERS で呼ぶ場所を数える）',
  'src/cache.ts memoryBytes': COUNTER,
  'src/cache.ts cacheHits': COUNTER,
  'src/cache.ts cacheMisses': COUNTER,
  'src/cache.ts inFlightRequests': '取得をまとめる間の Promise（終われば消す。結果は持ち続けない）',
  'src/child_runner.ts liveChildren': PROCESS,
  'src/child_runner.ts exitHookInstalled': FLAG,
  'src/child_uid.ts warned': FLAG,
  'src/compiled_main.ts children': CONSTANT,
  'src/db.ts dbInstance': 'DB の接続（書き込むのは dbSetCache など。CACHE_WRITERS で呼ぶ場所を数える）',
  'src/db.ts openHookForTest': '試験だけが置く、DB を開いたときの処理（ウォッチの書き込みの順番の TRIGGER。結果を覚えない）',
  'src/browser_cdp_transport.ts cdpBufferStats': 'CDP のパイプが溜めた量の最大の記録（試験が読む統計。結果を覚えない）',
  'src/extractor/hierarchical_bm25.ts idfMemo': MEMO,
  'src/extractor/hierarchical_bm25.ts avgLenMemo': MEMO,
  'src/extractor/hierarchical_bm25.ts headingIdfMemo': MEMO,
  'src/html_convert.ts warnedInline': FLAG,
  'src/html_convert.ts rssWatchable': '/proc を読めるかの印（上流の答えを持たない）',
  'src/html_parser.ts conversionHooks': TEST_HOOK,
  'src/html_parser.ts turndownTableBudgets': MEMO,
  'src/http_fetcher.ts wreqModulePromise': '取得の部品（wreq-js）の読み込み（上流の答えを持たない）',
  'src/http_fetcher.ts domainLastAccess': '宛先ごとの間隔の記録（時刻だけ）',
  'src/http_fetcher.ts nativeProfiles': '手元の部品が送れる指紋の一覧（上流の答えでない）',
  'src/http_fetcher.ts effectiveMaxChromeProfile': '手元の部品が送れる指紋の版（上流の答えでない）',
  'src/http_fetcher.ts httpSessionPool': PROCESS,
  'src/http_fetcher.ts httpSessionCreating': PROCESS,
  'src/index.ts isShuttingDown': FLAG,
  'src/index.ts shutdownHandlersInstalled': FLAG,
  'src/mcp.ts TOOL_CATALOGS': 'MCP のサーバーごとのツールの一覧（上流の答えを持たない）',
  'src/mcp/registry.ts SHARED_ACTIVATED_TOOLS': 'MCP の有効にしたツールの名前（上流の答えを持たない）',
  'src/mcp/registry.ts SERVER_TENANTS': 'MCP のサーバーと利用者の結び付き（上流の答えを持たない）',
  'src/mcp/registry.ts SHARED_INPUTS': 'ツールの引数の型の使い回し（Sora の側の値。上流の答えでない）',
  'src/mcp/resources.ts texts': 'スキルの本文（同梱のファイル）を 1 回だけ読む覚え（上流の答えでない）',
  'src/net/egress.ts warned': FLAG,
  'src/net/egress.ts starting': PROCESS,
  'src/net/egress.ts running': PROCESS,
  'src/net/egress.ts slotListeners': PROCESS,
  'src/net/egress.ts slotOwners': PROCESS,
  'src/net/egress_fetch.ts installed': FLAG,
  'src/net/precheck.ts dnsValidationCache': '宛先の検査に通った名前解決の結果だけを短く覚える（解決の失敗は置かない。SSRF の検査の部品で、答えの中身ではない）',
  'src/pdf.ts warnedInline': FLAG,
  'src/pdf.ts rssWatchable': '/proc を読めるかの印（上流の答えを持たない）',
  'src/scraper.ts botUpgradeCount': COUNTER,
  'src/scraper.ts botRetryCount': COUNTER,
  'src/scraper.ts MAP_CUT_REASONS': CONSTANT,
  'src/search_web_formats.ts busyDegraded': '断られた応答のオブジェクトの印（WeakSet。応答と一緒に消え、キャッシュに入れないために使う）',
  'src/security/api_keys.ts watched': 'API キーのファイルの監視（上流の答えを持たない）',
  'src/security/fair_queue.ts UNBOUNDED': CONSTANT,
  'src/security/limits.ts strictWithProcessMax': MEMO,
  'src/security/metrics.ts counters': COUNTER,
  'src/security/quota.ts enabled': FLAG,
  'src/services/address_context.ts singleton': '住所の部品（手元のデータ）の 1 つの実体（上流の答えでない）',
  'src/services/address_normalize.ts NOT_FOUND': CONSTANT,
  'src/services/address_postal.ts linkCaches': MEMO,
  'src/services/cbp_cross.ts searchForTest': TEST_HOOK,
  'src/services/cross_index.ts current': LOADED,
  'src/services/cross_index.ts loading': LOADED,
  'src/services/cross_index.ts lastError': LOADED,
  'src/services/cross_index.ts retryAt': LOADED,
  'src/services/health.ts probeCache': '/health の疎通の確認の結果を短く覚える（失敗も、その時の疎通の状態として返す。答えの中身ではない）',
  'src/services/hts_data.ts current': LOADED,
  'src/services/hts_data.ts loading': LOADED,
  'src/services/hts_data.ts loadingFor': LOADED,
  'src/services/hts_data.ts refreshing': LOADED,
  'src/services/hts_data.ts nextRefreshAllowedAt': LOADED,
  'src/services/hts_model.ts slots': `${LOADED}。コア・国の小包ごとに、用意の途中・用意できた分類器・失敗と取り直しの時刻を持つ`,
  'src/services/hts_model.ts override': TEST_HOOK,
  'src/services/hts_model.ts shaOverride': TEST_HOOK,
  'src/services/hts_model.ts slotsOverride': TEST_HOOK,
  'src/services/hts_model.ts zeibanBinOverride': TEST_HOOK,
  'src/services/hts_model.ts tmpSeq': '一時ファイルの名前の通し番号（上流の答えを持たない）',
  'src/services/social/weibo.ts WEIBO_PWA_HEADERS': CONSTANT,
  'src/services/trade.ts REESES_LAW_REGULATION': CONSTANT,
  'src/services/trade.ts CPSIA_CHILDREN_GENERAL_REGULATION': CONSTANT,
  'src/services/yahoo.ts yahooBreakerTrippedAt': 'ブレーカーを開いた時刻（上流の答えを持たない）',
  'src/types.ts INTEGRATED_SEARCH_INPUT_SHAPE': CONSTANT,
  'src/types.ts SEARCH_WEB_INPUT_SHAPE': CONSTANT,
  'src/types.ts TRANSIT_ROUTE_INPUT_SHAPE': CONSTANT,
};

export interface CacheWriteSite {
  file: string;
  /** 囲む関数の名前（ast_calls の enclosingName） */
  owner: string;
  /** `${file} ${owner}` */
  at: string;
  /** 'call'・'alias-call'・'call-apply'・'new'・'value'・'bind'・'wrapper'（呼ぶ場所をたどれない包みそのもの）・'store:<how>' */
  how: string;
  /** どの書き込みの関数・置き場から来たか（包みをたどったなら、その名前も） */
  via: string;
  line: number;
  text: string;
}

/** 囲む関数（名前の無いコールバックは外へ。宣言の節と、その名前） */
function enclosingFunction(node: ts.Node): ts.SignatureDeclaration | undefined {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) if (ts.isFunctionLike(p)) return p;
  return undefined;
}
/** 関数の、記号になる宣言（関数・メソッド・名前のある変数か欄に入れた無名関数） */
function declarationOf(fn: ts.SignatureDeclaration): ts.Declaration | undefined {
  if ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) && fn.name) return fn;
  const p = fn.parent;
  if ((ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && ts.isIdentifier(p.name)) return p;
  return undefined;
}
/** 式 key が、node を囲む関数の引数そのものなら、その関数と引数の位置 */
function keyParameter(p: Project, node: ts.Node, key: ts.Expression | undefined): { fn: ts.SignatureDeclaration; index: number } | undefined {
  if (!key) return undefined;
  while (ts.isParenthesizedExpression(key) || ts.isAsExpression(key) || ts.isNonNullExpression(key)) key = key.expression;
  if (!ts.isIdentifier(key)) return undefined;
  const fn = enclosingFunction(node);
  const decl = p.checker.getSymbolAtLocation(key)?.valueDeclaration;
  if (!fn || !decl || !ts.isParameter(decl) || decl.parent !== fn) return undefined;
  return { fn, index: fn.parameters.indexOf(decl) };
}
/** 呼び出しの、書き込みの関数への引数（i 番目）。.call は 1 つずらす。.apply・タグつきテンプレートは undefined */
function argument(node: ts.Node, kind: string, i: number): ts.Expression | undefined {
  if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return undefined;
  if (kind === 'call-apply') {
    const callee = node.expression;
    const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression) ? callee.argumentExpression.text : '';
    return name === 'call' ? node.arguments?.[i + 1] : undefined;
  }
  return node.arguments?.[i];
}

let memo: CacheWriteSite[] | undefined;
let storesMemo: Store[] | undefined;
/** src の全部のファイルの、モジュールの最上位の置き場（プロセスで 1 回だけ数える） */
function stores(): Store[] {
  const p = project();
  return (storesMemo ??= p.moduleStores(p.files));
}

/** src の中（試験・試験の部品を除く）の、共有のキャッシュへの書き込みの場所。プロセスで 1 回だけ数える */
export function cacheWriteSites(): CacheWriteSite[] {
  if (memo) return memo;
  const p = project();
  const sites: CacheWriteSite[] = [];
  const add = (node: ts.Node, how: string, via: string) => {
    const sf = node.getSourceFile();
    const file = relative(REPO_ROOT, sf.fileName);
    const owner = enclosingName(node);
    sites.push({ file, owner, at: `${file} ${owner}`, how, via, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, text: node.getText(sf).replace(/\s+/g, ' ').slice(0, 120) });
  };
  // 書き込みの関数そのものの中（setToTenantCache の中の setToCache・setToCache の中の dbSetCache）は数えない（呼ぶ場所を、その関数として数える）
  const writerBodies = new Set<ts.Node>(CACHE_WRITERS.map((w) => p.program.getSourceFile(`${REPO_ROOT}/${w.file}`)?.statements
    .find((st) => ts.isFunctionDeclaration(st) && st.name?.text === w.name)).filter((d): d is ts.Statement => !!d));
  const seenWrappers = new Set<ts.Node>();
  /** キーを引数 index で受け取る包み fn の、呼ぶ場所をたどる */
  const followWrapper = (fn: ts.SignatureDeclaration, index: number, via: string, at: ts.Node) => {
    const decl = declarationOf(fn);
    if (!decl) return add(at, 'wrapper', via); // 名前の無いコールバック: たどれないので、その場所にする
    if (seenWrappers.has(decl)) return;
    seenWrappers.add(decl);
    const name = ts.getNameOfDeclaration(decl)?.getText() ?? '?';
    const before = sites.length;
    visit({ declaration: decl }, index, `${name} ← ${via}`);
    // 呼ぶ場所が見つからない包み、型の注釈を通して呼ばれうるメソッド・欄の包みは、包みそのものも場所にする（場所の名前は包みの名前）
    if (sites.length === before || (!ts.isFunctionDeclaration(decl) && !ts.isVariableDeclaration(decl))) add((fn as ts.FunctionLikeDeclaration).body ?? fn, 'wrapper', via);
  };
  const visit = (target: Target, keyIndex: number, via: string) => {
    for (const s of p.references(target)) {
      const fn = enclosingFunction(s.node);
      if (fn && writerBodies.has(fn)) continue;
      if (s.kind === 'value' || s.kind === 'bind') {
        add(s.node, s.kind, via);
        continue;
      }
      const wrapper = keyParameter(p, s.node, argument(s.node, s.kind, keyIndex));
      if (wrapper) followWrapper(wrapper.fn, wrapper.index, via, s.node);
      else add(s.node, s.kind, via);
    }
  };
  for (const w of CACHE_WRITERS) visit({ file: w.file, name: w.name }, w.key, w.name);
  for (const store of stores()) {
    if (`${store.file} ${store.name}` in STORES_NOT_CACHE) continue;
    for (const w of store.writes) {
      const base = w.how.split(' ')[0] as string;
      if (base === 'delete' || base === 'clear') continue;
      const via = `${store.file} ${store.name}`;
      const key = base === 'set' && ts.isCallExpression(w.node) ? w.node.arguments[0]
        : base === 'assign-member' && ts.isBinaryExpression(w.node) && ts.isElementAccessExpression(w.node.left) ? w.node.left.argumentExpression : undefined;
      const wrapper = keyParameter(p, w.node, key);
      if (wrapper) followWrapper(wrapper.fn, wrapper.index, via, w.node);
      else add(w.node, `store:${w.how}`, via);
    }
  }
  const unique = new Set<string>();
  memo = sites.filter((s) => !unique.has(`${s.at}|${s.line}|${s.how}`) && unique.add(`${s.at}|${s.line}|${s.how}`)).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return memo;
}

/** モジュールの最上位の置き場（「ファイル 名前」）の全部（STORES_NOT_CACHE の項目が今もあるかを確かめる） */
export function moduleStoreKeys(): string[] {
  return stores().map((s) => `${s.file} ${s.name}`);
}
