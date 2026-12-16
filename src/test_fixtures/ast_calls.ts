/**
 * 種類の検査（class check）が、呼び出し・参照を「字」ではなく TypeScript の型検査器で数えるための共通の部品（v5 の前の 6 回目の再監査）。
 * 5 回目の検査は、どれも 1 つのファイルの中で識別子の字を探していたので、同じ呼び出しを別の形で書くと抜けた
 * （別名の import・名前空間の import・出し直し・ローカルの別名・x['f']・.bind/.call/.apply・値として渡す・クラスの欄の初期化・f<T>(…)・
 * `export const parseX = Object.freeze(() => …)`）。ここでは src を 1 つのプログラムにして、記号（symbol）を宣言までたどって数える。
 *
 * プログラムは、ファイルの組（globs）ごとに、プロセスで 1 回だけ作る（bun test は全部のファイルを 1 つのプロセスで動かすので、検査どうしで共有される）。
 * 既定の組 SRC_GLOBS は src/**\/*.ts から試験（*.test.ts）・試験の部品（src/test_fixtures/**）・src/test_preload.ts を除いたもの。
 * 作るのに、この機械で約 2 秒。型を見る最初の問い合わせは、型検査が進むぶん 0.2〜0.9 秒かかり、その後は 1 回 数〜十数ミリ秒。
 * 試験の部品だけの組も作れる: project(['src/test_fixtures/my_fixtures/*.ts'])（lib・node_modules の型の読み込みは組の間で共有する）。
 * 報告するのは組のファイルの中の場所だけ（import で読み込まれた組の外のファイル・node_modules の中は数えない）。ファイルはリポジトリからの相対（'src/cache.ts'）。
 * どの場所にも at（`${file} ${owner}`。今の検査の許可の表の鍵の形）・text（字）・node（呼び出しか参照の節。引数を見るときに使う）が付く。
 *
 * 使い方（どれも `const p = project();` のあと）:
 *
 * - p.references(target): Site[]
 *   export した関数（クラス）を「宣言したファイル＋export の名前」で指し、それを呼ぶ・参照する場所を全部返す。
 *   target は { file: 'src/cache.ts', name: 'setToCache' }、または大域の { global: 'fetch' }（globalThis.fetch も同じものとして数える）、
 *   または組のプログラムの宣言の節 { declaration }（export していない関数・変数。キーを引数で受け取る包みの呼び出しを、ほかのファイルまでたどるときなど）。
 *   その名前の export が無ければ、そのファイルの最上位の、export していない関数・クラス・変数を指す（ファイルの中の呼び出しを数える）。
 *   kind: 'call'（f(…)・ns.f(…)・x['f'](…)・f<T>(…)・f?.(…)・f`…`）／'new'／'call-apply'（f.call(…)・f.apply(…)）／'bind'（f.bind(…)）／
 *   'value'（それ以外の参照: 引数として渡す・欄に入れる・返す・別名に入れる）／'alias-call'（別名を通した呼び出し）。
 *   たどる別名: import { f as g }・import * as ns・import g from（export default f）・export { f as g }・export * from・
 *   const { f: g } = ns（await import(…) も）・const g = f・const g = f.bind(…)・{ save: f } の欄・クラスの欄 save = f・let g; g = f・obj.save = f。
 *   別名を作る場所は 'value'（bind は 'bind'）として、別名の呼び出しは 'alias-call' として、どちらも返す。import・export の指定と分割代入は返さない（たどるだけ）。
 *   検査は、'value'・'bind' を「関数が外へ出た」として、許可の表に無ければ落とすとよい（渡した先の呼び出しは、ここではたどらない）。
 *   例: p.references({ file: 'src/cache.ts', name: 'setToCache' }).filter((s) => s.kind !== 'call').map((s) => `${s.at} ${s.kind}`)
 *
 * - p.methodCalls(names): MethodSite[]
 *   名前（property）で指したメソッドの呼び出し・参照を、受け手の型を問わずに返す（受け手の型の字 receiverType で絞る）。
 *   page.evaluate(…)・page['evaluate'](…)・page[KEY](…)（KEY の型が文字列の literal なら、その値で）・page.evaluate.bind/call/apply(…)・
 *   値としての page.evaluate・const { evaluate } = page。
 *   キーが literal の型でない x[k] は、呼んでいるか、受け手の型がその名前の欄を持つときに kind 'computed'（property は undefined）で返す。
 *   receiver は受け手の式（型を宣言した場所で絞るとき: p.checker.getTypeAtLocation(s.receiver)）。
 *   例: p.methodCalls(['send']).filter((s) => /CDPSession/.test(s.receiverType)).map((s) => ts.isCallExpression(s.node) && s.node.arguments[0] && p.stringValues(s.node.arguments[0]))
 *       // CDP のメソッド名（定数で渡しても値になる。undefined なら literal でない名前なので落とす）
 *
 * - p.exportedFunctions(pattern): ExportedFunction[]
 *   組の全部のモジュールの export から、名前が pattern に合う関数（呼べる値）を、宣言ごとに 1 つ返す。
 *   function・export { x }・export { x as y }・export * from・export const x = <どんな式でも、型が呼べるもの>・export したクラスの static メソッド（name は 'Class.method'）。
 *   exports に、その関数を取り出せる export（ファイル・名前・static なら member）を全部並べる。
 *   p.exportedFunctions(pattern, { local: true }) は、export していないものも足す（7 回目の再監査 C N5）: 組のファイルの最上位の、
 *   export していない関数（function・呼べる値の const）と、クラスの static でないメソッド・export していないクラスの static メソッド（name は 'Class.method'）。
 *   これらの exports は空（モジュールから取り出せない。呼ぶ側を通して確かめる）。関数の中の関数・オブジェクトの欄の関数は数えない。
 *   例: for (const f of p.exportedFunctions(/^parse[A-Z]/)) { const e = f.exports[0]; const mod = await import(`${REPO_ROOT}/${e.file}`); const fn = e.member ? mod[e.name][e.member] : mod[e.name]; }
 *
 * - p.moduleStores(files): Store[]
 *   指したファイルの最上位の、書き換えられる置き場（const の Map・Set・WeakMap・WeakSet・配列・オブジェクト、let・var）のうち、
 *   関数の中から書き込むもの（writes のどれかの owner が '(top)' でない）を返す。書き込みは組の全部のファイルから探す（export した置き場も）。
 *   how: 'set'・'add'・'delete'・'push' などの変更のメソッド／'assign'（x = …・x++）／'assign-member'（x.k = …・x[k] = …・delete x[k]）／
 *   'computed'（x[k](…)）。関数に渡す・関数から返す・呼び出しの結果を変数に入れる形は、その先の書き込みを 3 段までたどり、how に ' via 関数' を付ける
 *   （場所は実際に書く所）。lib・node_modules の関数（Object.entries・JSON.stringify など）に渡すのは書き込みに数えない。
 *   たどれない渡し方（名前の無い関数・配列に入れる・yield・3 段より深い）は 'escape'（受け取った側が書けるので、書き込みとして数える）。
 *   例: p.moduleStores(['src/retrieval/yahoo_cache.ts']).map((s) => `${s.file} ${s.name}`)
 *
 * - p.stringValues(expr): string[] | undefined — 式の型が文字列の literal（の合併）なら、その値（CDP のメソッド名を定数で渡す形など）。
 * - functionsTakingField(p, field): string[] — export した関数のうち、どれかの引数の型（合併型ならそのどれか）が欄 field を持つもの（「ファイル#名前」）。
 *   noCache を受け取る入口を数える（検索の側は src/cache_failure_sweep.test.ts、データの側は src/data_cache_failure_sweep.test.ts）。
 * - p.possibleStrings(expr, { as, open }): string[] | undefined — 型で決まらない名前も、宣言と値の流れをたどって集める（8 回目の再監査。
 *   for (const k of KEYS) delete process.env[k] の k の名前など）。as: 'value'（式の値。既定）・'element'（for…of で回す要素）・'key'（オブジェクトの欄の名前）。
 *   型で決まれば stringValues と同じ。決まらなければ、const の初期値・for…of の変数（[k, v] の k も）・配列のメソッド（map・forEach・filter など）の
 *   関数の引数・名前のある関数の引数（全部の呼び出しの引数）・配列の literal（...x も）・x.slice()・x.splice(0)・x.map((k) => [k, …])・
 *   Object.keys(o)・Object.entries(o) の [k]・Object.fromEntries(…)・オブジェクトの literal の欄（...o も）・型に文字列の添字の無いオブジェクトの欄・
 *   置き場の変数に足すもの（最初の値と、x.push(…)・o[k] = …・o.k = …・o = …・Object.assign(o, …)）をたどる。
 *   open(o) が真のオブジェクト（process.env のように、どの名前も持ちうるもの）の欄の名前は '*'。
 *   解けないもの（undefined）: let の値・条件で選ぶ変数・値として外へ出る関数の引数・ほかの関数（lib の外）に渡す置き場・x.filter(…)・12 段より深いもの。
 * - enclosingName(node): string — その場所を囲む関数の名前（関数・メソッド・get/set・クラスの欄（初期化が関数でなくても）・
 *   変数か欄に入れた無名関数の名前・'constructor'、どれでもなければ '(top)'）。名前の無いコールバックは飛ばして外の名前にする。
 *
 * たどらないもの（必要なら、ここに小さく足して、報告に書く）: 引数で受け取った関数（渡した場所は 'value' で返る）、
 * 三項演算子などの式の中から選んだ関数（同じく 'value'）、型の注釈を付けた別名の欄（const o: { f(): void } = { f: g } の o.f）、
 * window.fetch・self.fetch、export したオブジェクトの欄の関数（exportedFunctions）、クラスのインスタンスを置き場にするもの（moduleStores）。
 */
