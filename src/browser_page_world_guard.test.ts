import { expect, test } from 'bun:test';
import ts from 'typescript';

/**
 * 種類の検査「ページが大きさを決める値を、上限の前に本体へ読む」（v5 の前の 5 回目の再監査。3 回続けて、別の場所で見つかった）。
 * ページの JavaScript の世界（主の世界）で動かす処理は、ページが関数を作り替えて、大きな値を返す・投げることができ、その値は CDP の返事で本体に届く。
 * そこで、src の次の呼び出しを、コードから全部数えて、ページから切り離した世界（isolatedRealm(…)）で動かすことを求める:
 * - ページで関数を動かす呼び出し（.evaluate・.$eval・.$$eval・.evaluateHandle・.waitForFunction）と、生の CDP の Runtime.evaluate・Runtime.callFunctionOn
 * - スクリーンショット（.screenshot と、生の CDP の Page.captureScreenshot）は、撮る範囲を別の世界で決めて画素の予算を確かめる 1 か所（captureScreenshot）だけ
 * 例外は、下の ALLOWED（「ファイル 囲む関数 呼び出しの一部の字」→ 今の理由）だけ。字は、どれも 1 か所だけに当たること。
 * puppeteer の中の呼び出し（page.$・click・type・select・waitForSelector など）は、ここでは数えない（CDP の返事の上限が抑える。browser_cdp_transport.ts）
 */

const PAGE_WORLD_CALLS = new Set(['evaluate', '$eval', '$$eval', 'evaluateHandle', 'waitForFunction']);
const RAW_CDP: Record<string, Kind> = { 'Runtime.evaluate': 'world', 'Runtime.callFunctionOn': 'world', 'Page.captureScreenshot': 'screenshot' };
type Kind = 'world' | 'screenshot';

const ALLOWED: Record<string, string> = {
  'src/browser_session.ts runActionsOnPage page.evaluate(action.script)': 'evaluate アクション（運用者が SORA_BROWSER_ALLOW_EVALUATE で許したときだけ、呼び出し側のスクリプトを主の世界で動かす）。返事は CDP の返事の上限で抑える',
  'src/services/audio_decode.ts decodeAudioWindows probeInPage': '音声の変換のための空のページ（lockPageOffline で通信も移動もできず、ページのスクリプトが無い）',
  'src/services/audio_decode.ts decodeAudioWindows decodeInPage': '同上（音声の変換のための空のページ）',
  'src/services/audio_decode.ts decodeAudioWindows extractInPage': '同上（返す PCM は、窓の数と長さで決まる大きさ）',
  'src/browser_engine.ts captureScreenshot page.screenshot(': 'ただ 1 つの撮影の場所。撮る範囲を別の世界で決め、画素の予算を確かめてから撮る',
};

function owner(node: ts.Node): string {
  for (let p: ts.Node | undefined = node; p; p = p.parent) {
    if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name) return p.name.getText();
    if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && (ts.isVariableDeclaration(p.parent) || ts.isPropertyAssignment(p.parent))) return p.parent.name.getText();
  }
  return '(top)';
}

type Call = { kind: Kind; at: string; text: string; line: number };

/** src の、検査の対象の呼び出し（「ファイル 囲む関数」と、呼び出しの字） */
async function calls(): Promise<Call[]> {
  const found: Call[] = [];
  for await (const file of new Bun.Glob('src/**/*.ts').scan({ cwd: `${import.meta.dir}/..` })) {
    if (/\.test\.ts$|^src\/test_fixtures\/|^src\/test_preload\.ts$/.test(file)) continue;
    const source = ts.createSourceFile(file, await Bun.file(`${import.meta.dir}/../${file}`).text(), ts.ScriptTarget.Latest, true);
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n)) {
        const callee = n.expression;
        const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
        // 別の世界: isolatedRealm(page).evaluate(…)
        const isolated = ts.isPropertyAccessExpression(callee) && ts.isCallExpression(callee.expression) && callee.expression.expression.getText() === 'isolatedRealm';
        const raw = n.arguments.map((a) => (ts.isStringLiteralLike(a) ? RAW_CDP[a.text] : undefined)).find(Boolean);
        const kind: Kind | undefined = raw ?? (name === 'screenshot' ? 'screenshot' : name && PAGE_WORLD_CALLS.has(name) && !isolated ? 'world' : undefined);
        if (kind) found.push({ kind, at: `${file} ${owner(n)}`, text: n.getText(), line: source.getLineAndCharacterOfPosition(n.getStart()).line + 1 });
      }
      ts.forEachChild(n, visit);
    };
    visit(source);
  }
  return found;
}

const allowedFor = (call: Call) => Object.keys(ALLOWED).filter((key) => key.startsWith(`${call.at} `) && call.text.includes(key.slice(call.at.length + 1)));
const show = (call: Call) => `${call.at} :${call.line} ${call.text.replace(/\s+/g, ' ').slice(0, 70)}`;

test('ページの世界で動かす処理は、別の世界（isolatedRealm）で動かすか、理由のある例外（ALLOWED）だけ', async () => {
  const found = await calls();
  expect(found.filter((call) => call.kind === 'world' && allowedFor(call).length === 0).map(show)).toEqual([]);
});

test('スクリーンショットは、画素の予算を確かめる captureScreenshot の中でだけ撮る', async () => {
  const found = await calls();
  expect(found.filter((call) => call.kind === 'screenshot' && allowedFor(call).length === 0).map(show)).toEqual([]);
});

test('例外（ALLOWED）は、それぞれ今ある 1 か所だけに当たる', async () => {
  const found = await calls();
  // 当たる呼び出しの無くなった例外・広すぎる例外は直す
  const hits = Object.keys(ALLOWED).map((key) => [key, found.filter((call) => allowedFor(call).includes(key)).length] as const);
  expect(hits.filter(([, n]) => n !== 1)).toEqual([]);
});
