// src/saved_cookie_roundtrip.test.ts が使う、Cookie を出すサイト（cookieSite）と、静的な取得の子プロセス（wreq-js の native と Bun の fetch は、
// 起動時の SSL_CERT_FILE・NODE_EXTRA_CA_CERTS を読むので、テスト用の CA を親が渡す）。
// 子の使い方: write [--no-wreq] … 静的な取得が保存する側（訪れて Cookie を受け、別のホストへの転送も受け、閉じて保存。もう一度訪れて消され、閉じて保存）
//             read <行の JSON のファイル> [--no-wreq] … 保存した行を戻す側（戻して送る Cookie と、サイトが 1 つを消して、閉じたあとに保存し直した行）
// --no-wreq では、wreq-js を読めなくして、代わりのセッション（標準の fetch）で同じことをする

/** 1 回目の訪問（/set）で出す Cookie。属性ごとに 1 つ */
export const SET_COOKIES = [
  'sec=1; Secure; Path=/',
  'pk=1; Path=/app',
  'pth=1; Path=/app',
  'ho=1; HttpOnly; Path=/',
  'ss=1; SameSite=Strict; Path=/',
  'exp=1; Max-Age=86400; Path=/',
  'brief=1; Max-Age=3; Path=/',
  'dom=1; Domain=127.0.0.1; Path=/',
];
/** 1 回目の訪問のあと、brief が切れるまで（ミリ秒） */
export const BRIEF_MS = 3000;
/** 2 回目のホスト（その唯一の Cookie を、2 回目の訪問で消す） */
export const HOST2 = '127.0.0.2';
/** 転送先のホスト B（127.0.0.1 の /hop から転送される。保存した行 KEEP_ROW を前から持ち、ホストだけの Cookie hop を出す） */
export const HOST3 = '127.0.0.3';
/** B のページがスクリプトを読む、別のホスト（third party。Cookie tp を出す。保存しない。画像はブラウザが読まないので、スクリプトにする） */
export const HOST4 = '127.0.0.4';
/** B の、前からある行（この訪問で B に送らず、B は消していない） */
export const KEEP_ROW = [{ name: 'keep', value: '1', domain: HOST3, path: '/' }];
/** 転送の元（127.0.0.1 の /hop）と先（B の /land）が、同じ名前で 2 つの Path に出す Cookie の、行の中身（「値 Path」） */
export const SAME_NAME = { name: 'sn', a: ['a /', 'ad /hop'], b: ['b /', 'bd /land'] };
/** 転送の URL（127.0.0.1 の /hop → B の /land。B のページは HOST4 のスクリプトを読む） */
export const hopUrl = (aOrigin: string, bPort: number | undefined, tpPort: number | undefined) =>
  `${aOrigin}/hop?to=${encodeURIComponent(`http://${HOST3}:${bPort}/land?tp=${encodeURIComponent(`http://${HOST4}:${tpPort}/px`)}`)}`;

const page = `<!doctype html><html><head><title>t</title></head><body><main><p>${'本文です。'.repeat(40)}</p></main></body></html>`;

/** サイト。seen に「スキーム ホスト パス」→ 受けた Cookie を書く */
export function cookieSite(seen: Record<string, string>) {
  return (req: Request): Response => {
    const url = new URL(req.url);
    seen[`${url.protocol.slice(0, -1)} ${url.hostname} ${url.pathname}`] = (req.headers.get('cookie') ?? '').split('; ').filter(Boolean).sort().join(' ');
    const sameName = (rows: string[]) => rows.map((r) => `${SAME_NAME.name}=${r.replace(' ', '; Path=')}`);
    if (url.pathname === '/hop') {
      const headers = new Headers({ location: url.searchParams.get('to') ?? '/' });
      for (const c of sameName(SAME_NAME.a)) headers.append('set-cookie', c);
      return new Response(null, { status: 302, headers });
    }
    const headers = new Headers({ 'content-type': 'text/html; charset=utf-8' });
    if (url.pathname === '/land') {
      headers.append('set-cookie', 'hop=1; Path=/');
      for (const c of sameName(SAME_NAME.b)) headers.append('set-cookie', c);
      const tp = url.searchParams.get('tp');
      return new Response(page.replace('</main>', `</main>${tp ? `<script src="${tp}"></script>` : ''}`), { headers });
    }
    if (url.pathname === '/px') {
      headers.set('content-type', 'text/javascript');
      headers.append('set-cookie', 'tp=1; Path=/; SameSite=None; Secure');
      return new Response('', { headers });
    }
    if (url.pathname === '/set') for (const c of SET_COOKIES) headers.append('set-cookie', c);
    if (url.pathname === '/set-only') headers.append('set-cookie', 'only=1; Path=/');
    // サイトの普通の消し方（同じ Path・Max-Age=0）
    if (url.pathname === '/app/logout') headers.append('set-cookie', 'pth=; Max-Age=0; Path=/app');
    if (url.pathname === '/app/drop') headers.append('set-cookie', 'pk=; Max-Age=0; Path=/app');
    if (url.pathname === '/logout') headers.append('set-cookie', 'only=; Max-Age=0; Path=/');
    return new Response(page, { headers });
  };
}

