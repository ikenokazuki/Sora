import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import ts from 'typescript';
import { clearCache } from '../cache.js';
import { ResourceBusyError } from '../errors.js';
import * as httpFetcher from '../http_fetcher.js';
import { egressBusyError } from '../net/egress.js';
import { scrapeUrl } from '../scraper.js';
import { PUBLIC_TENANT_ID } from '../security/tenant_context.js';
import { project } from '../test_fixtures/ast_calls.js';
import { currentCaller, runAsCaller } from '../security/caller.js';
import { withEnv } from '../test_fixtures/env.js';
import { createGeocoder } from './geocoding.js';
import { FxTwitterDetailProvider } from './x_detail.js';
import { getYoutubeChannel, getYoutubeTranscript, type YoutubeDeps } from './youtube.js';

/**
 * 同時に来た同じ照会の合流（single-flight）は、利用者ごと（Yahoo・歌詞・住所・楽曲認識と同じ）。
 * 合流のキーに利用者が無いと、2 人目は 1 人目の照会に合流し、1 人目の予算・枠で動いた結果（1 人目の順番・予算の断りも）を受ける。
 */

/** 2 人が同時に頼んだとき、照会を動かした利用者の一覧 */
async function callersOf(run: () => Promise<unknown>, seen: string[]): Promise<string[]> {
  await Promise.all([runAsCaller('name:alice', run).catch(() => {}), runAsCaller('name:bob', run).catch(() => {})]);
  return [...seen].sort();
}

describe('single-flight の合流は、利用者ごと', () => {
  test('YouTube の字幕（動画の記録の照会）', async () => {
    const seen: string[] = [];
    const deps: YoutubeDeps = {
      fetchWatchPage: async () => {
        seen.push(currentCaller());
        await Bun.sleep(100);
        throw new Error('busy for this caller');
      },
    };
    expect(await callersOf(() => getYoutubeTranscript({ url: 'sfJoinA0001', noCache: true }, deps), seen)).toEqual(['name:alice', 'name:bob']);
  });

  test('YouTube のチャンネル', async () => {
    const seen: string[] = [];
    const deps: YoutubeDeps = {
      fetchFn: (async () => {
        seen.push(currentCaller());
        await Bun.sleep(100);
        return new Response('', { status: 404 });
      }) as unknown as typeof fetch,
    };
    expect(await callersOf(() => getYoutubeChannel({ url: 'UCsfjoin0000000000000001', noCache: true }, deps), seen)).toEqual(['name:alice', 'name:bob']);
  });

  test('利用者を持たない取得（public。GCC・総合判定の商品ページ、国の情報の記事）: 先の利用者の混み合いを、加わった別の利用者に渡さない', async () => {
    const spy = spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string) => {
      const who = currentCaller();
      await Bun.sleep(40); // 2 人目が加わるのを待つ
      if (who === 'name:alice') throw egressBusyError();
      return { finalUrl: url, response: new Response(`<html><head><title>t</title></head><body><p>${'本文 '.repeat(100)}</p></body></html>`, { headers: { 'content-type': 'text/html' } }) };
    }) as never);
    try {
      const run = (caller: string) => runAsCaller(caller, () => scrapeUrl({ url: 'https://example.com/sf-public', tenantId: PUBLIC_TENANT_ID, mode: 'fast', noCache: false })).then((r) => r, (e: unknown) => e);
      const alice = run('name:alice');
      await Bun.sleep(5);
      const bob = run('name:bob');
      expect(await alice).toBeInstanceOf(ResourceBusyError);
      expect(await bob).not.toBeInstanceOf(ResourceBusyError);
    } finally {
      spy.mockRestore();
      clearCache();
    }
  });

  describe('X の個別投稿（FxTwitter）', () => {
    let server: ReturnType<typeof Bun.serve>;
    const seen: string[] = [];
    beforeAll(() => {
      server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        async fetch(request) {
          seen.push(new URL(request.url).pathname);
          await Bun.sleep(100);
          return new Response('', { status: 404 });
        },
      });
    });
    afterAll(() => server.stop(true));

    test('同じ投稿を 2 人が同時に頼むと、それぞれが照会する', async () => {
      const provider = await withEnv(
        { SORA_X_DETAIL_PROVIDER: 'true', SORA_X_DETAIL_BASE_URL: `http://127.0.0.1:${server.port}` },
        () => new FxTwitterDetailProvider(),
      );
      await withEnv({ SORA_FETCH_ALLOW_PRIVATE_NETWORK: 'true' }, () =>
        Promise.all([runAsCaller('name:alice', () => provider.fetchStatus('1900000000000000001')), runAsCaller('name:bob', () => provider.fetchStatus('1900000000000000001'))]),
      );
      expect(seen).toEqual(['/2/status/1900000000000000001', '/2/status/1900000000000000001']);
    });
  });
});

