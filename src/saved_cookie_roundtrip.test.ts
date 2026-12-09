import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { closeSharedBrowser, resolveChromiumPath } from './browser_engine.js';
import { dbGetTenantCookies, dbSaveTenantCookies, type PersistedCookie } from './db.js';
import { scrapeUrl } from './scraper.js';
import { project } from './test_fixtures/ast_calls.js';
import { BRIEF_MS, cookieSite, HOST2, HOST3, HOST4, hopUrl, KEEP_ROW, SAME_NAME } from './test_fixtures/cookie_roundtrip_child.js';

/**
 * 保存した Cookie（domain_cookies_v2）の属性と範囲の往復の検査（v5 の前の 3〜5 回目の再監査と同じ種類）。
 *
 * 1. Cookie の行を読む・書く DB の関数（db.ts の中で domain_cookies_v2 を使う関数と、それを呼ぶ関数）の呼び出し・参照を、型検査器
 *    （test_fixtures/ast_calls.ts）で全部数える（別名の import・名前空間・値として渡す・別名に入れる形も）。場所ごとに、下の SITES に、
 *    書く側・読む側の名前か、属性を扱わない理由を書く。新しい場所は、SITES に足すまで落ちる。
 * 2. 書く側（ブラウザ・静的な取得の wreq-js・代わりのセッション）× 読む側（同じ 3 つ）の全部の組で、同じ表（EXPECT_ROW・EXPECT_SENT）のとおりかを確かめる:
 *    書く側は、サイトの Cookie を受けて保存し、もう一度開いて（保存から戻して）サイトに消された Cookie を保存から外す。読む側は、その行を戻して、
 *    どのパス・スキームに送るかと、サイトが 1 つを消したあとに保存し直した行を見る。
 *    書く側は、127.0.0.1 から B（HOST3。前から行 KEEP_ROW を持つ）への転送も受ける。B が出したホストだけの Cookie は B の行にだけ入り、
 *    B の前からの行は残り（B は消していない）、B のページが読む別のホスト（HOST4）の Cookie は、どの行にも入らない。
 *    転送の元と先は、同じ名前の Cookie を 2 つの Path に出す（SAME_NAME）。それぞれの行には、自分が出した 2 つだけが、そのまま入る。
 * 静的な取得は、子プロセス（test_fixtures/cookie_roundtrip_child.ts。https はテスト用の CA）、ブラウザは本物の Chromium（http の 127.0.0.1。
 * Chromium は、ループバックの http も secure の Cookie を受けて送る）。
 * 見ないもの: ブラウザが戻した Cookie を、ほかのホスト（サブドメイン）に送らないこと（127.0.0.1 にはサブドメインが無い。CDP の setCookie に
 * 先頭のドットの無い domain を渡すと、ホストだけの Cookie になる）。wreq-js のジャーに戻した Cookie の期限（ジャーに期限を戻せない。
 * 読むときに期限の過ぎたものは戻さず、保存し直すときは保存していた期限で書く）。
 */

const ROOT = `${import.meta.dir}/../`;
type Jar = 'browser' | 'wreq' | 'native';
/** 「ファイル 関数 呼ぶ関数」→ 書く側・読む側か、属性を扱わない理由 */
const SITES: Record<string, { writes: Jar[] } | { reads: Jar[] } | { reason: string }> = {
  'src/http_fetcher.ts closePooledHttpSession dbSaveTenantCookies': { writes: ['wreq', 'native'] },
  'src/http_fetcher.ts createPooledHttpSession dbGetTenantCookies': { reads: ['wreq', 'native'] },
  'src/http_fetcher.ts closePooledHttpSession dbGetTenantCookies': { reason: '上の書く側（wreq・native）の一部。このセッションが変えた Cookie を、いまの行に重ねるために読む' },
  'src/browser_stealth.ts renderWithStealthBrowser dbGetTenantCookies': { reads: ['browser'] },
  'src/browser_stealth.ts renderWithStealthBrowser dbSaveTenantCookies': { writes: ['browser'] },
  'src/browser_stealth.ts renderWithStealthBrowser dbGetTenantCookies #2': { reason: '上の書く側（browser）の一部。戻していない行（転送先など）に、ブラウザで変わった Cookie を重ねるために読む' },
  'src/browser_stealth.ts renderWithStealthBrowser dbDeleteTenantSession': { reason: 'エラーの画面・確認の画面のあと、そのホストの行を丸ごと消す（属性を書かない）' },
  'src/cache.ts sweepExpiredEntries dbPurgeStaleSavedState': { reason: '期限を過ぎた行を、全員ぶん丸ごと消す（属性を書かない）' },
};

