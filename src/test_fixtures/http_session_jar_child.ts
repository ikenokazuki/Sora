// src/http_session_jar_cap.test.ts が子プロセスで走らせる。引数 --no-wreq では、wreq-js を読めなくして、代わりのセッション（NativeFetchSession）で同じことをする。
// 池のセッション（strict の利用者のもの・standard の共有の legacy のもの）に、Cookie の多い応答（1 つの応答に 90 行）を続けて受けさせ、
// 取得のあいだの池のセッションの大きさ（httpSessionSizes の欄ごとの最大）と、育てたあとの取得 1 回（3 回の最小）・閉じる 1 回の同期の時間を、
// 取得の回数 K を変えた 2 つの大きさで出す。
// 出力: RESULT {"<水準>": {"sizes": {欄: 最大}, "fetchMs": [K1, K2], "closeMs": [K1, K2]}}
if (process.argv.includes('--no-wreq')) {
  Bun.plugin({ name: 'no-wreq', setup: (build) => { build.onLoad({ filter: /node_modules\/wreq-js\// }, () => { throw new Error('wreq-js は使えない（テスト）'); }); } });
}
const { clearThrottledHosts, closeHttpSession, fetchWithSafeRedirects, httpSessionSizes } = await import('../http_fetcher.js');

/** 1 つの応答の Set-Cookie の行（wreq-js は、1 つの応答のヘッダーを約 100 個まで受ける） */
const PER = 90;
const [K1, K2] = [5, 50];
/** 転送先のホスト（取得ごとに別。ホストごとの間隔〔throttleDomain〕を待たない） */
const hopHost = (n: number) => `127.${1 + Math.floor(n / 250)}.${n % 250}.1`;
let hopNo = 0;
const server = Bun.serve({
  hostname: '0.0.0.0',
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    const scene = url.searchParams.get('s');
    const k = Number(url.searchParams.get('k') ?? 0);
    const id = url.searchParams.get('id');
    const headers = new Headers();
    // lines: 最初のホストは毎回同じ 90 個（保存から戻す分を 90 個に保つ）、4 段の転送先は、どれも新しい 90 個。chars: 1 段の転送先が、300 字の新しい 90 個
    const hops = scene === 'lines' ? 4 : 1;
    if (scene === 'lines' && k === 0) for (let i = 0; i < PER; i++) headers.append('set-cookie', `a${i}=${id}; Path=/`);
    if (k > 0) for (let i = 0; i < PER; i++) headers.append('set-cookie', `h${id}_${k}_${i}=${scene === 'chars' ? 'x'.repeat(300) : '1'}; Path=/`);
    if (k < hops) {
      headers.set('location', `http://${hopHost(hopNo++)}:${server.port}/?s=${scene}&k=${k + 1}&id=${id}`);
      return new Response(null, { status: 302, headers });
    }
    return new Response('ok', { headers });
  },
});

let fetchNo = 0;
const fetchOnce = async (scene: 'lines' | 'chars', tenantId: string | undefined) => {
  clearThrottledHosts();
  const { response } = await fetchWithSafeRedirects(`http://127.0.0.1:${server.port}/?s=${scene}&id=${fetchNo++}`, 20_000, 5, undefined, undefined, tenantId);
  if ((await response.text()) !== 'ok') throw new Error('本文が欠けた');
};
const stallDuring = async (fn: () => Promise<unknown>) => {
  let longest = 0;
  let last = performance.now();
  const tick = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 1);
  try {
    await fn();
  } finally {
    clearInterval(tick);
  }
  return Math.max(longest, performance.now() - last);
};

const result: Record<string, { sizes: Record<string, number>; fetchMs: number[]; closeMs: number[] }> = {};
for (const level of ['strict', 'standard'] as const) {
  process.env.SORA_ISOLATION = level;
  const sizes: Record<string, number> = {};
  const observe = () => {
    for (const s of httpSessionSizes()) for (const [field, n] of Object.entries(s)) sizes[field] = Math.max(sizes[field] ?? 0, n);
  };
  const fetchMs: number[] = [];
  const closeMs: number[] = [];
  for (const [pass, k] of [K1, K2].entries()) {
    // strict は利用者のセッション、standard は利用者を持たない取得の共有のセッション（legacy）
    const tenantId = level === 'strict' ? `name:jar-${pass}` : undefined;
    for (let i = 0; i < k; i++) {
      await fetchOnce('lines', tenantId);
      observe();
    }
    let fetchStall = Infinity;
    for (let i = 0; i < 3; i++) fetchStall = Math.min(fetchStall, await stallDuring(() => fetchOnce('lines', tenantId)));
    fetchMs.push(fetchStall);
    // 閉じる呼び出しの同期の部分（ジャーを読んで、変わった Cookie を保存するまで）
    const started = performance.now();
    const closing = closeHttpSession('127.0.0.1', tenantId);
    closeMs.push(performance.now() - started);
    await closing;
  }
  // 字数の上限: 1 回の取得で 27K 字ずつ（最初のホストは Cookie を出さないので、戻す分は無い）
  for (let i = 0; i < 12; i++) {
    await fetchOnce('chars', level === 'strict' ? 'name:jar-chars' : undefined);
    observe();
  }
  await closeHttpSession('127.0.0.1', level === 'strict' ? 'name:jar-chars' : undefined);
  result[level] = { sizes, fetchMs, closeMs };
}
server.stop(true);
console.log(`RESULT ${JSON.stringify(result)}`);
process.exit(0);