describe('noCache の呼び出しは、同じ利用者のふつうの取得（キャッシュを読む）にまとめない（7 回目の再監査 F7-4）', () => {
  /** 同じ利用者が、ふつうの呼び出しと noCache の呼び出しを同時にしたときの、上流への取得の回数 */
  async function fetchesOf(call: (noCache: boolean, fetchFn: typeof fetch) => Promise<unknown>, answer: () => Response): Promise<number> {
    let n = 0;
    const fetchFn = (async () => {
      n += 1;
      await Bun.sleep(30); // 2 つ目が加わるのを待つ
      return answer();
    }) as unknown as typeof fetch;
    try {
      await runAsCaller('name:alice', () => Promise.all([call(false, fetchFn).catch(() => {}), call(true, fetchFn).catch(() => {})]));
    } finally {
      clearCache();
    }
    return n;
  }

  test('YouTube のチャンネル（ハンドルの対応のキャッシュを読む取得とまとめない）', async () => {
    expect(await fetchesOf((noCache, fetchFn) => getYoutubeChannel({ url: 'UCsfnocache0000000000001', noCache }, { fetchFn }), () => new Response('', { status: 404 }))).toBe(2);
  });

  test('住所・地名の座標（キャッシュを読み直す取得）', async () => {
    const gsi = () => Response.json([{ geometry: { coordinates: [139.746384, 35.673767], type: 'Point' }, properties: { title: '東京都千代田区永田町一丁目５番１号' } }]);
    expect(await fetchesOf((noCache, fetchFn) => createGeocoder({ fetchFn, local: async () => null })('東京都千代田区永田町1-5-1', { noCache }), gsi)).toBe(2);
  });
});

/**
 * 型の検査（v5 の前の 6 回目の再監査）: 取得をまとめる置き場は、まとめた取得の断りを、別の利用者に渡さない。
 * 数えるのは、コードの全部のモジュールの最上位の、Promise を持つ置き場（関数の中から書くもの。ast_calls の moduleStores）と、
 * runWithSingleFlight の呼び出しの全部（ast_calls の references）。どれも次のどちらかであること:
 * - 鍵に、呼んでいる利用者 currentCaller() を入れる（runWithSingleFlight の鍵・Map の set の鍵。鍵の式の中か、鍵の変数の初期化の中）
 * - 置き場に書く関数の catch（catch 節か、.catch(…)・.then(…, 失敗) の関数）が、`instanceof ResourceBusyError` と currentCaller() の両方を見る
 *   （始めた利用者の混み合いを受けたら、自分の取得でやり直す。関税分類モデル・関税率表・FedEx のトークン）
 * 裏の処理・手元の処理は、下の表に、置き場（ファイル＋名前）か呼び出し（ファイル＋囲む関数）ごとに理由を書く。当たらない行は落ちる。
 * 見ないもの: クラスの実例の欄・関数の中の閉包に置いた取得中の Promise（住所データの構築の inflight・Weibo のセッションの inflight）。
 */