const parse = (file: string) => ts.createSourceFile(file, readFileSync(ROOT + file, 'utf8'), ts.ScriptTarget.Latest, true);
const calledName = (node: ts.CallExpression) => (ts.isIdentifier(node.expression) ? node.expression.text : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : undefined);

/** db.ts の、Cookie の行を読む・書く関数（domain_cookies_v2 を書く関数と、それを呼ぶ関数を、増えなくなるまで） */
function cookieRowFunctions(): Set<string> {
  const source = parse('src/db.ts');
  const bodies = new Map<string, ts.Node>();
  source.forEachChild((n) => {
    if (ts.isFunctionDeclaration(n) && n.name && n.body) bodies.set(n.name.text, n.body);
  });
  const found = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, body] of bodies) {
      if (found.has(name)) continue;
      let hit = false;
      const look = (n: ts.Node) => {
        if (ts.isStringLiteralLike(n) && n.text.includes('domain_cookies_v2')) hit = true;
        if (ts.isCallExpression(n) && found.has(calledName(n) ?? '')) hit = true;
        ts.forEachChild(n, look);
      };
      look(body);
      if (hit) {
        found.add(name);
        grew = true;
      }
    }
  }
  return found;
}

/** db.ts の外から、その関数を呼ぶ・参照する場所（「ファイル 関数 呼ぶ関数」。呼び出しでない参照は、後ろに（種類）。同じ関数の中の 2 つ目からは ` #n`） */
function cookieRowCalls(): string[] {
  const p = project();
  const sites: string[] = [];
  for (const name of cookieRowFunctions()) {
    for (const s of p.references({ file: 'src/db.ts', name })) {
      if (s.file === 'src/db.ts') continue;
      const key = `${s.at} ${name}${s.kind === 'call' || s.kind === 'alias-call' ? '' : ` (${s.kind})`}`;
      const n = sites.filter((x) => x === key || x.startsWith(`${key} #`)).length;
      sites.push(n === 0 ? key : `${key} #${n + 1}`);
    }
  }
  return sites;
}

describe('保存した Cookie の行を読む・書く場所の一覧', () => {
  test('呼び出しは、すべて SITES にある（書く側・読む側か、理由）。SITES のどの行も、ちょうど 1 か所に当たる', () => {
    const sites = cookieRowCalls();
    expect(cookieRowFunctions().has('dbSaveTenantCookies')).toBe(true);
    expect(sites.filter((s) => !(s in SITES))).toEqual([]);
    expect(Object.keys(SITES).filter((k) => sites.filter((s) => s === k).length !== 1)).toEqual([]);
  });
});

type Row = Record<string, PersistedCookie[]>;
type Seen = Record<string, string>;

