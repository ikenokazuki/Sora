import { expect, test } from 'bun:test';
import { relative } from 'node:path';
import ts from 'typescript';
import { enclosingName, type Project, project, REPO_ROOT } from './test_fixtures/ast_calls.js';

/**
 * 外への取得・Sora の枠を囲む catch が、Sora の側の混み合い（ResourceBusyError）を握りつぶす・別の失敗に包むのを防ぐ検査（v5 の前の 4〜6 回目の再監査）。
 * 「混み合いに届く呼び出し」は、型検査器でファイルをまたいでたどる（ast_calls のプログラム）: 混み合いの例外（ResourceBusyError と、その子のクラス）を作る関数・
 * 大域の fetch（globalThis.fetch・別名・.call/.apply/.bind も）・Response を返す関数の型の引数や欄（注入された取得）・`typeof f` の型の欄（f の本体）を起点に、
 * それを呼ぶ関数（クラスの欄の関数・別名・変数に入れた関数も）を全部たどる。
 * その呼び出しを囲む try の catch と、その呼び出しに付けた .catch(f)・.then(_, f)（変数に入れた Promise にも）は、次のどれかであること:
 * - 混み合いの部品（GUARD_HELPERS。宣言の場所で見る）を呼ぶ
 * - 受けた例外をそのまま投げ直す（最初の文が `throw e`。または、最後の文が `throw e` で、return も、catch の外へ出る continue・break も無い）
 * - 最初の文が `if (!(e instanceof X)) throw e` で、X が ResourceBusyError と無関係のクラス（祖先・同じ・子のクラスは、混み合いを握りうる）
 * - `if (… y instanceof ResourceBusyError …)` の枝が、y（か e）を投げる（印を付けるだけ・記録するだけ・三項演算子で値にするのは、扱ったことにならない）
 * - 下の ALLOWED にある（見直して、設計どおりと決めた catch。catch ごとに、囲む関数 at・守る呼び出しの書き出し call・catch の中の字 anchor で、1 か所だけを指す）
 * 新しい catch で落ちたら、まず `if (err instanceof ResourceBusyError) throw err;` を足す。結果の中で知らせる設計なら、
 * RELEASE_NOTES.md の例外の一覧（「結果の中で知らせる次の経路」）にも書いてから ALLOWED に足す。
 * 見ないもの（振る舞いの総当たり busy_sweep.test.ts が見る）: interface のメソッドを通る呼び出し（実装の側の取得）、ライブラリが呼び返す関数、
 * Promise.allSettled、モジュールの変数に入れた Promise の .catch（初期化の無い let）。
 */

/** 混み合いを扱う部品（投げ直す・429 にする・印を付けて呼んだ側へ知らせる）。ファイル → 関数の名前。同じ名前の別の関数は数えない */
const GUARD_HELPERS: Record<string, readonly string[]> = {
  // failureResponse は、先に busyResponse を返す（混み合いは 429。断った宛先・時間切れは 403・408）
  'src/routes/utils.ts': ['busyResponse', 'busyEventFields', 'failureResponse'],
  'src/services/country_intel/provider_http.ts': ['rethrowIfBusy'],
  'src/services/yahoo.ts': ['rethrowBusy'],
  'src/services/social/index.ts': ['noteBusy'],
  // 住所: 構築を断られたデータの ID と文を、答えの unavailable に記録する（RELEASE_NOTES の住所データの構築の順番の項）
  'src/services/address_gaps.ts': ['Gaps.absorb'],
};

/**
 * 見直して、設計どおりと決めた catch。at は「ファイル 囲む関数の名前」、call は守る呼び出し（try の中の、混み合いに届く呼び出しのどれか。
 * .catch なら、それを付けた呼び出し）の字の書き出し、anchor は catch の中の字の一部（コメントを含む。空白は 1 つに詰めて比べる）。
 * 3 つとも合う catch が 1 か所だけであること。当たらない・2 か所以上に当たる行は落ちる。中身の無い catch は、理由のコメントを書いて、それを anchor にする
 */