const STORE_ALLOWED: Record<string, string> = {
  'src/cache.ts inFlightRequests': 'runWithSingleFlight の置き場。鍵は呼ぶ側（下の runWithSingleFlight の検査）で見る',
  'src/compiled_main.ts children': '実行ファイルの子の役割ごとの入口の表（定数。呼ぶだけで、取得中の Promise を覚えない）',
  'src/http_fetcher.ts wreqModulePromise': 'ライブラリの読み込み（外への取得ではない）',
  'src/http_fetcher.ts httpSessionCreating': '静的な取得のセッションを作るだけ（手元。鍵に tenant が入る）。断るのは全体の上限で、加わった利用者にも同じ断りになる',
  'src/net/egress.ts starting': '外への接続の門番そのものの起動（手元のプロセス）',
  'src/net/egress.ts slotListeners': '同上（門番の待ち受けの口）',
  'src/services/cross_index.ts loading': '待つ人のいない裏の用意（searchCrossIndex は待たずに undefined を返す）。断りは呼んだ利用者に返らず、次の呼び出しで取り直す',
  'src/services/health.ts probeCache': '外部の疎通の確認。失敗（混み合いも）は status: error にして投げない',
  'src/services/hts_archive.ts running': '起動時と 24 時間ごとの裏の確認（呼んだ利用者がいない）',
};
const FLIGHT_ALLOWED: Record<string, string> = {
  'src/services/song_recognition.ts recognizeSong': '鍵の tenantId は REST・MCP の認証が決めた呼んだ利用者（public は渡らない）。枠・外への接続もその tenant で数える',
};