/** 書いた行（127.0.0.1）の Cookie ごとの期待。c は行の Cookie（無ければ undefined） */
const EXPECT_ROW: Record<string, (c: PersistedCookie | undefined, at: { briefSetAt: number; resaved: boolean }) => boolean> = {
  sec: (c) => c?.secure === true,
  pk: (c, at) => (at.resaved ? c === undefined : c?.path === '/app'), // 読む側では、サイトが消す（/app/drop）
  pth: (c) => c === undefined, // 書く側の 2 回目の訪問で、サイトが消した（Path=/app・Max-Age=0）
  ho: (c) => c?.httpOnly === true,
  ss: (c) => c?.sameSite === 'strict',
  exp: (c) => c?.expiresAtMs !== undefined && Math.abs(c.expiresAtMs - (Date.now() + 86_400_000)) < 300_000,
  // 書いたときは短い期限つき（保存の前に切れていれば無い）。読むときには切れていて、戻さず、保存し直さない
  brief: (c, at) => (at.resaved || c === undefined ? c === undefined : c.expiresAtMs !== undefined && c.expiresAtMs <= at.briefSetAt + BRIEF_MS + 2000),
  dom: (c) => c !== undefined && !c.domain?.startsWith('.'),
  [SAME_NAME.name]: (c) => c !== undefined, // 中身（2 つの Path）は rowProblems が見る
};

/** 読む側が送る Cookie（名前の順） */
const EXPECT_SENT: Record<'static' | 'browser', Seen> = {
  static: {
    'https 127.0.0.1 /app/x': 'dom=1 exp=1 ho=1 pk=1 sec=1 sn=a ss=1',
    'https 127.0.0.1 /other': 'dom=1 exp=1 ho=1 sec=1 sn=a ss=1',
    'http 127.0.0.1 /other': 'dom=1 exp=1 ho=1 sn=a ss=1',
    [`http ${HOST2} /x`]: '',
  },
  browser: {
    'http 127.0.0.1 /app/x': 'dom=1 exp=1 ho=1 pk=1 sec=1 sn=a ss=1',
    'http 127.0.0.1 /other': 'dom=1 exp=1 ho=1 sec=1 sn=a ss=1',
  },
};

function rowProblems(label: string, rows: Row, at: { briefSetAt: number; resaved: boolean }): string[] {
  const problems: string[] = [];
  const main = rows['127.0.0.1'] ?? [];
  for (const [name, ok] of Object.entries(EXPECT_ROW)) {
    const c = main.find((x) => x.name === name);
    if (!ok(c, at)) problems.push(`${label} 行の ${name}: ${JSON.stringify(c)}`);
  }
  const sameName = (list: PersistedCookie[]) => list.filter((c) => c.name === SAME_NAME.name).map((c) => `${c.value} ${c.path}`).sort();
  if (JSON.stringify(sameName(main)) !== JSON.stringify(SAME_NAME.a)) problems.push(`${label} 行の ${SAME_NAME.name}（期待 ${JSON.stringify(SAME_NAME.a)}）: ${JSON.stringify(sameName(main))}`);
  const unknown = main.filter((c) => !(c.name in EXPECT_ROW));
  if (unknown.length > 0) problems.push(`${label} 行の知らない Cookie: ${JSON.stringify(unknown)}`);
  if ((rows[HOST2] ?? []).length > 0) problems.push(`${label} ${HOST2} の行（唯一の Cookie を消した）: ${JSON.stringify(rows[HOST2])}`);
  return problems;
}

/** 転送先 B の行（前からの keep と、B が出した hop）と、B のページが読んだ別のホストの行（無い） */
function hopProblems(label: string, rows: Row): string[] {
  const problems: string[] = [];
  const row = (rows[HOST3] ?? []).map((c) => `${c.name}=${c.value} ${c.path}`).sort();
  const want = ['hop=1 /', `${KEEP_ROW[0].name}=${KEEP_ROW[0].value} /`, ...SAME_NAME.b.map((r) => `${SAME_NAME.name}=${r}`)].sort();
  if (JSON.stringify(row) !== JSON.stringify(want)) problems.push(`${label} 転送先 ${HOST3} の行（期待 ${JSON.stringify(want)}。hop・同じ名前の 2 つと、前からの ${KEEP_ROW[0].name}）: ${JSON.stringify(row)}`);
  if ((rows[HOST4] ?? []).length > 0) problems.push(`${label} ページが読んだ別のホスト ${HOST4} の行（保存しない）: ${JSON.stringify(rows[HOST4])}`);
  return problems;
}