const ALLOWED: Array<{ at: string; call: string; anchor: string; why: string }> = [
  // 起動・裏の処理・別プロセス（呼んだ利用者がいない）
  { at: 'src/browser_startup.ts verifyStrictBrowser', call: 'deps.getBrowser(', anchor: "status: 'failed'", why: 'strict の起動時の確かめ（呼んだ利用者がいない）。失敗は起動の失敗として返す' },
  { at: 'src/browser_startup.ts verifyStrictConvert', call: 'convert(', anchor: 'ChildDropError', why: '同上（ページの変換の別プロセスの確かめ）' },
  { at: 'src/browser_startup.ts verifyStrictPdf', call: 'parse(startupProbePdf()', anchor: 'PdfDropError', why: '同上（PDF の解析の別プロセスの確かめ）' },
  { at: 'src/index.ts startServer', call: 'startAddressPreload()', anchor: 'preload failed to start', why: '起動時に始める住所データの事前取得（呼んだ利用者がいない）' },
  { at: 'src/compiled_main.ts (top)', call: 'start(process.argv', anchor: 'process.exit(1)', why: '実行ファイルの入口（本体・子の起動の失敗は、終了コード 1 で終える。呼んだ利用者がいない）' },
  { at: 'src/index.ts startServer', call: 'startHtsArchive()', anchor: 'HtsArchive] failed to start', why: '起動時に始める HTS の版の保存（呼んだ利用者がいない）' },
  { at: 'src/stdio.ts (top)', call: 'main()', anchor: 'Stdio fatal error', why: 'stdio の起動の失敗。プロセスを終える' },
  { at: 'src/services/address_build_main.ts runChild', call: 'runBuildJob(', anchor: 'AddressHttpError', why: '住所データの構築の別プロセスの入口（Sora の枠・予算の混み合いは、このプロセスでは出ない）' },
  { at: 'src/services/address_http.ts request', call: 'fetchFn(url', anchor: 'lastError = new AddressHttpError', why: '住所データの構築は別プロセス（address_build_main.ts）で動き、Sora の混み合いの例外は出ない' },
  { at: 'src/services/address_http.ts resolveLink', call: 'fetchText(page', anchor: '既知の直 URL に落とす', why: '同上（住所データの構築の別プロセス）' },
  { at: 'src/services/address_preload.ts build', call: 'data.request(job)', anchor: 'state.failed += 1', why: 'システムの事前取得（SORA_ADDRESS_PRELOAD。上限・予算に数えず、断られない）' },
  { at: 'src/services/address_preload.ts runPreloadAsSystem', call: 'build(job)', anchor: "halt('errors'", why: '同上' },
  { at: 'src/services/address_preload.ts startAddressPreload', call: '(async () =>', anchor: 'preload failed', why: '同上（起動時に裏で始める）' },
  { at: 'src/services/cross_index.ts searchCrossIndex', call: 'ensureCrossIndex()', anchor: '() => {}', why: '待つ人のいない裏の用意。混み合いは ensureCrossIndex が覚えないので、次の呼び出しで取り直す' },
  { at: 'src/services/cbp_cross.ts lookupCrossRulings', call: '(searchForTest ?? searchCrossIndex)(', anchor: "status: 'unavailable'", why: '手元の索引の検索。索引の用意は待たない裏の処理（searchCrossIndex は待たずに undefined を返す）で、混み合いはここへ来ない' },
  { at: 'src/services/hts_archive.ts run', call: 'checkHtsRelease()', anchor: 'check failed', why: '起動時と 24 時間ごとの裏の確認（呼び出した利用者がいない）。失敗は lastError に残す' },
  { at: 'src/services/hts_archive.ts runCheck', call: 'get(HTS_EXPORT_URL', anchor: 'index.lastError =', why: '同上（HTS の版の保存の裏の確認）' },
  { at: 'src/services/hts_data.ts refreshInBackground', call: 'buildNew(dir)', anchor: '全員の更新を 1 時間遅らせない', why: '古くなった関税率表の裏の更新（待つ人がいない。今の表で答える）。混み合いは覚えず、次の呼び出しで取り直す' },
  { at: 'src/services/health.ts probeEndpoint', call: 'fetch(url', anchor: "status: 'error'", why: '外部の疎通の確認。失敗は status: error として返す（結果のデータではない）' },
  { at: 'src/services/health.ts sendAdminAlert', call: 'sendWebhookNotification(', anchor: 'Failed to send admin alert', why: '運用者への通知（呼んだ利用者がいない）' },
  { at: 'src/net/egress_fetch.ts throughGateway', call: 'original(input', anchor: 'busyRefused() ? egressBusyError() : error', why: '外への接続の門番そのもの（門番が断った接続を egressBusyError に変えて投げる）' },
  { at: 'src/enrichment.ts deliverWebhook', call: 'fetch(webhookUrl', anchor: 'Error sending webhook', why: 'Webhook の送信の失敗は webhookSent: false で知らせる（結果は送る前に保存済み）' },
  // 結果の中で知らせる経路（RELEASE_NOTES の例外の一覧）
  { at: 'src/scraper.ts scrapeTask', call: 'fetchWithSafeRedirects(', anchor: 'RESPONSE_TOO_LARGE', why: '大きすぎる動画・音声のファイル（RESPONSE_TOO_LARGE）のほかは投げ直す' },
  { at: 'src/scraper.ts crawlSiteUrlCore', call: 'scrapeUrl({ url: item.url', anchor: 'return { item, error }', why: '`/crawl`・`/crawl/stream` の起点以外のページは warnings と errors（混み合いには errorCode・retryAfterSec）で知らせる（RELEASE_NOTES の例外）' },
  { at: 'src/scraper.ts integratedSearchTracked', call: 'scrapeTracked({ url: itemUrl', anchor: 'scrapeError: errorMessage(e)', why: 'search_deep の結果のページは、その項目の scrapeError。scrapeTracked が混み合いを覚え、応答を共有のキャッシュに入れない（RELEASE_NOTES の例外）' },
  { at: 'src/scraper.ts integratedSearchTracked', call: 'scrapeTracked({ url: item.url', anchor: '() => null', why: '動画のページの読み取りの失敗。その動画を除き、degraded に videos を付ける。混み合いは scrapeTracked が覚え、応答を共有のキャッシュに入れない' },
  { at: 'src/scraper.ts integratedSearchTracked', call: 'searchYahooVideo(', anchor: 'busyHit', why: 'search_deep の X の検索・公式アカウント・動画の検索は、動画の検索を断られたら動画なしの結果に degraded の videos を付ける（busyHit で共有のキャッシュに入れない。RELEASE_NOTES の例外）' },
  { at: 'src/scraper.ts integratedSearchTracked', call: 'searchYahooRealtime({ query', anchor: 'X なしの結果にして握るが', why: 'search_deep の X の検索・公式アカウント・動画の検索は、X の検索を断られたら X なしの結果に degraded の realtime を付ける（RELEASE_NOTES の例外）' },
  { at: 'src/scraper.ts integratedSearchTracked', call: 'findOfficialXHandle(', anchor: '公式の探索の断りは', why: 'search_deep の X の検索・公式アカウント・動画の検索は、公式アカウントの探索を断られたら degraded の realtime で知らせる（RELEASE_NOTES の例外）' },
  { at: 'src/scraper.ts integratedSearchTracked', call: 'scrapeTracked({ url: spareUrl', anchor: '補充の 1 件の失敗', why: '結果のページの補い（search_deep）は、補充を断られたら degraded の web で知らせる（RELEASE_NOTES の例外）' },
  { at: 'src/scraper.ts integratedSearchTracked', call: 'scrapeTracked({ url: spareUrl', anchor: '補充失敗時は初回結果をそのまま返す', why: '同上（補充の全体）' },
  { at: 'src/scraper.ts integratedSearchTracked', call: 'scrapeTracked({ url: spareUrl', anchor: '追加取得の 1 件の失敗', why: '結果のページの補い（search_deep）は、追加取得（adaptiveScrape）を断られたら degraded の web で知らせる（RELEASE_NOTES の例外）' },
  { at: 'src/scraper.ts integratedSearchTracked', call: 'scrapeTracked({ url: spareUrl', anchor: '追加取得の失敗。それまでの結果を返す', why: '同上（追加取得の全体）' },
  { at: 'src/scraper.ts fetchOfficialPosts', call: 'searchYahooRealtime({ accountId', anchor: '公式なしの結果にして握るが', why: 'search_deep の X の検索・公式アカウント・動画の検索は、公式アカウントの投稿の取得を断られたら degraded の realtime で知らせる（RELEASE_NOTES の例外）' },
  { at: 'src/search_web_formats.ts searchWebWithFormats', call: 'deps.scrapeUrl(', anchor: 'scrapeError:', why: '/search/web の formats（結果のページ）は、その項目の scrapeError。応答は busyDegraded でキャッシュしない（RELEASE_NOTES の例外）' },
  { at: 'src/services/gcc.ts readItemPage', call: 'scrapeUrl({ url: input.url', anchor: '商品ページを読めませんでした', why: 'GCC の商品ページ（url）は warnings で知らせる（RELEASE_NOTES の例外）' },
  { at: 'src/services/trade.ts checkProductCompliance', call: 'scrapeUrl({ url: options.url', anchor: 'pageUnread(', why: '総合判定・GCC の商品ページ（url。ここは総合判定の側）は warnings で知らせる（RELEASE_NOTES の例外）' },
  { at: 'src/services/watch.ts registerWatchTarget', call: 'checkWatchTarget(', anchor: 'Initial fetch for watch target', why: '/watch/register は、初めの取得の失敗を initialError（WATCH_INITIAL_FETCH_FAILED）で知らせる（RELEASE_NOTES の例外）' },
  { at: 'src/services/country_intel/providers/feeds.ts run', call: 'fetchProviderResponse(entry.url', anchor: 'outcomes[index] =', why: '配信ごとに集め、あとで rethrowIfBusy で投げ直す' },
  // 住所: 断られたデータの ID と文を、答えの unavailable に記録する（RELEASE_NOTES の住所データの構築の順番の項）
  { at: 'src/services/address_normalize.ts normalize', call: 'this.cityOfPostalCode(', anchor: 'notes.unavailable =', why: '郵便番号から市区町村を決めるための郵便番号データの断りは、unavailable に記録して答える（ちょうど AddressBusyError だけを握る、設計どおりの形）' },
  { at: 'src/services/address_normalize.ts supplementFromMlit', call: 'this.data.mlit(', anchor: 'notes.unavailable =', why: '街区レベル位置参照の補いの断りは、unavailable に記録して ABR だけで答える' },
  { at: 'src/services/address_normalize.ts fillParcelPointFromMlit', call: 'this.data.mlit(', anchor: 'notes.unavailable =', why: '地番に付ける街区の点の断りは、unavailable に記録して町字の代表点で答える' },
  { at: 'src/services/address_postal.ts lookupZip', call: 'cityLinks(', anchor: 'note(error)', why: '郵便番号の候補の市区町村の断りは、note が unavailable に記録する（市区町村の代表点で答える）' },
  { at: 'src/services/address_normalize.ts withJapaneseTown', call: 'this.data.ensure(', anchor: 'return null', why: 'ここへ来るのは、直前の run(level) が市区町村のデータを揃えたとき（断られたら notes に記録して来ない）。できあがった成果物の読み取りは断られない' },
  { at: 'src/services/address_normalize.ts acquire', call: 'this.load()', anchor: 'this.current = null', why: '読み込みに失敗した世代の後始末だけ（loading そのものは呼び出し側に返し、断りはそのまま届く）' },
  { at: 'src/services/address_reverse.ts reverseGeocode', call: 'ctx.data.request({ kind: \'postal\' })', anchor: '() => undefined', why: '郵便番号のデータの先回りの依頼（待たない）。断りは、あとで使う zipsForAddress が gaps に記録する' },
  { at: 'src/services/address_local_geocoder.ts localGeocode', call: 'zipGeocode(', anchor: 'ローカルでは解決しない', why: '待たない座標解決（RELEASE_NOTES: 断られても失敗せず、ローカルでは解決しない扱いで進む）。Nominatim・国土地理院の経路が答える' },
  { at: 'src/services/geocoding.ts defaultLocal', call: 'localGeocode(', anchor: 'return null', why: '同上（住所モジュールの待たない座標解決の入口）' },
  { at: 'src/services/country_intel/report.ts researchCountryContext', call: 'verifySource(candidate)', anchor: 'verificationBusy ??= error', why: '出典の候補の確かめ（国の情報）は、断られたら limitations の source_verification_busy で知らせる（確かめていない候補は深掘りに使わない。RELEASE_NOTES の例外）' },
];

