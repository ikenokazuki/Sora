import { describe, expect, test } from 'bun:test';
import ts from 'typescript';
import { REPO_ROOT, enclosingName, project } from '../../test_fixtures/ast_calls.js';

/**
 * 種類の検査「配達済みでない文・ページを、配達済み（24 時間キャッシュ）にする」（再監査 5〜6 回目）。
 * 1. 追跡の状態を決める関数を全部（src/services/tracking の、文字列 1 つを受けて状態か真偽を返す関数。型検査器で数える）、否定・未来・進行の
 *    delivered の文の表で呼び、どれも配達済みにしない。配達済みの文は配達済みにする。
 * 2. 描いた追跡ページを読む関数を全部（同じ所の、export した parse〜Page）、輸送中のページの形（進み具合の表示に「Delivered」の段がある・
 *    「will be delivered」の文・配達できなかった知らせ）で呼び、配達済みにしない。配達済みのページは配達済みにする
 */

const NOT_DELIVERED = [
  'Undelivered', 'Not delivered', 'Not Delivered - Business Closed', 'Could not be delivered', "Wasn't delivered", 'Not yet delivered', 'Has not been delivered',
  'Never delivered', 'Package was not successfully delivered', 'Unable to be delivered', 'Not able to be delivered',
  'Delivery attempted - package could not be successfully delivered', 'Shipment cannot be delivered', 'Shipment can not be delivered',
  "Shipment can't be delivered", 'Will be delivered tomorrow', 'Your package will be delivered by end of day Friday',
  'Scheduled to be delivered on Friday', 'Expected to be delivered by end of day', 'Failed to be delivered', 'Is being delivered',
  'The package is being delivered today',
];
const DELIVERED_EN = ['Delivered', 'DELIVERED', 'Delivered - Signed for by: TARO', 'Your package was delivered', 'Your package has been delivered', 'Delivered, Front door'];
const DELIVERED_JA = ['配達完了', 'お届け完了'];

/** 英語の文を読まない関数（「ファイル 関数」→ 理由）。どれもちょうど 1 つの関数に当たる */
const JAPANESE_ONLY: Record<string, string> = {
  'src/services/tracking/carriers/yamato.ts determineStatus': '国内の会社（ヤマト・佐川・日本郵便・西濃・福山）の日本語の状態のラベルだけを読む',
};

type Fn = (...args: unknown[]) => unknown;
interface Found { at: string; file: string; name: string; exported: boolean; params: string[] }

