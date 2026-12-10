import { beforeAll, expect, test } from 'bun:test';
import ts from 'typescript';
import { project, type MethodSite } from './test_fixtures/ast_calls.js';

/**
 * 種類の検査「ページが大きさを決める値を、上限の前に本体へ読む」（v5 の前の 5 回目の再監査。6 回目で、書き方を変えると抜ける形を塞いだ）。
 * ページの JavaScript の世界（主の世界）で動かす処理は、ページが関数を作り替えて、大きな値を返す・投げることができ、その値は CDP の返事で本体に届く。
 * そこで、src の次の呼び出し・参照を、型検査器（src/test_fixtures/ast_calls.ts）で全部数える（x['f']・.bind/.call/.apply・値として渡す・分割代入・
 * 文字列の定数のキーも同じものとして数える）:
 * - ページで関数を動かすもの（.evaluate・.$eval・.$$eval・.evaluateHandle・.waitForFunction。受け手は問わない）と、puppeteer の型の
 *   .content()・.jsonValue()・Locator の .map/.filter/.wait/.waitHandle は、ページから切り離した世界（isolatedRealm(…) の Realm）で動かすか、理由のある例外（ALLOWED）だけ
 * - スクリーンショット（puppeteer の .screenshot）は、撮る範囲を別の世界で決めて画素の予算を確かめる 1 か所（captureScreenshot）だけ。PDF（.pdf・.createPDFStream）は、予算が無いので使わない
 * - 生の CDP（puppeteer の型か any の受け手の .send）は、返事の小さい命令（SAFE_CDP）だけ。命令の名前が literal の型でない呼び出し・.send を値として持ち出すものは落とす
 * - 受け手が puppeteer の型の x[k]（キーが literal の型でない）は、何を呼ぶか分からないので落とす
 * puppeteer の中の呼び出し（page.$・click・type・select・waitForSelector・scrollIntoView など）は、ここでは数えない（CDP の返事の上限が抑える。browser_cdp_transport.ts）
 */

const p = project();
const WORLD_ANY = ['evaluate', '$eval', '$$eval', 'evaluateHandle', 'waitForFunction'];
const WORLD_PUPPETEER = ['content', 'jsonValue'];
const WORLD_LOCATOR = ['map', 'filter', 'wait', 'waitHandle'];
const PDF = ['pdf', 'createPDFStream'];
/** 返事が小さく決まっている CDP の命令（{} を返すもの） */
const SAFE_CDP = new Set(['Emulation.setDeviceMetricsOverride', 'Emulation.setLocaleOverride', 'Fetch.enable', 'Fetch.continueRequest', 'Fetch.failRequest']);

type Kind = 'world' | 'screenshot' | 'pdf' | 'cdp' | 'computed';

const ALLOWED: Record<string, string> = {
  'src/browser_session.ts runActionsOnPage page.evaluate(action.script)': 'evaluate アクション（運用者が SORA_BROWSER_ALLOW_EVALUATE で許したときだけ、呼び出し側のスクリプトを主の世界で動かす）。返事は CDP の返事の上限で抑える',
  'src/services/audio_decode.ts decodeAudioWindows probeInPage': '音声の変換のための空のページ（lockPageOffline で通信も移動もできず、ページのスクリプトが無い）',
  'src/services/audio_decode.ts decodeAudioWindows decodeInPage': '同上（音声の変換のための空のページ）',
  'src/services/audio_decode.ts decodeAudioWindows extractInPage': '同上（返す PCM は、窓の数と長さで決まる大きさ）',
  'src/browser_engine.ts captureScreenshot page.screenshot(': 'ただ 1 つの撮影の場所。撮る範囲を別の世界で決め、画素の予算を確かめてから撮る',
};

