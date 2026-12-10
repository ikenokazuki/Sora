import { describe, expect, test } from 'bun:test';
import ts from 'typescript';
import { project, REPO_ROOT, type Place } from './test_fixtures/ast_calls.js';

/**
 * 種類の検査の共通の部品 src/test_fixtures/ast_calls.ts の試験（v5 の前の 6 回目の再監査）。
 * 5 回目の検査が字で探して見落とした形を、src/test_fixtures/ast_calls_fixtures/ の小さなモジュールに書き、どれも見つかること・
 * 名前が同じだけの別のもの（control.ts など）は見つからないことを確かめる。最後に、src の本物のプログラムでも動くことを確かめる。
 */

const DIR = 'src/test_fixtures/ast_calls_fixtures';
const fixtures = () => project([`${DIR}/*.ts`]);
/** 「囲む関数 kind 最後の文字列の literal（無ければ字）」 */
const label = (s: Place & { kind?: string; how?: string }) => `${s.owner} ${s.kind ?? s.how} ${[...s.text.matchAll(/'([^']*)'/g)].at(-1)?.[1] ?? s.text}`;

describe('references: export した関数を、どの形で呼んでも・参照しても見つける', () => {
  test('setThing の呼び出し・参照の全部（別名・名前空間・出し直し・既定の import・x[\'f\']・bind/call/apply・値・欄・f<T>・await import）', () => {
    const sites = fixtures().references({ file: `${DIR}/target.ts`, name: 'setThing' });
    expect(sites.every((s) => s.file === `${DIR}/users.ts`)).toBe(true);
    expect(sites.map(label).sort()).toEqual([
      'aliasImport call alias-import',
      'bindCallApply alias-call bound(1)', // bind で作った別名
      'bindCallApply bind bind',
      'bindCallApply call-apply apply',
      'bindCallApply call-apply call',
      'constructor call constructor',
      'direct call class-field-call', // 関数でない欄の初期化の中
      'dynamicImport alias-call dynamic',
      'elementAccess call element-access',
      'generic call generic',
      'keep value setThing', // クラスの欄に入れた
      'localAlias alias-call local-alias',
      'localAlias value setThing',
      'namespaceImport call namespace',
      'objectProperty alias-call object-property',
      'objectProperty value setThing',
      'passedAsValue value setThing',
      'reexported call default-import',
      'reexported call reexport-as',
      'reexported call reexport-star',
      'run alias-call class-field-alias',
      'save call class-field-arrow',
      'value call getter',
    ].sort());
  });

  test('new のクラス・大域の fetch（globalThis.fetch の別名と fetch.call も）', () => {
    const p = fixtures();
    expect(p.references({ file: `${DIR}/target.ts`, name: 'Thing' }).map(label)).toEqual(['construct new new']);
    expect(p.references({ global: 'fetch' }).map(label)).toEqual(['(top) value globalThis.fetch', 'fetchShapes call fetch(url)', 'fetchShapes alias-call get(url)', 'fetchShapes call-apply fetch.call(globalThis, url)']);
  });

  test('export していない関数は、宣言の節（declaration）で指す（別名・ほかの関数の中からの呼び出しも）', () => {
    const p = fixtures();
    const sf = p.program.getSourceFile(`${REPO_ROOT}/${DIR}/local.ts`)!;
    const declaration = sf.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === 'local')!;
    expect(p.references({ declaration }).map(label).sort()).toEqual(['caller alias-call alias', 'caller call direct', 'caller value local', 'viaArrow call local(key)'].sort());
  });

  test('export していない最上位の関数は、ファイルの中の呼び出し・参照を数える（名前のないコールバックの中も）', () => {
    expect(fixtures().references({ file: `${DIR}/local.ts`, name: 'closeEntry' }).map(label)).toEqual([
      'viaTimer call timer',
      'localShapes value closeEntry',
      'localShapes call direct',
      'localShapes alias-call alias',
      'localShapes call-apply call',
    ]);
  });

  test('名前が同じだけの別の関数・欄（control.ts）は数えない。無い export は投げる', () => {
    const p = fixtures();
    expect(p.references({ file: `${DIR}/target.ts`, name: 'setThing' }).filter((s) => s.file.endsWith('control.ts'))).toEqual([]);
    expect(() => p.references({ file: `${DIR}/target.ts`, name: 'noSuchExport' })).toThrow('noSuchExport');
  });
});