if (import.meta.main) {
  if (process.argv.includes('--no-wreq')) {
    Bun.plugin({ name: 'no-wreq', setup: (build) => { build.onLoad({ filter: /node_modules\/wreq-js\// }, () => { throw new Error('wreq-js は使えない（テスト）'); }); } });
  }
  const { dbGetTenantCookies, dbSaveTenantCookies } = await import('../db.js');
  const { closeHttpSession, fetchWithSafeRedirects, getOrCreateHttpSession, pickBrowserProfile } = await import('../http_fetcher.js');
  const dir = `${import.meta.dir}/tls/`;
  const seen: Record<string, string> = {};
  const site = cookieSite(seen);
  const tls = Bun.serve({ hostname: '127.0.0.1', port: 0, tls: { cert: Bun.file(`${dir}leaf.pem`), key: Bun.file(`${dir}leaf.key`) }, fetch: site });
  const plain = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: site });
  const plain2 = Bun.serve({ hostname: HOST2, port: 0, fetch: site });
  const plain3 = Bun.serve({ hostname: HOST3, port: 0, fetch: site });
  const plain4 = Bun.serve({ hostname: HOST4, port: 0, fetch: site });
  const get = async (url: string, tenant: string, maxRedirects = 0) => {
    const { response } = await fetchWithSafeRedirects(url, 5000, maxRedirects, undefined, undefined, tenant);
    await response.text();
  };
  const closeAll = async (tenant: string) => {
    for (const host of ['127.0.0.1', HOST2, HOST3]) await closeHttpSession(host, tenant);
  };
  const rowsOf = (tenant: string) => Object.fromEntries(['127.0.0.1', HOST2, HOST3, HOST4].map((h) => [h, dbGetTenantCookies(tenant, h) ?? []]));

  let result: unknown;
  if (process.argv[2] === 'write') {
    const tenant = 'name:cookie-writer';
    dbSaveTenantCookies(tenant, HOST3, KEEP_ROW);
    await get(`https://127.0.0.1:${tls.port}/set`, tenant);
    await get(`http://${HOST2}:${plain2.port}/set-only`, tenant);
    // 127.0.0.1 から B への転送（B がホストだけの Cookie を出す。B は前から行を持つ）
    await get(hopUrl(`http://127.0.0.1:${plain.port}`, plain3.port, plain4.port), tenant, 3);
    const briefSetAt = Date.now();
    await closeAll(tenant);
    await get(`https://127.0.0.1:${tls.port}/app/logout`, tenant);
    await get(`http://${HOST2}:${plain2.port}/logout`, tenant);
    await closeAll(tenant);
    result = { rows: rowsOf(tenant), briefSetAt };
  } else {
    const input: Record<string, Record<string, unknown[]>> = JSON.parse(await Bun.file(process.argv[3]).text());
    const out: Record<string, unknown> = {};
    for (const [writer, rows] of Object.entries(input)) {
      const tenant = `name:cookie-reader-${writer}`;
      for (const [host, list] of Object.entries(rows)) dbSaveTenantCookies(tenant, host, list as never);
      for (const key of Object.keys(seen)) delete seen[key];
      await get(`https://127.0.0.1:${tls.port}/app/x`, tenant);
      await get(`https://127.0.0.1:${tls.port}/other`, tenant);
      await get(`http://127.0.0.1:${plain.port}/other`, tenant);
      await get(`http://${HOST2}:${plain2.port}/x`, tenant);
      // 戻した Cookie を、サイトが消す（同じ Path・Max-Age=0）
      await get(`https://127.0.0.1:${tls.port}/app/drop`, tenant);
      // 戻した Cookie は、ホストだけの Cookie（ほかのホストに送らない）: wreq-js は domain なし、代わりのセッションは domain がそのホスト
      const jar = (await getOrCreateHttpSession('127.0.0.1', pickBrowserProfile(), undefined, tenant)).getAllCookies();
      const hostOnly = jar.every((c) => c.domain === undefined || c.domain === '127.0.0.1');
      await closeAll(tenant);
      out[writer] = { seen: { ...seen }, hostOnly, resaved: rowsOf(tenant) };
    }
    result = out;
  }
  console.log(`RESULT ${JSON.stringify(result)}`);
  tls.stop(true);
  plain.stop(true);
  plain2.stop(true);
  plain3.stop(true);
  plain4.stop(true);
  process.exit(0);
}