/** src/services/tracking の、引数の 1 つ目が string で、状態（"delivered" を含む文字列の合併）か真偽を返す関数・メソッド */
function trackingFunctions(): { status: Found[]; pages: Found[] } {
  const p = project();
  const status: Found[] = [];
  const pages: Found[] = [];
  for (const file of p.files.filter((f) => f.startsWith('src/services/tracking/'))) {
    const sf = p.program.getSourceFile(`${REPO_ROOT}/${file}`)!;
    const visit = (node: ts.Node) => {
      const fn = ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node) ? node : undefined;
      if (fn && fn.parameters.length > 0) {
        const signature = p.checker.getSignatureFromDeclaration(fn);
        const first = p.checker.getTypeAtLocation(fn.parameters[0]);
        const ret = signature && p.checker.typeToString(p.checker.getReturnTypeOfSignature(signature), undefined, ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.InTypeAlias);
        const name = fn.name && ts.isIdentifier(fn.name) ? fn.name.text : enclosingName(fn.parameters[0]);
        const exported = ts.isFunctionDeclaration(fn) && !!fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
        const found = { at: `${file} ${name}`, file, name, exported, params: fn.parameters.map((x) => x.name.getText()) };
        if (first.flags & ts.TypeFlags.String && ret) {
          const statusUnion = /"delivered"/.test(ret) && /"in_transit"/.test(ret) && fn.parameters.length === 1;
          const deliveredFlag = ret === 'boolean' && /delivered/i.test(name);
          const pageParser = /^parse\w*Page$/.test(name) && fn.parameters[0].name.getText() === 'html';
          if (statusUnion || deliveredFlag) status.push(found);
          if (pageParser) pages.push(found);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { status, pages };
}

const found = trackingFunctions();
async function load(f: Found): Promise<Fn> {
  const mod = (await import(`${REPO_ROOT}/${f.file}`)) as Record<string, Fn>;
  return mod[f.name];
}
const isDelivered = (r: unknown) => r === 'delivered' || r === true || (typeof r === 'object' && r !== null && (r as { status?: string }).status === 'delivered');

describe('配達済みの判定（追跡の状態を決める関数の全部）', () => {
  test('状態を決める関数と、描いたページを読む関数が見つかり、どれも export されている（試験から呼べる）', () => {
    expect(found.status.length).toBeGreaterThanOrEqual(5);
    expect(found.pages.length).toBeGreaterThanOrEqual(3);
    expect([...found.status, ...found.pages].filter((f) => !f.exported).map((f) => f.at)).toEqual([]);
    expect(Object.keys(JAPANESE_ONLY).filter((key) => found.status.filter((f) => f.at === key).length !== 1)).toEqual([]);
  });

  test('否定・未来・進行の delivered の文を、どの関数も配達済みにしない。配達済みの文は配達済みにする', async () => {
    const wrong: string[] = [];
    for (const f of found.status) {
      const fn = await load(f);
      for (const text of NOT_DELIVERED) for (const t of [text, text.toLowerCase()]) if (isDelivered(fn(t))) wrong.push(`${f.at}: "${t}" を配達済みにした`);
      const positives = f.at in JAPANESE_ONLY ? DELIVERED_JA : f.name === 'saysDelivered' ? DELIVERED_EN : [...DELIVERED_EN, ...DELIVERED_JA];
      for (const t of positives) if (!isDelivered(fn(t))) wrong.push(`${f.at}: "${t}" を配達済みにしなかった`);
    }
    expect(wrong).toEqual([]);
  });
});

const page = (body: string) => `<!DOCTYPE html><html><head><title>Tracking</title></head><body><header><nav>Track</nav></header><main>${body}</main><footer>Copyright</footer></body></html>`;
const DEPARTED = '<ul><li>December 1, 2026 10:00 Departed from Facility, Louisville</li></ul>';
/** 輸送中のページの形（本物の頁の形を、外に出ずに作ったもの） */
const IN_TRANSIT_PAGES: Record<string, string> = {
  'will be delivered の文': page(`<h2>On the Way</h2><p>Your package will be delivered by end of day Friday.</p>${DEPARTED}`),
  '進み具合の表示（段ごとの要素）の後の見出し': page(`<ol class="progress"><li>Label Created</li><li>On the Way</li><li>Out for Delivery</li><li>Delivered</li></ol><h2>In Transit</h2>${DEPARTED}`),
  '進み具合の表示（1 行）': page(`<div>Label Created › In Transit › Out for Delivery › Delivered</div><h1>In Transit</h1>${DEPARTED}`),
  '進み具合の表示（大文字の段）と予定の文': page(`<div>FROM</div><div>WE HAVE YOUR PACKAGE</div><div>IN TRANSIT</div><div>OUT FOR DELIVERY</div><div>DELIVERED</div><p>Scheduled delivery: Friday 12/5 by end of day. Your package is scheduled to be delivered Friday.</p>${DEPARTED}`),
  '配達できなかった知らせ': page(`<h2>Delivery Exception</h2><p>The package cannot be delivered. We will try again.</p>${DEPARTED}`),
  ...Object.fromEntries(NOT_DELIVERED.map((text) => [`見出し「${text}」`, page(`<h1>${text}</h1>${DEPARTED}`)])),
};
const DELIVERED_PAGES: Record<string, string> = {
  '見出し': page('<h1>Delivered</h1><p>Your package was delivered on January 5, 2026 at 10:30 AM.</p><ul><li>January 5, 2026 10:30 Delivered, Front door</li></ul>'),
  '進み具合の表示の後の見出し': page('<ol><li>Label Created</li><li>On the Way</li><li>Out for Delivery</li><li>Delivered</li></ol><h1>Delivered</h1><p>Your package was delivered on January 5, 2026.</p>'),
};

describe('描いた追跡ページの状態（ページを読む関数の全部）', () => {
  const args = (f: Found, html: string) => f.params.map((name) => (name === 'html' ? html : name === 'finalUrl' ? 'https://tracking.example/track' : 'Tracking'));
  test('輸送中のページを配達済みにしない（段の名前の「Delivered」・will be delivered・配達できなかった知らせ）。配達済みのページは配達済みにする', async () => {
    const wrong: string[] = [];
    for (const f of found.pages) {
      const fn = await load(f);
      for (const [name, html] of Object.entries(IN_TRANSIT_PAGES)) if (isDelivered(fn(...args(f, html)))) wrong.push(`${f.at}: ${name} を配達済みにした`);
      for (const [name, html] of Object.entries(DELIVERED_PAGES)) if (!isDelivered(fn(...args(f, html)))) wrong.push(`${f.at}: ${name} を配達済みにしなかった`);
    }
    expect(wrong).toEqual([]);
  });

  test('進み具合の表示と予定の文だけのページは、輸送中（日付の行の Departed）にする', async () => {
    const statuses = await Promise.all(found.pages.map(async (f) => (await load(f))(...args(f, IN_TRANSIT_PAGES['進み具合の表示（大文字の段）と予定の文']))));
    expect(statuses.map((r) => (r as { status?: string } | undefined)?.status)).toEqual(found.pages.map(() => 'in_transit'));
  });
});