import { relative, resolve } from 'node:path';
import ts from 'typescript';

export const REPO_ROOT = resolve(import.meta.dir, '../..');
/** 既定のファイルの組（'!' で始まるものは除く） */
export const SRC_GLOBS: readonly string[] = ['src/**/*.ts', '!src/**/*.test.ts', '!src/test_fixtures/**', '!src/test_preload.ts'];

export type RefKind = 'call' | 'new' | 'call-apply' | 'bind' | 'value' | 'alias-call';
export interface Place {
  file: string;
  /** 1 から */
  line: number;
  /** 1 から */
  column: number;
  /** enclosingName の値 */
  owner: string;
  /** `${file} ${owner}`（今の検査の許可の表の鍵の形） */
  at: string;
  /** node の字（空白は 1 つに詰める） */
  text: string;
  /** 呼び出し（CallExpression・NewExpression・TaggedTemplateExpression）か、参照の式 */
  node: ts.Node;
}
export interface Site extends Place {
  kind: RefKind;
}
export interface MethodSite extends Place {
  kind: Exclude<RefKind, 'new' | 'alias-call'> | 'computed';
  /** メソッドの名前（kind が 'computed' なら undefined） */
  property: string | undefined;
  /** 受け手の型の字（checker.typeToString） */
  receiverType: string;
  /** 受け手の式（分割代入なら、その分割の形）。型の宣言の場所を見るときに使う（checker.getTypeAtLocation(receiver)） */
  receiver: ts.Node;
}
export interface ExportedFunction {
  /** 宣言したファイル */
  file: string;
  /** 宣言の名前（static メソッドは 'Class.method'、名前の無い export default は 'default'） */
  name: string;
  line: number;
  node: ts.Node;
  /** この関数を取り出せる export（組のファイルのものだけ） */
  exports: Array<{ file: string; name: string; member?: string }>;
}
export interface Write extends Place {
  how: string;
}
export interface Store {
  file: string;
  name: string;
  line: number;
  kind: 'Map' | 'Set' | 'WeakMap' | 'WeakSet' | 'array' | 'object' | 'let' | 'var';
  node: ts.VariableDeclaration;
  writes: Write[];
}
export type Target = { file: string; name: string } | { global: string } | { declaration: ts.Declaration };

export interface Project {
  program: ts.Program;
  checker: ts.TypeChecker;
  /** 組のファイル（リポジトリからの相対） */
  files: string[];
  references(target: Target): Site[];
  methodCalls(names: Iterable<string>): MethodSite[];
  exportedFunctions(pattern: RegExp, options?: { local?: boolean }): ExportedFunction[];
  moduleStores(files: readonly string[]): Store[];
  stringValues(expr: ts.Expression): string[] | undefined;
  possibleStrings(expr: ts.Expression, options?: { as?: 'value' | 'element' | 'key'; open?: (o: ts.Expression) => boolean }): string[] | undefined;
}

const projects = new Map<string, Project>();
/** 組が違っても、同じファイル（lib・node_modules の型）は 1 回だけ読む */
const sourceFiles = new Map<string, ts.SourceFile>();