/** 型の宣言のファイル（any・unknown は 'any'。undefined を外し、合併はどれか 1 つでも当たれば） */
function declaredIn(node: ts.Node): string[] {
  const type = p.checker.getNonNullableType(p.checker.getTypeAtLocation(node));
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return ['any'];
  const parts = type.isUnion() || type.isIntersection() ? type.types : [type];
  return parts.flatMap((t) => [t.aliasSymbol, t.getSymbol()].flatMap((s) => s?.declarations?.map((d) => d.getSourceFile().fileName) ?? []));
}
const invoked = (s: MethodSite) => s.kind === 'call' || s.kind === 'call-apply' || s.kind === 'bind';
/** 受け手が puppeteer の型（any の受け手は、呼び出しだけ。JSON の .content などを数えない） */
const fromPuppeteer = (s: MethodSite) => declaredIn(s.receiver).some((f) => f.includes('/puppeteer-core/') || (f === 'any' && invoked(s)));
/** 受け手が CDP の口（CDPSession・Connection）か any。ConnectionTransport（メッセージの字を運ぶだけ。browser_cdp_transport.ts が上限を当てる）は数えない */
const cdpReceiver = (s: MethodSite) => {
  const type = p.checker.getNonNullableType(p.checker.getTypeAtLocation(s.receiver));
  return (fromPuppeteer(s) && /^(CDPSession|CdpCDPSession|Connection)$/.test(type.getSymbol()?.name ?? '')) || declaredIn(s.receiver).includes('any');
};
/** isolatedRealm(…) が返す Realm（src/browser_engine.ts の型）。puppeteer の同じ名前の Realm（mainRealm など）は当たらない */
const isolated = (s: MethodSite) => {
  const type = p.checker.getNonNullableType(p.checker.getTypeAtLocation(s.receiver));
  return type.aliasSymbol?.name === 'Realm' && type.aliasSymbol.declarations?.some((d) => d.getSourceFile().fileName.endsWith('/src/browser_engine.ts')) === true;
};

type Call = { kind: Kind; at: string; text: string; line: number; why: string };

let cached: Call[] | undefined;
/** src の、検査の対象の呼び出し・参照（4 つの試験で 1 回だけ数える） */
function calls(): Call[] {
  if (cached) return cached;
  const found: Call[] = (cached = []);
  const add = (s: MethodSite, kind: Kind, why: string = s.kind) => found.push({ kind, at: s.at, text: s.text, line: s.line, why });
  for (const s of p.methodCalls([...WORLD_ANY, ...WORLD_PUPPETEER, ...WORLD_LOCATOR, ...PDF, 'screenshot', 'send'])) {
    if (s.kind === 'computed') {
      if (fromPuppeteer(s)) add(s, 'computed', 'キーが literal の型でない');
      continue;
    }
    const name = s.property ?? '';
    if (WORLD_ANY.includes(name)) {
      if (!(s.kind === 'call' && isolated(s))) add(s, 'world');
    } else if (WORLD_PUPPETEER.includes(name) || (WORLD_LOCATOR.includes(name) && /Locator/.test(s.receiverType))) {
      if (fromPuppeteer(s)) add(s, 'world');
    } else if (PDF.includes(name) || name === 'screenshot') {
      if (fromPuppeteer(s)) add(s, name === 'screenshot' ? 'screenshot' : 'pdf');
    } else if (name === 'send' && cdpReceiver(s)) {
      const arg = s.kind === 'call' && ts.isCallExpression(s.node) ? s.node.arguments[0] : undefined;
      const methods = arg && p.stringValues(arg);
      if (!methods) add(s, 'cdp', s.kind === 'call' ? '命令の名前が literal の型でない' : s.kind);
      else for (const m of methods) if (!SAFE_CDP.has(m)) add(s, 'cdp', m);
    }
  }
  return found;
}

// 数えるのは、最初の 1 回だけ重い（型の検査器が src の型を調べる。単独で 4〜12 秒、負荷の高い全件の試験では約 70 秒）。試験の上限（60 秒）の外で、その 3 倍を超えるまで待つ
beforeAll(() => void calls(), 300_000);

const allowedFor = (call: Call) => Object.keys(ALLOWED).filter((key) => key.startsWith(`${call.at} `) && call.text.includes(key.slice(call.at.length + 1)));
const show = (call: Call) => `${call.at} :${call.line} [${call.why}] ${call.text.slice(0, 70)}`;

test('ページの世界で動かす処理は、別の世界（isolatedRealm）で動かすか、理由のある例外（ALLOWED）だけ', () => {
  expect(calls().filter((call) => call.kind === 'world' && allowedFor(call).length === 0).map(show)).toEqual([]);
});

test('スクリーンショットは、画素の予算を確かめる captureScreenshot の中でだけ撮る。PDF は作らない', () => {
  expect(calls().filter((call) => (call.kind === 'screenshot' || call.kind === 'pdf') && allowedFor(call).length === 0).map(show)).toEqual([]);
});

test('生の CDP の命令は、返事の小さいもの（SAFE_CDP）だけ。puppeteer の型を、literal でないキーで引かない', () => {
  expect(calls().filter((call) => (call.kind === 'cdp' || call.kind === 'computed') && allowedFor(call).length === 0).map(show)).toEqual([]);
});

test('例外（ALLOWED）は、それぞれ今ある 1 か所だけに当たる', () => {
  const found = calls();
  // 当たる呼び出しの無くなった例外・広すぎる例外は直す
  const hits = Object.keys(ALLOWED).map((key) => [key, found.filter((call) => allowedFor(call).includes(key)).length] as const);
  expect(hits.filter(([, n]) => n !== 1)).toEqual([]);
});