function sentProblems(label: string, seen: Seen, kind: 'static' | 'browser'): string[] {
  return Object.entries(EXPECT_SENT[kind]).filter(([key, want]) => seen[key] !== want).map(([key, want]) => `${label} ${key}: ${JSON.stringify(seen[key])}（期待 ${JSON.stringify(want)}）`);
}

const fixtures = join(import.meta.dir, 'test_fixtures');
async function child(args: string[]): Promise<any> {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SSL_CERT_|NODE_EXTRA_CA_CERTS|SORA_FETCH_TRUST_STORE|SORA_PROXY_|SORA_EGRESS_|HTTPS?_PROXY|ALL_PROXY|NO_PROXY)/i.test(k)));
  const proc = Bun.spawn([process.execPath, join(fixtures, 'cookie_roundtrip_child.ts'), ...args], {
    env: {
      ...base, NODE_ENV: 'test', SORA_DB_PATH: ':memory:', SORA_FETCH_ALLOW_PRIVATE_NETWORK: 'true',
      SSL_CERT_FILE: join(fixtures, 'tls', 'ca.pem'), NODE_EXTRA_CA_CERTS: join(fixtures, 'tls', 'ca.pem'),
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const line = out.split('\n').find((l) => l.startsWith('RESULT '));
  if (!line) throw new Error(`子の結果がありません: ${out}\n${err}`);
  return JSON.parse(line.slice('RESULT '.length));
}

const withBrowser = Boolean(resolveChromiumPath());

describe('保存した Cookie の往復（書く側 × 読む側）', () => {
  const prevAllow = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  const seen: Seen = {};
  let plain: ReturnType<typeof Bun.serve>;
  let plain2: ReturnType<typeof Bun.serve>;
  let plain3: ReturnType<typeof Bun.serve>;
  let plain4: ReturnType<typeof Bun.serve>;
  const dir = mkdtempSync(join(tmpdir(), 'sora-cookie-roundtrip-'));
  beforeAll(() => {
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    plain = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: cookieSite(seen) });
    plain2 = Bun.serve({ hostname: HOST2, port: 0, fetch: cookieSite(seen) });
    plain3 = Bun.serve({ hostname: HOST3, port: 0, fetch: cookieSite(seen) });
    plain4 = Bun.serve({ hostname: HOST4, port: 0, fetch: cookieSite(seen) });
  });
  afterAll(async () => {
    plain.stop(true);
    plain2.stop(true);
    plain3.stop(true);
    plain4.stop(true);
    rmSync(dir, { recursive: true, force: true });
    await closeSharedBrowser();
    if (prevAllow === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prevAllow;
  });
  const open = (tenantId: string, url: string) => scrapeUrl({ tenantId, url, mode: 'browser', noCache: true });
  const rowsOf = (tenant: string): Row => Object.fromEntries(['127.0.0.1', HOST2, HOST3, HOST4].map((h) => [h, dbGetTenantCookies(tenant, h) ?? []]));

  test('どの組でも、属性（secure・path・httpOnly・sameSite・期限・ホスト）と、消した Cookie が、表のとおり', async () => {
    const roles = Object.values(SITES);
    const writers = [...new Set(roles.flatMap((r) => ('writes' in r ? r.writes : [])))].filter((j) => withBrowser || j !== 'browser');
    const readers = [...new Set(roles.flatMap((r) => ('reads' in r ? r.reads : [])))].filter((j) => withBrowser || j !== 'browser');

    // 書く側（子の 2 つと、ここのブラウザを同時に）
    const writeBrowser = async () => {
      const tenant = 'name:cookie-writer-browser';
      dbSaveTenantCookies(tenant, HOST3, KEEP_ROW);
      let briefSetAt = 0;
      // 127.0.0.1（と転送先 B）の順と、HOST2 の順は、書く行が重ならないので、同時に（それぞれの順の中は、前の訪問の行を戻して進む）
      await Promise.all([
        (async () => {
          await open(tenant, `http://127.0.0.1:${plain.port}/set`);
          briefSetAt = Date.now();
          // 127.0.0.1 から B への転送（B がホストだけの Cookie を出し、別のホストのスクリプトを読む。B は前から行を持つ）
          await open(tenant, hopUrl(`http://127.0.0.1:${plain.port}`, plain3.port, plain4.port));
          await open(tenant, `http://127.0.0.1:${plain.port}/app/logout`);
        })(),
        (async () => {
          await open(tenant, `http://${HOST2}:${plain2.port}/set-only`);
          await open(tenant, `http://${HOST2}:${plain2.port}/logout`);
        })(),
      ]);
      return { rows: rowsOf(tenant), briefSetAt };
    };
    const written: Record<string, { rows: Row; briefSetAt: number }> = Object.fromEntries(await Promise.all(writers.map(async (w) => [w, w === 'browser' ? await writeBrowser() : await child(['write', ...(w === 'native' ? ['--no-wreq'] : [])])] as const)));
    const problems: string[] = [];
    for (const [w, { rows, briefSetAt }] of Object.entries(written)) problems.push(...rowProblems(`書く側 ${w}:`, rows, { briefSetAt, resaved: false }), ...hopProblems(`書く側 ${w}:`, rows));

    // brief が切れるまで待つ
    const latest = Math.max(...Object.values(written).map((w) => w.briefSetAt));
    await Bun.sleep(Math.max(0, latest + BRIEF_MS + 300 - Date.now()));

    // 読む側（子の 2 つは、全部の書く側の行を受ける。ブラウザは、ここで 1 つずつ）
    const input = join(dir, 'rows.json');
    writeFileSync(input, JSON.stringify(Object.fromEntries(Object.entries(written).map(([w, v]) => [w, v.rows]))));
    // 書く側ごとに、別のポートのサイト（受けた Cookie を分けて見る。Cookie はポートで分かれない）で、同時に
    const readBrowser = async () => Object.fromEntries(await Promise.all(Object.entries(written).map(async ([w, { rows }]) => {
      const tenant = `name:cookie-reader-${w}-browser`;
      const mine: Seen = {};
      const site = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: cookieSite(mine) });
      try {
        for (const [host, list] of Object.entries(rows)) dbSaveTenantCookies(tenant, host, list);
        // 送る Cookie を見る 2 つ（どちらも Cookie を変えない）は同時に。消す訪問は、そのあと
        await Promise.all([open(tenant, `http://127.0.0.1:${site.port}/app/x`), open(tenant, `http://127.0.0.1:${site.port}/other`)]);
        await open(tenant, `http://127.0.0.1:${site.port}/app/drop`);
      } finally {
        site.stop(true);
      }
      return [w, { seen: mine, resaved: rowsOf(tenant) }] as const;
    })));
    const read: Record<string, Record<string, { seen: Seen; hostOnly?: boolean; resaved: Row }>> = Object.fromEntries(await Promise.all(readers.map(async (r) => [r, r === 'browser' ? await readBrowser() : await child(['read', input, ...(r === 'native' ? ['--no-wreq'] : [])])] as const)));

    for (const r of readers) {
      for (const w of writers) {
        const got = read[r]?.[w];
        const label = `${w} → ${r}:`;
        if (!got) {
          problems.push(`${label} 結果なし`);
          continue;
        }
        problems.push(...sentProblems(label, got.seen, r === 'browser' ? 'browser' : 'static'));
        if (got.hostOnly === false) problems.push(`${label} 戻した Cookie がホストだけの Cookie でない`);
        problems.push(...rowProblems(`${label} 保存し直した`, got.resaved, { briefSetAt: written[w].briefSetAt, resaved: true }));
      }
    }
    expect(problems).toEqual([]);
    // 上限は、負荷の高いとき（平均負荷 30 前後）に 60 秒を超えた 1 回の 3 倍。ふだんは 15〜20 秒
  }, 180_000);
});