const squash = (text: string) => text.replace(/\s+/g, ' ');

interface Site { at: string; line: number; code: string; calls: string[] }

type FnNode = ts.FunctionLikeDeclaration;
const isFn = (n: ts.Node): n is FnNode => (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n)
  || ts.isConstructorDeclaration(n) || ts.isGetAccessor(n) || ts.isSetAccessor(n)) && !!n.body;
function unwrap(e: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e) || ts.isAwaitExpression(e)) e = e.expression;
  return e;
}

/** 取得・枠を囲んで、混み合いを扱わない catch の一覧（at・行・catch の中身の字・守る呼び出しの字） */
function unhandledCatches(p: Project): Site[] {
  const { program, checker } = p;
  const rel = (sf: ts.SourceFile) => relative(REPO_ROOT, sf.fileName);
  const resolveAlias = (s: ts.Symbol | undefined) => (s && s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s);
  const ours = (sf: ts.SourceFile) => !sf.isDeclarationFile && !sf.fileName.includes('/node_modules/') && sf.fileName.startsWith(`${REPO_ROOT}/src/`);
  const sources = program.getSourceFiles().filter(ours);
  const group = new Set(p.files);
  const fetchSymbol = checker.resolveName('fetch', undefined, ts.SymbolFlags.Value, false);
  const errorsFile = program.getSourceFile(`${REPO_ROOT}/src/errors.ts`);
  const busyBase = errorsFile && checker.getExportsOfModule(checker.getSymbolAtLocation(errorsFile)!).find((s) => s.name === 'ResourceBusyError');
  if (!busyBase) throw new Error('src/errors.ts の ResourceBusyError が見つからない');

  /** クラス（の記号）とその祖先の記号 */
  const chain = (s: ts.Symbol | undefined): ts.Symbol[] => {
    const out: ts.Symbol[] = [];
    const walk = (t: ts.Type) => {
      const sym = t.getSymbol();
      if (!sym || out.includes(sym)) return;
      out.push(sym);
      if (t.isClassOrInterface()) for (const b of checker.getBaseTypes(t)) walk(b);
    };
    if (s) walk(checker.getDeclaredTypeOfSymbol(s));
    return out;
  };
  const busyChain = chain(busyBase);
  const classOf = (e: ts.Expression) => resolveAlias(checker.getSymbolAtLocation(e));
  /** instanceof の右の X が、混み合い（と、その子のクラス）である */
  const isBusyClass = (e: ts.Expression) => chain(classOf(e)).includes(busyBase);
  /** X が混み合いと関係する（祖先・同じ・子のクラス。分からないものも）: `if (!(e instanceof X)) throw e` で除いても、混み合いを除いたことにならない */
  const relatedToBusy = (e: ts.Expression) => {
    const s = classOf(e);
    return !s || s.name === 'Object' || busyChain.includes(s) || chain(s).includes(busyBase);
  };
  const helperDecls = new Set<ts.Node>();
  for (const [file, names] of Object.entries(GUARD_HELPERS)) {
    const sf = program.getSourceFile(`${REPO_ROOT}/${file}`);
    if (!sf) continue;
    const decls: ts.Node[] = [];
    for (const st of sf.statements) {
      if (ts.isFunctionDeclaration(st) && st.name && names.includes(st.name.text)) decls.push(st);
      if (ts.isClassDeclaration(st) && st.name) for (const m of st.members) if (ts.isMethodDeclaration(m) && names.includes(`${st.name.text}.${m.name.getText()}`)) decls.push(m);
    }
    if (decls.length !== names.length) throw new Error(`GUARD_HELPERS: ${file} に ${names.join('・')} が揃っていない（名前を直す）`);
    for (const d of decls) helperDecls.add(d);
  }

  // ---- 呼び出しの行き先 ----
  const declaredInLib = (d: ts.Node) => d.getSourceFile().isDeclarationFile || d.getSourceFile().fileName.includes('/node_modules/');
  type Targets = { fns: ts.Node[]; seed: boolean; helper: boolean };
  function targets(callee: ts.Expression, depth = 0): Targets {
    const out: Targets = { fns: [], seed: false, helper: false };
    const add = (t: Targets) => {
      out.fns.push(...t.fns);
      out.seed ||= t.seed;
      out.helper ||= t.helper;
    };
    const e = unwrap(callee);
    if (depth > 4) return out;
    if (isFn(e)) return { fns: [e], seed: false, helper: false };
    if (ts.isBinaryExpression(e) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(e.operatorToken.kind)) {
      add(targets(e.left, depth + 1));
      add(targets(e.right, depth + 1));
      return out;
    }
    if (ts.isConditionalExpression(e)) {
      add(targets(e.whenTrue, depth + 1));
      add(targets(e.whenFalse, depth + 1));
      return out;
    }
    // f.call(…)・f.apply(…)・f.bind(…) と、f.bind(…) の結果の呼び出し
    if (ts.isPropertyAccessExpression(e) && ['call', 'apply', 'bind'].includes(e.name.text) && checker.getTypeAtLocation(e.expression).getCallSignatures().length > 0) {
      return targets(e.expression, depth + 1);
    }
    if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === 'bind') return targets(e.expression.expression, depth + 1);
    const nameNode = ts.isPropertyAccessExpression(e) ? e.name : ts.isElementAccessExpression(e) ? e.argumentExpression : e;
    const sym = resolveAlias(checker.getSymbolAtLocation(nameNode));
    if (sym && sym === fetchSymbol) return { fns: [], seed: true, helper: false };
    const decls = sym?.declarations ?? [];
    let bodiless = false;
    for (const d of decls) {
      if (isFn(d)) {
        out.fns.push(d);
        if (helperDecls.has(d)) out.helper = true;
      } else if ((ts.isVariableDeclaration(d) || ts.isPropertyDeclaration(d) || ts.isPropertyAssignment(d)) && d.initializer) {
        add(targets(d.initializer, depth + 1));
      } else if (!declaredInLib(d)) {
        bodiless = true;
      }
    }
    if (bodiless && out.fns.length === 0 && !out.seed) {
      // 本体の無い宣言（引数・interface の欄）: 型が `typeof f` なら f の本体、Response を返す関数の型なら注入された取得
      const type = checker.getTypeAtLocation(e);
      for (const d of type.getSymbol()?.declarations ?? []) if (isFn(d)) out.fns.push(d);
      if (out.fns.length === 0 && type.getCallSignatures().some((s) => checker.typeToString(s.getReturnType()) === 'Promise<Response>')) out.seed = true;
    }
    return out;
  }

  // ---- 呼び出しの図（関数 → 中の呼び出しの行き先。入れ子の関数の中の呼び出しも、外の関数の呼び出しとして数える） ----
  const callTargets = new Map<ts.Node, Targets>();
  const callers = new Map<ts.Node, Set<ts.Node>>();
  const reach = new Set<ts.Node>();
  const queue: ts.Node[] = [];
  const mark = (fn: ts.Node) => {
    if (reach.has(fn)) return;
    reach.add(fn);
    queue.push(fn);
  };
  for (const sf of sources) {
    const stack: ts.Node[] = [];
    const visit = (n: ts.Node): void => {
      const fn = isFn(n);
      if (fn) stack.push(n);
      if (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isTaggedTemplateExpression(n)) {
        const callee = ts.isTaggedTemplateExpression(n) ? n.tag : n.expression;
        if (ts.isNewExpression(n) && isBusyClass(n.expression)) {
          for (const f of stack) mark(f);
        } else {
          const t = targets(callee);
          callTargets.set(n, t);
          for (const f of stack) {
            if (t.seed) mark(f);
            for (const target of t.fns) {
              let set = callers.get(target);
              if (!set) callers.set(target, (set = new Set()));
              set.add(f);
            }
          }
        }
      }
      ts.forEachChild(n, visit);
      if (fn) stack.pop();
    };
    visit(sf);
  }
  while (queue.length > 0) for (const c of callers.get(queue.pop()!) ?? []) mark(c);
  // 部品を呼ぶ名前つきの関数（例: addressErrorResponse が busyResponse を呼ぶ）も部品。呼ぶ側の .helper を付け直す
  for (const helper of [...helperDecls]) for (const c of callers.get(helper) ?? []) if ((ts.isFunctionDeclaration(c) || ts.isMethodDeclaration(c)) && c.name) helperDecls.add(c);
  for (const t of callTargets.values()) if (t.fns.some((f) => helperDecls.has(f))) t.helper = true;
  const reaches = (call: ts.Node) => {
    const t = callTargets.get(call);
    return !!t && (t.seed || t.fns.some((f) => reach.has(f)));
  };

  // ---- 守る範囲の、混み合いに届く呼び出し ----
  /** node の中の、混み合いに届く呼び出しの字（いちばん外のものだけ）。`await x`・.catch の受け手の x は、同じ関数の変数の初期化も見る */
  function reachingCalls(node: ts.Node): string[] {
    const found: string[] = [];
    const visit = (n: ts.Node): void => {
      // 中の try が、混み合いを扱い、何も投げない（429 などの応答を返して終わる）なら、その中の呼び出しの断りは外へ出ない
      if (n !== node && ts.isTryStatement(n) && n.catchClause && !n.finallyBlock && handles(n.catchClause.block, n.catchClause.variableDeclaration?.name.getText()) && !throwsAnything(n.catchClause.block)) return;
      if ((ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isTaggedTemplateExpression(n)) && reaches(n)) {
        found.push(squash(n.getText()));
        return;
      }
      if (ts.isIdentifier(n) && (ts.isAwaitExpression(n.parent) || n === node)) {
        for (const d of checker.getSymbolAtLocation(n)?.declarations ?? []) {
          if (ts.isVariableDeclaration(d) && d.initializer && d.getSourceFile() === n.getSourceFile()) found.push(...reachingCalls(d.initializer));
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
    return found;
  }

  // ---- catch が混み合いを扱うか ----
  const callsHelper = (n: ts.Node): boolean => {
    if ((ts.isCallExpression(n) || ts.isNewExpression(n)) && callTargets.get(n)?.helper) return true;
    return ts.forEachChild(n, (c) => callsHelper(c) || undefined) ?? false;
  };
  /** throw v・return Promise.reject(v)・（式の）Promise.reject(v) */
  const isRejectOf = (e: ts.Expression | undefined, names: readonly string[]) => {
    const x = e && unwrap(e);
    return !!x && ts.isCallExpression(x) && x.expression.getText() === 'Promise.reject' && !!x.arguments[0] && names.includes(unwrap(x.arguments[0]).getText());
  };
  const isThrowOf = (s: ts.Node | undefined, names: readonly string[]) => !!s && ((ts.isThrowStatement(s) && !!s.expression && names.includes(unwrap(s.expression).getText()))
    || (ts.isReturnStatement(s) && isRejectOf(s.expression, names)));
  /** 混み合いのクラスの例外を新しく作って投げる・返す（住所の構築の断り AddressBusyError への付け替えなど） */
  const isNewBusy = (s: ts.Node) => (ts.isThrowStatement(s) || ts.isReturnStatement(s)) && !!s.expression && ts.isNewExpression(unwrap(s.expression)) && isBusyClass((unwrap(s.expression) as ts.NewExpression).expression);
  const throwsAnything = (n: ts.Node): boolean => !ts.isFunctionLike(n) && (ts.isThrowStatement(n) || (ts.forEachChild(n, (c) => throwsAnything(c) || undefined) ?? false));
  /** return が全部 `{ …, isError: true, … }`（MCP のツールの失敗。混み合いの文のまま isError で返す）で、1 つはある */
  const returnsMcpError = (block: ts.Node) => {
    const returns: ts.ReturnStatement[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isFunctionLike(n)) return;
      if (ts.isReturnStatement(n)) returns.push(n);
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(block, visit);
    return returns.length > 0 && returns.every((r) => {
      const e = r.expression && unwrap(r.expression);
      return !!e && ts.isObjectLiteralExpression(e) && e.properties.some((q) => ts.isPropertyAssignment(q) && q.name.getText() === 'isError' && q.initializer.kind === ts.SyntaxKind.TrueKeyword);
    });
  };
  /**
   * 受けた例外 v が混み合いのとき、catch の文をたどって、どこへ行くか。'handled' は v（か混み合いの子のクラスの新しい例外）を投げる。
   * 'escape' は return・continue・break で外へ出る、'through' は最後まで進んで終わる（どちらも握りつぶし）。
   * `if (v instanceof X)` は、X が混み合いと無関係なら偽、混み合いの（子の）クラスなら真として、その枝だけをたどる。ほかの条件は、両方の枝をたどる
   */
  function busyPath(statements: readonly ts.Statement[], v: string): 'handled' | 'escape' | 'through' {
    /** 条件が、v が混み合いのときに真か偽か（分からなければ undefined） */
    const truth = (cond: ts.Expression): boolean | undefined => {
      const c = unwrap(cond);
      if (ts.isPrefixUnaryExpression(c) && c.operator === ts.SyntaxKind.ExclamationToken) {
        const inner = truth(c.operand);
        return inner === undefined ? undefined : !inner;
      }
      if (ts.isBinaryExpression(c) && c.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && unwrap(c.left).getText() === v) {
        if (isBusyClass(c.right)) return true;
        if (!relatedToBusy(c.right)) return false;
      }
      return undefined;
    };
    const step = (st: ts.Statement): 'handled' | 'escape' | 'through' => {
      if (isThrowOf(st, [v]) || isNewBusy(st)) return 'handled';
      if (ts.isBlock(st)) return busyPath(st.statements, v);
      if (ts.isIfStatement(st)) {
        const t = truth(st.expression);
        const then = () => step(st.thenStatement);
        const otherwise = () => (st.elseStatement ? step(st.elseStatement) : 'through');
        if (t === true) return then();
        if (t === false) return otherwise();
        const [a, b] = [then(), otherwise()];
        return a === 'escape' || b === 'escape' ? 'escape' : a === 'handled' && b === 'handled' ? 'handled' : 'through';
      }
      return leaves(st) ? 'escape' : 'through';
    };
    for (const st of statements) {
      const r = step(st);
      if (r !== 'through') return r;
    }
    return 'through';
  }
  /** catch の外へ出る return・continue・break（入れ子の関数・catch の中のループ・switch の中のものは除く） */
  function leaves(block: ts.Node): boolean {
    const visit = (n: ts.Node, loops: number): boolean => {
      if (ts.isFunctionLike(n) || ts.isClassLike(n)) return false;
      if (ts.isReturnStatement(n)) return true;
      if ((ts.isContinueStatement(n) || ts.isBreakStatement(n)) && (loops === 0 || n.label)) return true;
      const inner = ts.isIterationStatement(n, false) || ts.isSwitchStatement(n) ? loops + 1 : loops;
      return ts.forEachChild(n, (c) => visit(c, inner) || undefined) ?? false;
    };
    return visit(block, 0);
  }
  /** `if (… y instanceof 混み合い …)`（否定の中でない）の枝が、y か v を投げる */
  function busyBranchThrows(block: ts.Node, v: string | undefined): boolean {
    const visit = (n: ts.Node): boolean => {
      if (ts.isFunctionLike(n) && n !== block) return false;
      if (ts.isIfStatement(n)) {
        const tested: string[] = [];
        const scan = (c: ts.Node, negated: boolean): void => {
          if (ts.isPrefixUnaryExpression(c) && c.operator === ts.SyntaxKind.ExclamationToken) {
            scan(c.operand, !negated);
            return;
          }
          if (ts.isBinaryExpression(c) && c.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) {
            if (!negated && isBusyClass(c.right)) tested.push(unwrap(c.left).getText());
            return;
          }
          if (ts.isFunctionLike(c)) return;
          ts.forEachChild(c, (x) => scan(x, negated));
        };
        scan(n.expression, false);
        if (tested.length > 0) {
          const names = v ? [...tested, v] : tested;
          const throws = (s: ts.Node): boolean => !ts.isFunctionLike(s) && (isThrowOf(s, names) || isNewBusy(s) || (ts.forEachChild(s, (c) => throws(c) || undefined) ?? false));
          if (throws(n.thenStatement)) return true;
        }
      }
      return ts.forEachChild(n, (c) => visit(c) || undefined) ?? false;
    };
    return visit(block);
  }
  /** catch の中身（ブロックか、矢印関数の式）が混み合いを扱うか。v は受けた例外の名前 */
  function handles(body: ts.Node, v: string | undefined): boolean {
    if (callsHelper(body)) return true;
    if (!ts.isBlock(body)) return !!v && isRejectOf(body as ts.Expression, [v]); // 式（三項演算子など）は、投げられない
    if (returnsMcpError(body)) return true;
    if (v && busyPath(body.statements, v) === 'handled') return true;
    return busyBranchThrows(body, v);
  }

  // ---- 組のファイルの catch を見る ----
  const found: Site[] = [];
  const report = (n: ts.Node, body: ts.Node, calls: string[]) => {
    const sf = n.getSourceFile();
    found.push({ at: `${rel(sf)} ${enclosingName(n)}`, line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1, code: squash(body.getText()), calls });
  };
  /** .catch(h)・.then(_, h) の h の中身（名前なら、その関数の宣言） */
  const handlerBody = (h: ts.Expression): { body: ts.Node; v: string | undefined } | undefined => {
    const e = unwrap(h);
    if (isFn(e)) return { body: e.body!, v: e.parameters[0]?.name.getText() };
    if (ts.isCallExpression(e)) return { body: e, v: undefined }; // rethrowBusy(…) のような、部品が作る受け手
    const t = targets(e);
    const fn = t.fns[0];
    return fn && isFn(fn) ? { body: fn.body!, v: fn.parameters[0]?.name.getText() } : undefined;
  };
  for (const sf of sources) {
    if (!group.has(rel(sf))) continue;
    const visit = (n: ts.Node) => {
      if (ts.isTryStatement(n) && n.catchClause) {
        const calls = reachingCalls(n.tryBlock);
        const { block, variableDeclaration } = n.catchClause;
        if (calls.length > 0 && !handles(block, variableDeclaration?.name.getText())) report(n.catchClause, block, calls);
      }
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
        const { name } = n.expression;
        const h = name.text === 'catch' ? n.arguments[0] : name.text === 'then' ? n.arguments[1] : undefined;
        const calls = h ? reachingCalls(n.expression.expression) : [];
        if (h && calls.length > 0) {
          const handler = handlerBody(h);
          if (!handler || !handles(handler.body, handler.v)) report(n, isFn(unwrap(h)) ? h : (handler?.body ?? n), calls);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return found.sort((a, b) => a.at.localeCompare(b.at) || a.line - b.line);
}

/** 許可に当たらない catch と、1 か所だけに当たらない許可 */
function judge(found: Site[], allowedList = ALLOWED): { unallowed: string[]; badEntries: string[] } {
  const hits = (entry: (typeof ALLOWED)[number]) => found.filter((site) => site.at === entry.at && site.code.includes(squash(entry.anchor)) && site.calls.some((c) => c.startsWith(squash(entry.call))));
  const allowed = new Set(allowedList.flatMap((entry) => (hits(entry).length === 1 ? hits(entry) : [])));
  return {
    unallowed: found.filter((site) => !allowed.has(site)).map((site) => `${site.at} :${site.line}`),
    badEntries: allowedList.filter((entry) => hits(entry).length !== 1).map((entry) => `${entry.at} 「${entry.call}」「${entry.anchor}」: ${hits(entry).length} か所`),
  };
}

test('外への取得・枠を囲む catch は、混み合いを握りつぶさず・包まない（見直した例外は ALLOWED。catch ごと）', () => {
  const found = unhandledCatches(project());
  const { unallowed, badEntries } = judge(found);
  expect(unallowed.map((line) => {
    const site = found.find((s) => line === `${s.at} :${s.line}`);
    return `${line} [${site?.calls[0]?.slice(0, 60)}] ${site?.code.slice(0, 120)}`;
  })).toEqual([]);
  // 一覧を正しく保つ: 当たる catch の無くなった許可・2 か所以上に当たる許可は直す
  expect(badEntries).toEqual([]);
});

test('検査そのもの: 握りつぶす形（印だけ・クラスの欄・continue・子のクラス・別名・三項演算子・.then の第 2 引数）を見つけ、許可の 1 行は呼び出しと字の両方で 1 か所だけを覆う', () => {
  const found = unhandledCatches(project(['src/test_fixtures/busy_catch_guard/src/*.ts']));
  const short = (list: string[]) => list.map((line) => line.replace('src/test_fixtures/busy_catch_guard/src/', ''));
  // handled・handledShapes（混み合いを投げ直す・MCP の isError・Promise.reject・子のクラスで付け替えて投げる）は報告しない
  expect(short(found.map((site) => `${site.at} :${site.line}`))).toEqual([
    'canary.ts comment :9', 'canary.ts markOnly :51', 'canary.ts otherType :18', 'canary.ts retarget :139', 'canary.ts retarget :140', 'canary.ts safe :63',
    'canary.ts skipOnContinue :75', 'canary.ts slotCatch :131', 'canary.ts subclassGuard :87', 'canary.ts ternary :112', 'canary.ts thenSecond :117',
    'canary.ts twoCatches :27', 'canary.ts twoCatches :32', 'canary.ts viaAlias :98', 'canary.ts viaCall :105',
  ]);
  // 許可は、囲む関数・守る呼び出しの書き出し・catch の字の 3 つで、1 か所だけを覆う（同じ字の catch を同じ関数に足しても、別の呼び出しなら覆わない）
  const at = 'src/test_fixtures/busy_catch_guard/src/canary.ts retarget';
  const one = { at, call: 'fetchText({ url, part', anchor: '() => null', why: '試験' };
  expect(short(judge(found, [one]).unallowed).filter((line) => line.startsWith('canary.ts retarget'))).toEqual(['canary.ts retarget :140']);
  // 呼び出しの書き出しが 2 か所に当たる許可は、どちらも覆わず、許可の誤りとして落ちる
  const both = { at, call: 'fetchText(', anchor: '() => null', why: '試験' };
  expect(short(judge(found, [both]).badEntries)).toEqual(['canary.ts retarget 「fetchText(」「() => null」: 2 か所']);
  // 指した catch が混み合いを扱うようになったら（報告されなくなったら）、その許可は当たらない許可として落ちる
  expect(judge(found.filter((site) => site.line !== 139), [one]).badEntries).toHaveLength(1);
});