describe('型の検査: 取得をまとめる置き場は、利用者で分けるか、ほかの利用者の混み合いを受けたら取り直す', () => {
  test('最上位の Promise の置き場と runWithSingleFlight の鍵', () => {
    const p = project();
    const callerCalls = p.references({ file: 'src/security/caller.ts', name: 'currentCaller' }).filter((s) => s.kind === 'call' || s.kind === 'alias-call');
    const busyChecks = p.references({ file: 'src/errors.ts', name: 'ResourceBusyError' })
      .filter((s) => ts.isBinaryExpression(s.node.parent) && s.node.parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && s.node.parent.right === s.node);
    const inside = (inner: ts.Node, outer: ts.Node) => inner.getSourceFile() === outer.getSourceFile() && inner.getStart() >= outer.getStart() && inner.end <= outer.end;
    const callsCaller = (n: ts.Node) => callerCalls.some((s) => inside(s.node, n));
    /** n を囲むいちばん外の関数（モジュールの最上位なら undefined） */
    const outermost = (n: ts.Node) => {
      let fn: ts.Node | undefined;
      for (let q: ts.Node | undefined = n.parent; q && !ts.isSourceFile(q); q = q.parent) if (ts.isFunctionLike(q)) fn = q;
      return fn;
    };
    /** 失敗を受ける所（catch 節・.catch(f)・.then(_, f) の f） */
    const catchRegion = (n: ts.Node) => {
      for (let q: ts.Node | undefined = n.parent; q && !ts.isSourceFile(q); q = q.parent) {
        if (ts.isCatchClause(q)) return q;
        if (ts.isFunctionLike(q) && ts.isCallExpression(q.parent) && ts.isPropertyAccessExpression(q.parent.expression)) {
          const { name } = q.parent.expression;
          const at = q.parent.arguments.indexOf(q as ts.Expression);
          if ((name.text === 'catch' && at === 0) || (name.text === 'then' && at === 1)) return q;
        }
      }
      return undefined;
    };
    /** 関数 fn の中に、混み合いと呼んでいる利用者の両方を見る catch があるか（始めた利用者の断りなら取り直す形） */
    const refetches = (fn: ts.Node) => busyChecks.some((s) => {
      const region = inside(s.node, fn) ? catchRegion(s.node) : undefined;
      return !!region && callsCaller(region);
    });
    /** 鍵の式（と、その中の変数の初期化）が currentCaller() を呼ぶか */
    const keyedByCaller = (key: ts.Expression | undefined): boolean => {
      if (!key) return false;
      if (callsCaller(key)) return true;
      let found = false;
      const visit = (n: ts.Node) => {
        if (ts.isIdentifier(n)) {
          for (const d of p.checker.getSymbolAtLocation(n)?.declarations ?? []) if (ts.isVariableDeclaration(d) && d.initializer && callsCaller(d.initializer)) found = true;
        }
        ts.forEachChild(n, visit);
      };
      visit(key);
      return found;
    };

    const problems: string[] = [];
    const usedStores = new Set<string>();
    const stores = p.moduleStores(p.files).filter((s) => /\bPromise</.test(p.checker.typeToString(p.checker.getTypeAtLocation(s.node.name))));
    for (const store of stores) {
      const key = `${store.file} ${store.name}`;
      const writers = store.writes.filter((w) => w.owner !== '(top)' && !/ForTest$|^reset/.test(w.owner));
      const keyed = writers.some((w) => w.how === 'set' && ts.isCallExpression(w.node) && keyedByCaller(w.node.arguments[0]));
      const owned = writers.some((w) => {
        const fn = outermost(w.node);
        return !!fn && refetches(fn);
      });
      if (keyed || owned) continue;
      if (STORE_ALLOWED[key]) usedStores.add(key);
      else problems.push(`${key} (${store.file}:${store.line}): 鍵に currentCaller() が無く、始めた利用者の混み合いで取り直さない`);
    }
    const usedFlights = new Set<string>();
    for (const site of p.references({ file: 'src/cache.ts', name: 'runWithSingleFlight' })) {
      if (site.kind === 'call' && ts.isCallExpression(site.node) && keyedByCaller(site.node.arguments[0])) continue;
      if (FLIGHT_ALLOWED[site.at] && site.kind === 'call') usedFlights.add(site.at);
      else problems.push(`${site.at} :${site.line} ${site.kind}: runWithSingleFlight の鍵に currentCaller() が無い（${site.text.slice(0, 80)}）`);
    }
    expect(problems).toEqual([]);
    // 表を正しく保つ: 当たらない行（直った・消えた）は消す
    expect(Object.keys(STORE_ALLOWED).filter((k) => !usedStores.has(k))).toEqual([]);
    expect(Object.keys(FLIGHT_ALLOWED).filter((k) => !usedFlights.has(k))).toEqual([]);
  });

  /**
   * 7 回目の再監査 F7-4: まとめる取得（runWithSingleFlight の 2 つ目の引数）が noCache で動きを変える（中のキャッシュを読むかを決める）なら、
   * 鍵にも noCache を入れる（noCache の呼び出しが、同じ利用者のふつうの取得にまとまって、中のキャッシュから作った結果を受けない。x_detail の `:nocache`）。
   * 取得の関数・鍵が変数なら、その初期化（関数の宣言も）までたどって noCache の字を探す。noCache の呼び出しがまとめる前に自分で取るなら、下の表に理由を書く。
   */
  test('noCache で動きの変わる取得は、鍵に noCache を入れる（noCache の呼び出しを、ふつうの取得にまとめない）', () => {
    const NOCACHE_FLIGHT_ALLOWED: Record<string, string> = {
      'src/scraper.ts scrapeUrl': 'noCache の呼び出しは useSharedCache が false で、まとめる前に自分で取る（`if (!useSharedCache) return (await tracked()).value`）',
    };
    const p = project();
    /** 式（と、その中の変数・関数の宣言）に noCache の字があるか */
    const mentionsNoCache = (root: ts.Node): boolean => {
      const seen = new Set<ts.Node>();
      const visit = (n: ts.Node): boolean => {
        if (seen.has(n)) return false;
        seen.add(n);
        if (ts.isIdentifier(n)) {
          if (n.text === 'noCache') return true;
          for (const d of p.checker.getSymbolAtLocation(n)?.declarations ?? []) {
            if (d.getSourceFile() !== n.getSourceFile()) continue;
            if ((ts.isVariableDeclaration(d) && d.initializer && visit(d.initializer)) || (ts.isFunctionDeclaration(d) && d.body && visit(d.body))) return true;
          }
          return false;
        }
        return ts.forEachChild(n, visit) ?? false;
      };
      return visit(root);
    };
    const used = new Set<string>();
    const problems: string[] = [];
    for (const site of p.references({ file: 'src/cache.ts', name: 'runWithSingleFlight' })) {
      if (site.kind !== 'call' || !ts.isCallExpression(site.node)) continue; // 呼び出しでない参照は、上の検査が落とす
      const [key, run] = site.node.arguments;
      if (!run || !mentionsNoCache(run) || (key && mentionsNoCache(key))) continue;
      if (NOCACHE_FLIGHT_ALLOWED[site.at]) used.add(site.at);
      else problems.push(`${site.at} :${site.line}: 取得は noCache で動きが変わるのに、鍵に noCache が無い（${site.text.slice(0, 100)}）`);
    }
    expect(problems).toEqual([]);
    expect(Object.keys(NOCACHE_FLIGHT_ALLOWED).filter((k) => !used.has(k))).toEqual([]);
  });
});