/**
 * ファイルの組のプログラム（組と noResolve ごとに、プロセスで 1 回だけ作る）。
 * noResolve: true は import の先を読まない（組のファイルと lib だけ。ほかのファイルの宣言・型はわからない。8 回目の再監査）。
 * 試験のファイルのように、import の先が src のほぼ全部になる組を、そのファイルの中だけで調べるとき（作るのが約半分になる）
 */
export function project(globs: readonly string[] = SRC_GLOBS, { noResolve = false }: { noResolve?: boolean } = {}): Project {
  const key = `${globs.join('\n')}\n${noResolve}`;
  let found = projects.get(key);
  if (!found) projects.set(key, (found = build(globs, noResolve)));
  return found;
}

/** export した関数のうち、どれかの引数の型（合併型ならそのどれか）が欄 field を持つもの（「ファイル#名前」。見出しの説明を参照） */
export function functionsTakingField(p: Project, field: string): string[] {
  return p.exportedFunctions(/./).filter((f) => p.checker.getTypeAtLocation(f.node).getCallSignatures()
    .some((sig) => sig.parameters.some((param) => {
      const t = p.checker.getTypeOfSymbolAtLocation(param, f.node);
      return [t, ...(t.isUnion() ? t.types : [])].some((x) => x.getProperty(field));
    }))).map((f) => `${f.file}#${f.name}`).sort();
}

/** その場所を囲む関数の名前（見出しの説明を参照） */
export function enclosingName(node: ts.Node): string {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p)) && p.name) return p.name.getText();
    if (ts.isConstructorDeclaration(p)) return 'constructor';
    if (ts.isPropertyDeclaration(p)) return p.name.getText();
    if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && (ts.isVariableDeclaration(p.parent) || ts.isPropertyAssignment(p.parent))) return p.parent.name.getText();
  }
  return '(top)';
}

const MUTATORS = new Set(['set', 'add', 'delete', 'clear', 'push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin']);
const ASSIGN_OPS = new Set([
  ts.SyntaxKind.EqualsToken, ts.SyntaxKind.PlusEqualsToken, ts.SyntaxKind.MinusEqualsToken, ts.SyntaxKind.AsteriskEqualsToken, ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken, ts.SyntaxKind.AsteriskAsteriskEqualsToken, ts.SyntaxKind.LessThanLessThanEqualsToken, ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken, ts.SyntaxKind.AmpersandEqualsToken, ts.SyntaxKind.BarEqualsToken, ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

/** 型の注釈・かっこ・カンマの右を外した、いちばん外の式 */
function climb(e: ts.Node): ts.Node {
  for (;;) {
    const p = e.parent;
    if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isNonNullExpression(p) || ts.isTypeAssertionExpression(p) || ts.isExpressionWithTypeArguments(p)) e = p;
    else if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.CommaToken && p.right === e) e = p;
    else return e;
  }
}
/** 式の外側のかっこ・型の注釈を外す */
function unwrap(e: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e)) e = e.expression;
  return e;
}
/** 名前（識別子か、x['f'] の literal）から、参照の式（x.f・x['f'] か、識別子そのもの） */
function referenceExpr(n: ts.Node): ts.Node {
  const p = n.parent;
  if (ts.isPropertyAccessExpression(p) && p.name === n) return climb(p);
  if (ts.isElementAccessExpression(p) && p.argumentExpression === n) return climb(p);
  return climb(n);
}
const isCallee = (e: ts.Node) => (ts.isCallExpression(e.parent) && e.parent.expression === e) || (ts.isTaggedTemplateExpression(e.parent) && e.parent.tag === e);
/** e の .name（literal のキーも） */
function memberName(e: ts.Node): { name: string; expr: ts.Node } | undefined {
  const p = e.parent;
  if (ts.isPropertyAccessExpression(p) && p.expression === e) return { name: p.name.text, expr: climb(p) };
  if (ts.isElementAccessExpression(p) && p.expression === e && ts.isStringLiteralLike(p.argumentExpression)) return { name: p.argumentExpression.text, expr: climb(p) };
  return undefined;
}
/** 参照の式 e の使われ方（呼び出しならその呼び出しの節も） */
function classify(e: ts.Node): { kind: 'call' | 'new' | 'call-apply' | 'bind' | 'value'; node: ts.Node } {
  const p = e.parent;
  if (isCallee(e)) return { kind: 'call', node: p };
  if (ts.isNewExpression(p) && p.expression === e) return { kind: 'new', node: p };
  const m = memberName(e);
  if (m && (m.name === 'call' || m.name === 'apply') && isCallee(m.expr)) return { kind: 'call-apply', node: m.expr.parent };
  if (m && m.name === 'bind' && isCallee(m.expr)) return { kind: 'bind', node: m.expr.parent };
  return { kind: 'value', node: e };
}
/** 型の中（typeof f など）。実行されない */
function inType(n: ts.Node): boolean {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) if (ts.isTypeNode(p) && !ts.isExpressionWithTypeArguments(p)) return true;
  return false;
}
/** 宣言の名前そのもの（関数・変数・欄などの名前。参照ではない） */
function isDeclarationName(n: ts.Node): boolean {
  const p = n.parent as ts.NamedDeclaration;
  if (p.name !== n) return false;
  return ts.isFunctionLike(p) || ts.isClassLike(p) || ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)
    || ts.isPropertySignature(p) || ts.isEnumMember(p) || ts.isInterfaceDeclaration(p) || ts.isTypeAliasDeclaration(p) || ts.isModuleDeclaration(p);
}
const squash = (text: string) => text.replace(/\s+/g, ' ');
const byPlace = (a: Place, b: Place) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column;

