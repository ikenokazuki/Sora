import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { REPO_ROOT } from '../../../test_fixtures/ast_calls.js';
import { trackingStatusTerms } from '../../../test_fixtures/tracking_vocabulary.js';
import * as browserTrack from './browser_track.js';

/**
 * 種類の検査「描いたページの字の長さより速く増える仕事を、イベントループの上でする」（再監査 7〜8 回目。#222 で、段の名前の正規表現に入った
 * `shipping label.*created` が、160 字までの行の絞りの前に動くようになり、長い 1 行で時間が字数の 2 乗で増えた）。
 * browser_track の export した同期の関数（描いたページの字を読む関数）の全部を、このファイルの正規表現から取った字の並び
 * （「shipping label」など。コードから数える。下の vocabulary）をくり返した 1 行（64KB）と、1 行ずつ並べた本文（64KB。再監査 9 回目: 段の名前だけの
 * 行の続きを数える仕事）で呼ぶ。20 ミリ秒を超えた呼び出しだけ、同じ字数を
 * 64 分の 1 の行 64 回に分けた時間と交互に 5 回ずつ測り、最小どうしを比べて 8 倍を超えたら落とす（字数に比例すれば同じくらい、2 乗で増えれば 64 倍。
 * 同じ長さの時間を比べるので、混んだ機械の割り込みの揺れは両方が受ける）。1 行の時間には上限（1 秒）も置く。
 * async の関数（renderTrackingPage。ブラウザを開く）は、字を読む関数ではないので数えない
 */
const FILE = 'src/services/tracking/carriers/browser_track.ts';
const PARTS = 64;
const SMALL = 1024;
const LARGE = PARTS * SMALL;
const NUMBER = '1Z999AA10123456784';

/**
 * このファイルの正規表現（正規表現の literal と、new RegExp(…) に渡す字。渡す式の中の名前は、このファイルの宣言の初期値までたどる）を | で切った各々で、
 * 記法（.・\s・(・[・* など）の直前にある字の並び（「shipping label」など）。字の並びをくり返すと、そのあとの記法が行の終わりまで読みに行く形を、
 * どの関数もいちばん多く試す（記法の無い語だけの選び肢は、手間が増えない）
 */
function vocabulary(): string[] {
  const sf = ts.createSourceFile(FILE, readFileSync(`${REPO_ROOT}/${FILE}`, 'utf8'), ts.ScriptTarget.Latest, true);
  const sources: string[] = [];
  const initializers = new Map<string, ts.Node>();
  const strings = (node: ts.Node, seen: Set<string>) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) sources.push(node.text);
    if (ts.isIdentifier(node) && initializers.has(node.text) && !seen.has(node.text)) strings(initializers.get(node.text)!, seen.add(node.text));
    ts.forEachChild(node, (child) => strings(child, seen));
  };
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) initializers.set(node.name.text, node.initializer);
    if (ts.isRegularExpressionLiteral(node)) sources.push(node.text.slice(1, node.text.lastIndexOf('/')));
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const built = (node: ts.Node) => {
    if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && node.expression.getText(sf) === 'RegExp') for (const arg of node.arguments ?? []) strings(arg, new Set());
    ts.forEachChild(node, built);
  };
  built(sf);
  const out = new Set<string>();
  for (const source of sources) {
    for (const piece of source.replace(/\\[A-Za-z]/g, '.').split('|')) {
      for (const m of piece.matchAll(/([\p{L}\p{N}][\p{L}\p{N} '’-]*)(?=[^\p{L}\p{N} '’-])/gu)) out.add(m[1].trim());
    }
  }
  return [...out].filter((w) => w.length >= 2);
}

type Reader = (...args: unknown[]) => unknown;
const readers = Object.entries(browserTrack as Record<string, unknown>)
  .filter((entry): entry is [string, Reader] => typeof entry[1] === 'function' && entry[1].constructor.name !== 'AsyncFunction');
/** 引数の並べ方（字を 1 つ受ける関数は字だけ。2 つ受ける関数は、長い字をどちらにも置く） */
const argsOf = (fn: Reader, input: string): unknown[][] => (fn.length >= 2 ? [[input, NUMBER], [NUMBER, input]] : [[input]]);
const line = (word: string, size: number) => `${word} `.repeat(Math.ceil(size / (word.length + 1))).slice(0, size);
/** 字の並びを 1 行ずつ並べた本文（行ごとの仕事が、行の数より速く増えないか。段の名前だけの行が続く進み具合の表示の形） */
const manyLines = (word: string, size: number) => `${word}\n`.repeat(Math.ceil(size / (word.length + 1))).slice(0, size);
function time(fn: Reader, args: unknown[], times = 1): number {
  const t = performance.now();
  for (let i = 0; i < times; i++) fn(...args);
  return performance.now() - t;
}

test('browser_track の字を読む関数の全部が、字の長さに比例する時間で終わる（段の名前・状態の語をくり返した 1 行と、1 行ずつ並べた本文）', () => {
  const words = vocabulary();
  expect(words).toContain('shipping label');
  expect(readers.map(([name]) => name)).toEqual(expect.arrayContaining(['findStatusHeadline', 'pageStatus', 'statusFromText', 'scopedBodyText', 'extractDatedEvents']));
  const slow: string[] = [];
  let checked = 0;
  let worst = 0;
  // 行ごとの本文は、言語と状態ごとに最初の状態の語で作る（段の名前だけの行が続く。行ごとの仕事は語によらないので、全部の語では作らない）
  const terms = [...new Map(trackingStatusTerms().map((t) => [`${t.lang} ${t.status}`, t.term] as const).reverse()).values()];
  const inputs = [...words.map((w) => [w, '1 行', line] as const), ...terms.map((w) => [w, '行ごと', manyLines] as const)];
  for (const [word, shape, make] of inputs) {
    const smallLine = make(word, SMALL);
    const largeLine = make(word, LARGE);
    for (const [name, fn] of readers) {
      const small = argsOf(fn, smallLine);
      for (const [k, large] of argsOf(fn, largeLine).entries()) {
        let tLarge = time(fn, large);
        if (tLarge <= 20) continue;
        // 遅かった呼び出しだけ、片付けたヒープで、短い行の 64 回と交互に 5 回ずつ測り、それぞれの最小を比べる
        checked++;
        Bun.gc(true);
        let tParts = Infinity;
        for (let i = 0; i < 5; i++) {
          tParts = Math.min(tParts, time(fn, small[k], PARTS));
          tLarge = Math.min(tLarge, time(fn, large));
        }
        worst = Math.max(worst, tLarge / tParts);
        const where = `${name}「${word}」（${shape}）: ${SMALL} 字 ${PARTS} 回で ${tParts.toFixed(1)} ms、${LARGE} 字で ${tLarge.toFixed(1)} ms`;
        if (tLarge > 20 && tLarge > 8 * tParts) slow.push(`${where}（${(tLarge / tParts).toFixed(1)} 倍）`);
        if (tLarge > 1_000) slow.push(`${where}（上限 1,000 ms）`);
      }
    }
  }
  console.log(`browser_track の字を読む関数 ${readers.length} 個 × 字の並び ${inputs.length} 個。20 ms を超えて比べた呼び出し ${checked} 個（いちばん大きい比 ${worst.toFixed(1)} 倍）`);
  expect(slow).toEqual([]);
});