test('methodCalls: 名前・literal のキー・定数のキー・bind/call・値・分割代入。キーが literal でない呼び出しは computed', () => {
  const sites = fixtures().methodCalls(['evaluate']);
  expect(sites.map((s) => `${label(s)} ${s.property} ${s.receiverType}`)).toEqual([
    'shapes call property evaluate FakePage',
    'shapes call literal-key evaluate FakePage',
    'shapes call constant-key evaluate FakePage',
    'shapes bind page.evaluate.bind(page) evaluate FakePage',
    'shapes call-apply call evaluate FakePage',
    'shapes computed computed undefined Record<string, (fn: () => unknown) => Promise<unknown>>',
    'shapes value page.evaluate evaluate FakePage',
    'shapes value evaluate evaluate FakePage',
    'run call class-field evaluate FakePage',
  ]);
});

test('exportedFunctions: export { x }・Object.freeze の初期化・static メソッド・export * from を、宣言ごとに 1 つ', () => {
  const found = fixtures().exportedFunctions(/^parse[A-Z]/);
  expect(found.map((f) => `${f.file.replace(`${DIR}/`, '')}#${f.name} ${f.exports.map((e) => `${e.file.replace(`${DIR}/`, '')}#${e.name}${e.member ? `.${e.member}` : ''}`).sort().join(' ')}`)).toEqual([
    'parsers.ts#parseHidden parser_barrel.ts#parseHidden parsers.ts#parseHidden',
    'parsers.ts#parseFrozen parser_barrel.ts#parseFrozen parsers.ts#parseFrozen',
    'parsers.ts#Parsers.parseStatic parser_barrel.ts#Parsers.parseStatic parsers.ts#Parsers.parseStatic',
    'parsers.ts#parsePlain parser_barrel.ts#parseAgain parser_barrel.ts#parsePlain parsers.ts#parsePlain',
  ]);
});

test('exportedFunctions の local: export していない最上位の関数・クラスのメソッドも、exports を空にして足す（7 回目の再監査 C N5）', () => {
  const found = fixtures().exportedFunctions(/^parse[A-Z]/, { local: true });
  expect(found.map((f) => `${f.file.replace(`${DIR}/`, '')}#${f.name} ${f.exports.length}`)).toEqual([
    'parsers.ts#parseHidden 2',
    'parsers.ts#parseFrozen 2',
    'parsers.ts#Parsers.parseStatic 2',
    'parsers.ts#Parsers.parseInstance 0',
    'parsers.ts#parsePlain 3',
    'parsers.ts#parseLocal 0',
  ]);
});

test('moduleStores: 関数から書く最上位の置き場（別名・ほかのファイル・関数に渡す・関数から返す形も）。最上位だけ・読むだけ・lib に渡すだけは出さない', () => {
  const stores = fixtures().moduleStores([`${DIR}/stores.ts`, `${DIR}/target.ts`]);
  expect(stores.map((s) => `${s.name} ${s.kind}: ${s.writes.map((w) => `${w.file.replace(`${DIR}/`, '')} ${label(w)}`).join(', ')}`)).toEqual([
    'memo Map: stores.ts remember set memo.set(key, 1)',
    'counter let: stores.ts remember assign counter++',
    'list array: stores.ts remember push list.push(key)',
    'byKey object: stores.ts remember assign-member byKey[key] = 1',
    'alias Set: stores.ts remember add same.add(key)',
    'viaHelper Map: stores.ts put set via put target.set(key, 1)',
    'viaReturn Map: stores.ts indirect delete via storeOf s.delete(key)',
    'shared Map: users.ts construct set from-another-file',
  ]);
});

test('src の本物のプログラム: 1 回だけ作り、setToCache の書き込みを全部（20 か所より多く）呼び出しとして見つける', () => {
  const p = project();
  expect(project()).toBe(p);
  expect(p.files.some((f) => f.endsWith('.test.ts') || f.startsWith('src/test_fixtures/'))).toBe(false);
  const sites = p.references({ file: 'src/cache.ts', name: 'setToCache' });
  expect(sites.length).toBeGreaterThan(20);
  expect(sites.filter((s) => s.kind !== 'call').map((s) => `${s.at} ${s.kind}`)).toEqual([]);
}, 30_000);