function build(globs: readonly string[], noResolve: boolean): Project {
  const include = globs.filter((g) => !g.startsWith('!')).map((g) => new Bun.Glob(g));
  const exclude = globs.filter((g) => g.startsWith('!')).map((g) => new Bun.Glob(g.slice(1)));
  const files = new Set<string>();
  for (const glob of include) for (const file of glob.scanSync({ cwd: REPO_ROOT })) if (!exclude.some((x) => x.match(file))) files.add(file);
  const sorted = [...files].sort();

  const config = ts.parseJsonConfigFileContent(ts.readConfigFile(`${REPO_ROOT}/tsconfig.json`, ts.sys.readFile).config, ts.sys, REPO_ROOT);
  const options: ts.CompilerOptions = { ...config.options, noEmit: true, composite: false, incremental: false, noResolve };
  const host = ts.createCompilerHost(options, true);
  const readSource = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, onError, fresh) => {
    let sf = sourceFiles.get(name);
    if (!sf || fresh) {
      sf = readSource(name, version, onError, fresh);
      if (sf) sourceFiles.set(name, sf);
    }
    return sf;
  };
  const program = ts.createProgram(sorted.map((f) => resolve(REPO_ROOT, f)), options, host);
  const checker = program.getTypeChecker();
  const roots = sorted.map((f) => program.getSourceFile(resolve(REPO_ROOT, f))).filter((sf): sf is ts.SourceFile => !!sf);
  const rootSet = new Set(roots);
  const rel = (sf: ts.SourceFile) => relative(REPO_ROOT, sf.fileName);

  // 名前の索引（識別子・x['f'] の literal・既定の import の名前は 'default' にも）と、キーが literal でない x[k]
  const byName = new Map<string, ts.Node[]>();
  const computed: ts.ElementAccessExpression[] = [];
  const index = (name: string, n: ts.Node) => {
    const list = byName.get(name);
    if (list) list.push(n);
    else byName.set(name, [n]);
  };
  for (const sf of roots) {
    const visit = (n: ts.Node): void => {
      if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) index(n.text, n);
      else if (ts.isStringLiteralLike(n) && ts.isElementAccessExpression(n.parent) && n.parent.argumentExpression === n) index(n.text, n);
      if (ts.isImportClause(n) && n.name) index('default', n.name);
      if (ts.isElementAccessExpression(n) && !ts.isStringLiteralLike(n.argumentExpression) && !ts.isNumericLiteral(n.argumentExpression)) computed.push(n);
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  const resolveAlias = (s: ts.Symbol | undefined) => (s && s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s);
  /** 分割代入の欄の名前・省略形の欄の名前は、元の値の記号 */
  function symbolOf(n: ts.Node): ts.Symbol | undefined {
    const p = n.parent;
    if (ts.isShorthandPropertyAssignment(p) && p.name === n) return checker.getShorthandAssignmentValueSymbol(p);
    if (ts.isBindingElement(p) && (p.propertyName ?? p.name) === n && ts.isObjectBindingPattern(p.parent) && (ts.isIdentifier(n) || ts.isStringLiteralLike(n))) {
      return checker.getTypeAtLocation(p.parent).getProperty(n.text);
    }
    return checker.getSymbolAtLocation(n);
  }
  const place = (node: ts.Node): Place => {
    const sf = node.getSourceFile();
    const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    const owner = enclosingName(node);
    return { file: rel(sf), line: line + 1, column: character + 1, owner, at: `${rel(sf)} ${owner}`, text: squash(node.getText(sf)), node };
  };

  type Hit = { name: ts.Node; viaAlias: boolean };
  /** 宣言の組 decls を指す名前の場所（別名をたどる）。import・export の指定と分割代入は、たどるだけで返さない */
  function find(decls: ReadonlySet<ts.Node>, initialNames: Iterable<string>): Hit[] {
    const aliasDecls = new Set<ts.Node>();
    const names = [...new Set(initialNames)];
    const seen = new Set<ts.Node>();
    const hits: Hit[] = [];
    const addName = (name: string) => {
      if (names.includes(name)) return false;
      names.push(name);
      return true;
    };
    const addDecl = (d: ts.Node) => {
      if (aliasDecls.has(d)) return false;
      aliasDecls.add(d);
      return true;
    };
    /** 式 e（の値）を別名に入れる場所なら、その別名の宣言と名前を足す */
    const introduce = (e: ts.Node): boolean => {
      const q = e.parent;
      let grew = false;
      const add = (nodes: readonly ts.Node[], name: string | undefined) => {
        for (const d of nodes) if (addDecl(d)) grew = true;
        if (name !== undefined && addName(name)) grew = true;
      };
      const nameText = (n: ts.Node) => (ts.isIdentifier(n) || ts.isStringLiteralLike(n) || ts.isPrivateIdentifier(n) ? n.text : undefined);
      if (ts.isVariableDeclaration(q) && q.initializer === e && ts.isIdentifier(q.name)) add([q], q.name.text);
      else if ((ts.isPropertyAssignment(q) || ts.isPropertyDeclaration(q)) && q.initializer === e) add([q], nameText(q.name));
      else if (ts.isBinaryExpression(q) && q.operatorToken.kind === ts.SyntaxKind.EqualsToken && q.right === e) {
        const left = ts.isPropertyAccessExpression(q.left) ? q.left.name : ts.isElementAccessExpression(q.left) ? q.left.argumentExpression : q.left;
        add(checker.getSymbolAtLocation(left)?.declarations ?? [], nameText(left));
      }
      return grew;
    };
    for (let grew = true; grew;) {
      grew = false;
      for (const name of names) {
        for (const n of byName.get(name) ?? []) {
          if (seen.has(n)) continue;
          const declared = resolveAlias(symbolOf(n))?.declarations ?? [];
          const direct = declared.some((d) => decls.has(d));
          if (!direct && !declared.some((d) => aliasDecls.has(d))) continue;
          seen.add(n);
          const p = n.parent;
          if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p)) {
            if (p.name && addName(p.name.text)) grew = true;
            continue;
          }
          if (ts.isExportAssignment(referenceExpr(n).parent)) {
            if (addName('default')) grew = true;
            continue;
          }
          if (ts.isBindingElement(p) && (p.propertyName === n || p.name === n)) {
            if (addDecl(p)) grew = true;
            if (ts.isIdentifier(p.name) && addName(p.name.text)) grew = true;
            continue;
          }
          if (isDeclarationName(n) || inType(n)) continue;
          if (ts.isShorthandPropertyAssignment(p)) {
            if (addDecl(p)) grew = true;
          } else {
            const { kind, node } = classify(referenceExpr(n));
            if (kind === 'value' && introduce(node)) grew = true;
            if (kind === 'bind' && introduce(climb(node))) grew = true;
          }
          hits.push({ name: n, viaAlias: !direct });
        }
      }
    }
    return hits;
  }

  function targetSymbol(target: Target): ts.Symbol {
    if ('declaration' in target) {
      const name = ts.getNameOfDeclaration(target.declaration);
      const s = name && checker.getSymbolAtLocation(name);
      if (!s) throw new Error('ast_calls: 宣言の記号が見つからない（名前のある関数・変数・欄の宣言を渡す）');
      return resolveAlias(s)!;
    }
    if ('global' in target) {
      const s = checker.resolveName(target.global, undefined, ts.SymbolFlags.Value, false);
      if (!s) throw new Error(`ast_calls: 大域の ${target.global} が見つからない`);
      return s;
    }
    const sf = program.getSourceFile(resolve(REPO_ROOT, target.file));
    const mod = sf && checker.getSymbolAtLocation(sf);
    const exported = mod && checker.getExportsOfModule(mod).find((x) => x.name === target.name);
    // export していない最上位の関数・クラス・変数
    const local = sf?.statements
      .flatMap((st) => (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) ? [st.name] : ts.isVariableStatement(st) ? st.declarationList.declarations.map((d) => d.name) : []))
      .find((n): n is ts.Identifier => !!n && ts.isIdentifier(n) && n.text === target.name);
    const s = exported ?? (local && checker.getSymbolAtLocation(local));
    if (!s) throw new Error(`ast_calls: ${target.file} に export ${target.name} が無い（組のファイルか、名前を確かめる）`);
    return resolveAlias(s)!;
  }

  function references(target: Target): Site[] {
    const s = targetSymbol(target);
    const decls = new Set(s.declarations ?? []);
    const names = new Set([s.name, 'global' in target ? target.global : 'name' in target ? target.name : s.name]);
    for (const d of decls) {
      const name = ts.getNameOfDeclaration(d);
      if (name && ts.isIdentifier(name)) names.add(name.text);
    }
    return find(decls, names).map(({ name, viaAlias }): Site => {
      if (ts.isShorthandPropertyAssignment(name.parent)) return { ...place(name), kind: 'value' };
      const { kind, node } = classify(referenceExpr(name));
      return { ...place(node), kind: viaAlias && kind === 'call' ? 'alias-call' : kind };
    }).sort(byPlace);
  }

  function stringValues(expr: ts.Expression): string[] | undefined {
    const type = checker.getTypeAtLocation(expr);
    const parts = type.isUnion() ? type.types : [type];
    return parts.every((t) => t.isStringLiteral()) ? parts.map((t) => (t as ts.StringLiteralType).value) : undefined;
  }

  function possibleStrings(expr: ts.Expression, { as = 'value', open }: { as?: 'value' | 'element' | 'key'; open?: (o: ts.Expression) => boolean } = {}): string[] | undefined {
    type Got = string[] | undefined;
    const all = (parts: Got[]): Got => (parts.every((x) => x) ? [...new Set(parts.flat() as string[])] : undefined);
    const busy = new Set<string>();
    /** 同じ問いの途中で同じ問いに戻ったら（循環）、その道は何も足さない。深すぎれば解けない */
    const once = (n: ts.Node, what: string, depth: number, f: () => Got): Got => {
      const key = `${n.getSourceFile().fileName}:${n.pos}:${what}`;
      if (depth > 12) return undefined;
      if (busy.has(key)) return [];
      busy.add(key);
      try {
        return f();
      } finally {
        busy.delete(key);
      }
    };
    const declOf = (id: ts.Identifier) => resolveAlias(checker.getSymbolAtLocation(id))?.declarations?.[0];
    const forOf = (d: ts.VariableDeclaration) => (ts.isVariableDeclarationList(d.parent) && ts.isForOfStatement(d.parent.parent) && d.parent.parent.initializer === d.parent ? d.parent.parent : undefined);
    const constant = (d: ts.VariableDeclaration) => ts.isVariableDeclarationList(d.parent) && (d.parent.flags & ts.NodeFlags.Const) !== 0;
    const objectCall = (e: ts.Expression, name: string) => {
      const c = unwrap(e);
      return ts.isPropertyAccessExpression(c) && c.name.text === name && ts.isIdentifier(c.expression) && c.expression.text === 'Object';
    };
    /** 名前のある関数の呼び出しの引数（値として外へ出る関数は、呼ぶ所を全部は見られないので undefined） */
    const callArgs = (fn: ts.SignatureDeclaration, index: number): ts.Expression[] | undefined => {
      const named = namedFunction(fn);
      if (!named) return undefined;
      const args: ts.Expression[] = [];
      for (const hit of find(new Set([named.decl]), [named.name])) {
        const { kind, node } = classify(referenceExpr(hit.name));
        if (kind !== 'call' || !ts.isCallExpression(node)) return undefined;
        const arg = node.arguments[index];
        if (!arg || ts.isSpreadElement(arg)) return undefined;
        args.push(arg);
      }
      return args;
    };
    /** 関数が返す式（アロー関数の本体・return） */
    const returned = (fn: ts.FunctionLikeDeclaration): ts.Expression[] => {
      if (fn.body && !ts.isBlock(fn.body)) return [fn.body];
      const out: ts.Expression[] = [];
      const visit = (n: ts.Node) => {
        if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
        if (!ts.isFunctionLike(n)) ts.forEachChild(n, visit);
      };
      if (fn.body) ts.forEachChild(fn.body, visit);
      return out;
    };
    /** 置き場（変数）の参照（宣言の名前を除く） */
    const uses = (d: ts.VariableDeclaration & { name: ts.Identifier }) => find(new Set([d]), [d.name.text]).map((h) => referenceExpr(h.name));
    const ARRAY_CALLBACKS = new Set(['map', 'flatMap', 'forEach', 'filter', 'some', 'every', 'find']);
    /** 引数 param（[k, v] なら、その at 番目）が受ける値 */
    const parameter = (param: ts.ParameterDeclaration, at: number | undefined, depth: number): Got => {
      const fn = param.parent;
      const index = fn.parameters.indexOf(param);
      const call = fn.parent;
      if ((ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && ts.isCallExpression(call) && call.arguments.includes(fn)) {
        const c = unwrap(call.expression);
        if (index === 0 && ts.isPropertyAccessExpression(c) && ARRAY_CALLBACKS.has(c.name.text)) return element(c.expression, at, depth);
        return undefined;
      }
      if (at !== undefined) return undefined;
      const args = callArgs(fn, index);
      return args && all(args.map((a) => value(a, depth)));
    };
    const value = (e0: ts.Expression, depth: number): Got => {
      const e = unwrap(e0);
      const typed = stringValues(e);
      if (typed || !ts.isIdentifier(e)) return typed;
      const d = declOf(e);
      if (!d) return undefined;
      return once(d, 'value', depth, () => {
        if (ts.isVariableDeclaration(d)) {
          const loop = forOf(d);
          if (loop) return element(loop.expression, undefined, depth + 1);
          return constant(d) && d.initializer ? value(d.initializer, depth + 1) : undefined;
        }
        if (ts.isBindingElement(d) && ts.isArrayBindingPattern(d.parent)) {
          const at = d.parent.elements.indexOf(d);
          const owner = d.parent.parent;
          const loop = ts.isVariableDeclaration(owner) ? forOf(owner) : undefined;
          if (loop) return element(loop.expression, at, depth + 1);
          return ts.isParameter(owner) ? parameter(owner, at, depth + 1) : undefined;
        }
        return ts.isParameter(d) ? parameter(d, undefined, depth + 1) : undefined;
      });
    };
    /** 配列の literal の at 番目 */
    const tupleAt = (e0: ts.Expression, at: number, depth: number): Got => {
      const e = unwrap(e0);
      const el = ts.isArrayLiteralExpression(e) ? e.elements[at] : undefined;
      return el && !ts.isSpreadElement(el) ? value(el, depth) : undefined;
    };
    /** for…of で回す要素（at があれば、要素の配列の at 番目） */
    const element = (x0: ts.Expression, at: number | undefined, depth: number): Got => {
      const x = unwrap(x0);
      if (at === undefined) {
        const el = checker.getIndexTypeOfType(checker.getTypeAtLocation(x), ts.IndexKind.Number);
        const parts = el && (el.isUnion() ? el.types : [el]);
        if (parts?.every((t) => t.isStringLiteral())) return parts.map((t) => (t as ts.StringLiteralType).value);
      }
      if (ts.isArrayLiteralExpression(x)) return all(x.elements.map((el) => (ts.isSpreadElement(el) ? element(el.expression, at, depth) : at === undefined ? value(el, depth) : tupleAt(el, at, depth))));
      if (ts.isCallExpression(x)) {
        const c = unwrap(x.expression);
        const arg = x.arguments[0];
        if (objectCall(c, 'keys') && arg && at === undefined) return keys(arg, depth);
        if (objectCall(c, 'entries') && arg && at === 0) return keys(arg, depth);
        if (ts.isPropertyAccessExpression(c) && (c.name.text === 'splice' || c.name.text === 'slice') && (!arg || (ts.isNumericLiteral(arg) && arg.text === '0'))) return element(c.expression, at, depth);
        const fn = arg && unwrap(arg);
        if (ts.isPropertyAccessExpression(c) && c.name.text === 'map' && fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) {
          return all(returned(fn).map((r) => (at === undefined ? value(r, depth) : tupleAt(r, at, depth))));
        }
        return undefined;
      }
      if (!ts.isIdentifier(x)) return undefined;
      const d = declOf(x);
      if (!d || !ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name) || forOf(d)) return undefined;
      const store = d as ts.VariableDeclaration & { name: ts.Identifier };
      // 配列の置き場: 最初の値と、push・unshift で足すもの（x = … で入れ直すものも）
      return once(d, `element ${at}`, depth, () =>
        all([
          d.initializer ? element(d.initializer, at, depth + 1) : [],
          ...uses(store).map((u): Got => {
            const p = u.parent;
            if (ts.isBinaryExpression(p) && p.left === u && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) return element(p.right, at, depth + 1);
            if (ts.isPropertyAccessExpression(p) && p.expression === u && (p.name.text === 'push' || p.name.text === 'unshift') && ts.isCallExpression(p.parent) && p.parent.expression === p) {
              return all(p.parent.arguments.map((a) => (ts.isSpreadElement(a) ? element(a.expression, at, depth + 1) : at === undefined ? value(a, depth + 1) : tupleAt(a, at, depth + 1))));
            }
            if (ts.isCallExpression(p) && p.arguments.includes(u as ts.Expression)) return fromLibrary(p) ? [] : undefined;
            return [];
          }),
        ]),
      );
    };
    /** オブジェクトの欄の名前 */
    const keys = (o0: ts.Expression, depth: number): Got => {
      const o = unwrap(o0);
      if (open?.(o)) return ['*'];
      if (ts.isBinaryExpression(o) && (o.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || o.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return all([keys(o.left, depth), keys(o.right, depth)]);
      if (ts.isObjectLiteralExpression(o)) {
        return all(o.properties.map((p): Got => {
          if (ts.isSpreadAssignment(p)) return keys(p.expression, depth);
          if (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name))) return [p.name.text];
          return p.name && ts.isComputedPropertyName(p.name) ? value(p.name.expression, depth) : undefined;
        }));
      }
      // 型で決まる欄（Partial<Record<'A' | 'B', string>> など。文字列の添字のある型・配列は決まらない）
      const t = checker.getNonNullableType(checker.getTypeAtLocation(o));
      const parts = t.isUnion() ? t.types : [t];
      if (parts.every((x) => x.flags & ts.TypeFlags.Object && !checker.getIndexInfoOfType(x, ts.IndexKind.String) && !checker.isArrayType(x) && !checker.isTupleType(x))) return [...new Set(parts.flatMap((x) => x.getProperties().map((s) => s.name)))];
      if (ts.isCallExpression(o) && objectCall(o.expression, 'fromEntries') && o.arguments[0]) return element(o.arguments[0], 0, depth);
      if (!ts.isIdentifier(o)) return undefined;
      const d = declOf(o);
      if (!d || !(ts.isParameter(d) || ts.isVariableDeclaration(d)) || !ts.isIdentifier(d.name)) return undefined;
      const store = d as (ts.ParameterDeclaration | ts.VariableDeclaration) & { name: ts.Identifier };
      return once(d, 'keys', depth, () => {
        if (ts.isVariableDeclaration(store)) return all([store.initializer ? keys(store.initializer, depth + 1) : [], added(store, depth + 1)]);
        const args = callArgs(store.parent, store.parent.parameters.indexOf(store));
        return args && all([...args.map((a) => keys(a, depth + 1)), added(store, depth + 1)]);
      });
    };
    /** 置き場のオブジェクトに足す名前: o[k] = …・o.k = …・o = …・Object.assign(o, …)。関数に渡すなら、その関数の中で足すもの（lib の関数は足さない。本体の見えない関数は解けない） */
    const added = (store: (ts.ParameterDeclaration | ts.VariableDeclaration) & { name: ts.Identifier }, depth: number): Got =>
      once(store, 'added', depth, () =>
        all(find(new Set([store]), [store.name.text]).map((h): Got => {
          const u = referenceExpr(h.name);
          const p = u.parent;
          const write = (n: ts.Node) => ts.isBinaryExpression(n.parent) && n.parent.left === n && n.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
          if (write(u)) return keys((p as ts.BinaryExpression).right, depth + 1);
          if (ts.isElementAccessExpression(p) && p.expression === u) return write(climb(p)) ? value(p.argumentExpression, depth + 1) : [];
          if (ts.isPropertyAccessExpression(p) && p.expression === u) return write(climb(p)) ? [p.name.text] : [];
          if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.arguments?.includes(u as ts.Expression)) {
            if (objectCall(p.expression, 'assign')) return p.arguments[0] === u ? all(p.arguments.slice(1).map((a) => keys(a, depth + 1))) : [];
            if (fromLibrary(p)) return [];
            const fn = calleeFunction(p);
            const param = fn?.parameters[p.arguments.indexOf(u as ts.Expression)];
            return param && ts.isIdentifier(param.name) ? added(param as ts.ParameterDeclaration & { name: ts.Identifier }, depth + 1) : undefined;
          }
          return ts.isReturnStatement(p) || ts.isArrayLiteralExpression(p) || ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || (ts.isArrowFunction(p) && p.body === u) ? undefined : [];
        })),
      );
    return as === 'key' ? keys(expr, 0) : as === 'element' ? element(expr, undefined, 0) : value(expr, 0);
  }

  function methodCalls(wanted: Iterable<string>): MethodSite[] {
    const names = new Set(wanted);
    const out: MethodSite[] = [];
    const typeText = (n: ts.Node) => checker.typeToString(checker.getTypeAtLocation(n));
    const push = (access: ts.Node, receiver: ts.Node, property: string | undefined, computedKey = false) => {
      const { kind, node } = classify(climb(access));
      out.push({ ...place(node), kind: computedKey ? 'computed' : kind === 'new' ? 'call' : kind, property, receiverType: typeText(receiver), receiver });
    };
    for (const name of names) {
      for (const n of byName.get(name) ?? []) {
        const p = n.parent;
        if (ts.isPropertyAccessExpression(p) && p.name === n) push(p, p.expression, name);
        else if (ts.isElementAccessExpression(p) && p.argumentExpression === n) push(p, p.expression, name);
        else if (ts.isBindingElement(p) && (p.propertyName ?? p.name) === n && ts.isObjectBindingPattern(p.parent)) {
          out.push({ ...place(p), kind: 'value', property: name, receiverType: typeText(p.parent), receiver: p.parent });
        }
      }
    }
    for (const access of computed) {
      const values = stringValues(access.argumentExpression);
      if (values) {
        for (const v of values) if (names.has(v)) push(access, access.expression, v);
        continue;
      }
      const receiver = checker.getTypeAtLocation(access.expression);
      const invoked = classify(climb(access)).kind !== 'value';
      if (invoked || [...names].some((name) => receiver.getProperty(name))) push(access, access.expression, undefined, true);
    }
    return out.sort(byPlace);
  }

  function exportedFunctions(pattern: RegExp, { local = false }: { local?: boolean } = {}): ExportedFunction[] {
    const found = new Map<ts.Symbol, ExportedFunction>();
    const callable = (s: ts.Symbol, d: ts.Node) => {
      const t = checker.getTypeOfSymbolAtLocation(s, d);
      return t.getCallSignatures().length > 0 || (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0;
    };
    const add = (s: ts.Symbol, d: ts.Node, name: string, via: { file: string; name: string; member?: string }) => {
      let entry = found.get(s);
      if (!entry) {
        const sf = d.getSourceFile();
        entry = { file: rel(sf), name, line: sf.getLineAndCharacterOfPosition(d.getStart(sf)).line + 1, node: d, exports: [] };
        found.set(s, entry);
      }
      if (!entry.exports.some((e) => e.file === via.file && e.name === via.name && e.member === via.member)) entry.exports.push(via);
    };
    for (const sf of roots) {
      const mod = checker.getSymbolAtLocation(sf);
      if (!mod) continue;
      for (const exp of checker.getExportsOfModule(mod)) {
        const s = resolveAlias(exp);
        const d = s?.declarations?.find((x) => rootSet.has(x.getSourceFile()));
        if (!s || !d) continue;
        const cls = ts.isClassDeclaration(d) ? d : ts.isVariableDeclaration(d) && d.initializer && ts.isClassExpression(d.initializer) ? d.initializer : undefined;
        if (cls) {
          for (const m of cls.members) {
            const ms = m.name && checker.getSymbolAtLocation(m.name);
            const isStatic = ts.canHaveModifiers(m) && ts.getModifiers(m)?.some((k) => k.kind === ts.SyntaxKind.StaticKeyword);
            if (!ms || !isStatic || !(ts.isMethodDeclaration(m) || ts.isPropertyDeclaration(m)) || !pattern.test(ms.name) || !callable(ms, m)) continue;
            add(ms, m, `${s.name === 'default' ? 'default' : (cls.name?.text ?? s.name)}.${ms.name}`, { file: rel(sf), name: exp.name, member: ms.name });
          }
          continue;
        }
        const local = ts.getNameOfDeclaration(d as ts.Declaration);
        const localName = local && ts.isIdentifier(local) ? local.text : s.name;
        if (!pattern.test(exp.name) && !pattern.test(localName)) continue;
        if (!(ts.isFunctionDeclaration(d) || ((ts.isVariableDeclaration(d) || ts.isExportAssignment(d)) && callable(s, d)))) continue;
        add(s, d, localName, { file: rel(sf), name: exp.name });
      }
    }
    if (local) {
      const addLocal = (s: ts.Symbol | undefined, d: ts.Node, name: string) => {
        if (!s || found.has(s)) return;
        const sf = d.getSourceFile();
        found.set(s, { file: rel(sf), name, line: sf.getLineAndCharacterOfPosition(d.getStart(sf)).line + 1, node: d, exports: [] });
      };
      for (const sf of roots) {
        for (const st of sf.statements) {
          if (ts.isFunctionDeclaration(st) && st.name && pattern.test(st.name.text)) addLocal(checker.getSymbolAtLocation(st.name), st, st.name.text);
          if (ts.isVariableStatement(st)) {
            for (const d of st.declarationList.declarations) {
              const s = ts.isIdentifier(d.name) ? checker.getSymbolAtLocation(d.name) : undefined;
              if (s && pattern.test(s.name) && callable(s, d)) addLocal(s, d, s.name);
            }
          }
          const cls = ts.isClassDeclaration(st) ? st : undefined;
          for (const m of cls?.members ?? []) {
            const ms = m.name && checker.getSymbolAtLocation(m.name);
            if (ms && (ts.isMethodDeclaration(m) || ts.isPropertyDeclaration(m)) && pattern.test(ms.name) && callable(ms, m)) addLocal(ms, m, `${cls?.name?.text ?? 'default'}.${ms.name}`);
          }
        }
      }
    }
    return [...found.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  }

  /** 呼ぶ先が lib・node_modules の宣言（Object.entries・JSON.stringify・new Map(x) など。渡しても書き込みに数えない） */
  const fromLibrary = (call: ts.CallExpression | ts.NewExpression) => {
    const callee = unwrap(call.expression);
    const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
    const sf = resolveAlias(checker.getSymbolAtLocation(name))?.declarations?.[0]?.getSourceFile();
    return !!sf && (program.isSourceFileDefaultLibrary(sf) || sf.fileName.includes('/node_modules/'));
  };

  /** 呼ぶ先の関数（本体のあるもの） */
  const calleeFunction = (call: ts.CallExpression | ts.NewExpression): ts.FunctionLikeDeclaration | undefined => {
    const callee = unwrap(call.expression);
    if ((ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) && callee.body) return callee;
    const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
    for (const d of resolveAlias(checker.getSymbolAtLocation(name))?.declarations ?? []) {
      const fn = (ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d) || ts.isPropertyDeclaration(d)) && d.initializer ? unwrap(d.initializer) : d;
      if ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && fn.body) return fn;
    }
    return undefined;
  };
  /** 関数の宣言（記号の宣言になるもの）と名前。名前の無い関数は undefined */
  const namedFunction = (fn: ts.Node): { decl: ts.Node; name: string } | undefined => {
    if ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) && fn.name && ts.isIdentifier(fn.name)) return { decl: fn, name: fn.name.text };
    const p = fn.parent;
    if ((ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && ts.isIdentifier(p.name)) return { decl: p, name: p.name.text };
    return undefined;
  };
  const isUpdate = (n: ts.Node) => (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken);
  const MAX_DEPTH = 3;
  /**
   * 置き場を指す式 refs から、書き込みの場所。関数に渡したら（lib の関数を除く）その引数の書き込みを、関数から返したらその呼び出しの書き込みを、
   * 変数に入れたらその変数の書き込みを、MAX_DEPTH 段までたどる（how に「via 関数」を付ける）。たどれない渡し方は 'escape'
   */
  function writesThrough(refs: readonly ts.Node[], depth: number, via: string): Write[] {
    const writes: Write[] = [];
    const write = (how: string, node: ts.Node) => writes.push({ ...place(node), how: via ? `${how} via ${via}` : how });
    const deeper = (more: readonly ts.Node[], name?: string) => {
      if (depth >= MAX_DEPTH) return false;
      writes.push(...writesThrough(more, depth + 1, name && via ? `${name}, ${via}` : (name ?? via)));
      return true;
    };
    for (const e of refs) {
      const p = e.parent;
      if (ts.isBinaryExpression(p) && p.left === e && ASSIGN_OPS.has(p.operatorToken.kind)) write('assign', p);
      else if (isUpdate(p)) write('assign', p);
      else if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === e) {
        const access = climb(p);
        const q = access.parent;
        const m = memberName(e);
        const use = classify(access);
        if ((ts.isBinaryExpression(q) && q.left === access && ASSIGN_OPS.has(q.operatorToken.kind)) || ts.isDeleteExpression(q) || isUpdate(q)) write('assign-member', q);
        else if (m && MUTATORS.has(m.name) && use.kind !== 'value') write(m.name, use.node);
        else if (!m && ts.isElementAccessExpression(p) && use.kind !== 'value') write('computed', use.node);
      } else if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.arguments?.includes(e as ts.Expression)) {
        if (fromLibrary(p)) continue;
        const fn = calleeFunction(p);
        const i = p.arguments.indexOf(e as ts.Expression);
        const last = fn?.parameters.at(-1);
        const param = fn && (fn.parameters[i] ?? (last?.dotDotDotToken ? last : undefined));
        const name = fn && (namedFunction(fn)?.name ?? '(callback)');
        if (!param || !ts.isIdentifier(param.name) || !deeper(find(new Set([param]), [param.name.text]).map((h) => referenceExpr(h.name)), name!)) write('escape', e);
      } else if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === e)) {
        let fn: ts.Node | undefined = p;
        while (fn && !ts.isFunctionLike(fn)) fn = fn.parent;
        const named = fn && namedFunction(fn);
        const calls = named && find(new Set([named.decl]), [named.name]).map((h) => classify(referenceExpr(h.name))).filter((c) => c.kind === 'call').map((c) => climb(c.node));
        if (!named || !calls || !deeper(calls, named.name)) write('escape', e);
      } else if (ts.isVariableDeclaration(p) && p.initializer === e && ts.isIdentifier(p.name) && via) {
        // 呼び出しの結果を変数に入れた（最初の段の別名は find がたどる）
        if (!deeper(find(new Set([p]), [p.name.text]).map((h) => referenceExpr(h.name)))) write('escape', e);
      } else if (ts.isArrayLiteralExpression(p) || ts.isYieldExpression(p)) write('escape', e);
    }
    const seen = new Set<ts.Node>();
    return writes.filter((w) => !seen.has(w.node) && seen.add(w.node));
  }

  function moduleStores(storeFiles: readonly string[]): Store[] {
    const out: Store[] = [];
    for (const file of storeFiles) {
      const sf = program.getSourceFile(resolve(REPO_ROOT, file));
      if (!sf) throw new Error(`ast_calls: ${file} は組のプログラムに無い`);
      for (const stmt of sf.statements) {
        if (!ts.isVariableStatement(stmt)) continue;
        const flags = stmt.declarationList.flags;
        for (const d of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(d.name)) continue;
          let kind: Store['kind'] | undefined;
          if (flags & ts.NodeFlags.Let) kind = 'let';
          else if (!(flags & (ts.NodeFlags.Const | ts.NodeFlags.Using | ts.NodeFlags.AwaitUsing))) kind = 'var';
          else {
            const type = checker.getTypeAtLocation(d.name);
            const symbolName = type.getSymbol()?.getName();
            if (symbolName === 'Map' || symbolName === 'Set' || symbolName === 'WeakMap' || symbolName === 'WeakSet') kind = symbolName;
            else if (checker.isArrayType(type)) kind = 'array';
            else if (d.initializer && ts.isObjectLiteralExpression(unwrap(d.initializer))) kind = 'object';
          }
          if (!kind) continue;
          const writes = writesThrough(find(new Set([d]), [d.name.text]).map((h) => referenceExpr(h.name)), 0, '');
          if (writes.some((w) => w.owner !== '(top)')) {
            out.push({ file, name: d.name.text, line: sf.getLineAndCharacterOfPosition(d.getStart(sf)).line + 1, kind, node: d, writes });
          }
        }
      }
    }
    return out;
  }

  return { program, checker, files: sorted, references, methodCalls, exportedFunctions, moduleStores, stringValues, possibleStrings };
}
