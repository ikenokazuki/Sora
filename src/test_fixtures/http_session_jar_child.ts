// src/http_session_jar_cap.test.ts が子プロセスで走らせる。引数 --no-wreq では、wreq-js を読めなくして、代わりのセッション（NativeFetchSession）で同じことをする。
// 1. 続けての取得: 池のセッション（strict の利用者のもの・standard の共有の legacy のもの）に、Cookie の多い応答（1 つの応答に 90 行）を続けて受けさせ、
//    取得のあいだの池のセッションの大きさ（httpSessionSizes の欄ごとの最大）と、育てたあとの取得 1 回（3 回の最小）・閉じる 1 回の同期の時間を、
//    取得の回数 K を変えた 2 つの大きさで出す。
// 2. 同時の取得: 1 人の利用者の K 本（4・32）の取得を、同じ池のキー（最初のホスト 127.0.0.1）で同時に始める（strict は fetchWithSafeRedirects に利用者を渡し、
//    standard は REST の POST /scrape）。どの応答も 90 行で、5 段の転送（段ごとに別のホスト）。閉じたセッションを、セッションの種類の close を包んで全部記録し
//    （上限を超えて閉じたものも、最後に closeHttpSession で閉じたものも）、閉じるときのジャーの数と、閉じる同期の部分（保存のジャーの読み出しから close まで）の
//    本体のスレッドの CPU 時間と、取得のあいだに本体のスレッドが続けて使った CPU 時間（1 ms ごとの刻みのあいだ）の最大を出す。
// 3. HTTP/2（wreq-js のときだけ。標準の fetch は HTTP/2 を話さない）: TLS と HTTP/2 の受け口が、1 つの応答に、ヘッダーの合計の上限（256KiB）に近い数の
//    Set-Cookie を返す。最初のホストの行を保存の上限（savedStateMaxBytes）近くまで埋めてから、1 本・4 本・32 本を同時に取る（転送なし）。記録は 2 と同じ。
// 出力: RESULT {"<水準>": {"sizes", "fetchMs", "closeMs", "conc": {"<K>": 記録}, "h2"?: {"<K>": 記録}, "row"?: 戻した行の Cookie の数, "h2Lines"?: 1 つの応答の行}}
import http2 from 'node:http2';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const noWreq = process.argv.includes('--no-wreq');
if (noWreq) {
  Bun.plugin({ name: 'no-wreq', setup: (build) => { build.onLoad({ filter: /node_modules\/wreq-js\// }, () => { throw new Error('wreq-js は使えない（テスト）'); }); } });
}
const fetcher = await import('../http_fetcher.js');
const { clearThrottledHosts, closeHttpSession, fetchWithSafeRedirects, httpSessionSizes, NativeFetchSession } = fetcher;
const { app } = await import('../index.js');
const { dbSaveTenantCookies, dbGetTenantCookies } = await import('../db.js');
const { limits } = await import('../security/limits.js');

/** 本体のスレッドの CPU 時間（ミリ秒。ほかのプロセスに CPU を取られても増えない） */
const cpu = () => {
  const u = process.threadCpuUsage();
  return (u.user + u.system) / 1000;
};
// 閉じたセッションの記録: 閉じる同期の部分は、保存のためのジャーの読み出し（getAllCookies）から close まで（closePooledHttpSession の中で、その間に待ちは無い）
type Close = { jar: number; cpuMs: number };
const closes: Close[] = [];
const reading = new WeakMap<object, { cpuAt: number; jar: number }>();
const hook = (proto: { getAllCookies: (...a: unknown[]) => unknown[]; close: (...a: unknown[]) => unknown }) => {
  const getAll = proto.getAllCookies;
  const close = proto.close;
  proto.getAllCookies = function (this: object, ...a: unknown[]) {
    const cpuAt = cpu();
    const jar = getAll.apply(this, a);
    reading.set(this, { cpuAt, jar: jar.length });
    return jar;
  };
  proto.close = function (this: object, ...a: unknown[]) {
    const read = reading.get(this);
    if (read) closes.push({ jar: read.jar, cpuMs: cpu() - read.cpuAt });
    reading.delete(this);
    return close.apply(this, a);
  };
};
hook(NativeFetchSession.prototype as never);
if (!noWreq) hook((await import('wreq-js')).Session.prototype as never);

/** 刻み（1 ms）のあいだに、本体のスレッドが続けて使った CPU 時間の最大を測る */
const cpuBlockDuring = async <T>(fn: () => Promise<T>): Promise<{ value: T; blockMs: number }> => {
  let longest = 0;
  let last = cpu();
  const tick = setInterval(() => {
    const now = cpu();
    longest = Math.max(longest, now - last);
    last = now;
  }, 1);
  try {
    const value = await fn();
    return { value, blockMs: Math.max(longest, cpu() - last) };
  } finally {
    clearInterval(tick);
  }
};

/** 1 つの応答の Set-Cookie の行（HTTP/1.1 では、wreq-js は 1 つの応答のヘッダーを 100 個未満まで受ける） */
const PER = 90;
const [K1, K2] = [5, 50];
/** 同時の取得の本数と、その取得の転送の段の数 */
const CONC = [4, 32];
const CONC_HOPS = 5;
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
    // lines・conc: 最初のホストは毎回同じ 90 個（保存から戻す分を 90 個に保つ）、転送先は、どれも新しい 90 個。chars: 1 段の転送先が、300 字の新しい 90 個
    const hops = scene === 'lines' ? 4 : scene === 'conc' ? CONC_HOPS : 1;
    if (scene !== 'chars' && k === 0) for (let i = 0; i < PER; i++) headers.append('set-cookie', `a${i}=${id}; Path=/`);
    if (k > 0) for (let i = 0; i < PER; i++) headers.append('set-cookie', `h${id}_${k}_${i}=${scene === 'chars' ? 'x'.repeat(300) : '1'}; Path=/`);
    if (k < hops) {
      headers.set('location', `http://${hopHost(hopNo++)}:${server.port}/?s=${scene}&k=${k + 1}&id=${id}`);
      return new Response(null, { status: 302, headers });
    }
    if (scene === 'conc') headers.set('content-type', 'text/html');
    return new Response(scene === 'conc' ? `<html><body><main><p>page ${id} ${'text '.repeat(30)}</p></main></body></html>` : 'ok', { headers });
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

type Run = { ok: number; failures: string[]; closes: Close[]; blockMs: number };
/** K 本を同時に取り、終わったら残りのセッションも閉じる。閉じたセッションを全部記録する */
const concurrently = async (k: number, one: (i: number) => Promise<boolean>, closeRest: () => Promise<void>): Promise<Run> => {
  clearThrottledHosts();
  closes.length = 0;
  const { value: settled, blockMs } = await cpuBlockDuring(async () => {
    const all = await Promise.allSettled(Array.from({ length: k }, (_, i) => one(i)));
    await closeRest();
    return all;
  });
  const failures = settled.flatMap((r) => (r.status === 'rejected' ? [String((r.reason as Error)?.message ?? r.reason).slice(0, 160)] : r.value ? [] : ['本文が欠けた']));
  return { ok: k - failures.length, failures: failures.slice(0, 3), closes: closes.splice(0), blockMs };
};

const result: Record<string, Record<string, unknown>> = {};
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

  // 同時の取得（同じ池のキー）。strict は利用者を渡した取得、standard は REST（鍵なしの呼び出しは legacy の利用者）
  const conc: Record<number, Run> = {};
  for (const k of [0, ...CONC]) {
    // 0: 準備（最初の REST の要求が読み込むものを、測る前に読み込む）。記録しない
    const tenantId = level === 'strict' ? `name:conc-${k}` : 'legacy';
    const url = (i: number) => `http://127.0.0.1:${server.port}/?s=conc&id=c${k}x${i}`;
    conc[k] = await concurrently(k || 1, level === 'strict'
      ? async (i) => (await (await fetchWithSafeRedirects(url(i), 20_000, CONC_HOPS, undefined, undefined, tenantId)).response.text()).includes(`page c${k}x${i}`)
      : async (i) => {
        const res = await app.request('/scrape', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: url(i), mode: 'fast', noCache: true }) });
        const body = await res.text();
        if (res.status !== 200) throw new Error(`REST ${res.status} ${body.slice(0, 120)}`);
        return body.includes(`page c${k}x${i}`);
      }, () => closeHttpSession('127.0.0.1', tenantId));
  }
  delete conc[0];
  result[level] = { sizes, fetchMs, closeMs, conc };
}
server.stop(true);

// HTTP/2（wreq-js のときだけ）
if (!noWreq) {
  const tls = join(import.meta.dir, 'tls');
  /** wreq-js（Chrome の名乗り）が HTTP/2 で受けるヘッダーの合計（RFC 7541 の数え方: 名前 + 値 + 32）の上限。超える応答は、要求の失敗になる */
  const H2_HEADER_LIST_MAX = 256 * 1024;
  // 1 つの応答の Set-Cookie: 名前は応答の番号と行の番号（36 進）、値は空。上限の 95% まで
  let responseNo = 0;
  const linesFor = (n: number) => {
    const lines: string[] = [];
    let size = 0;
    for (let i = 0; ; i++) {
      const line = `${n.toString(36)}_${i.toString(36)}=`;
      if (size + 'set-cookie'.length + line.length + 32 > H2_HEADER_LIST_MAX * 0.95) return lines;
      size += 'set-cookie'.length + line.length + 32;
      lines.push(line);
    }
  };
  const h2 = http2.createSecureServer({ cert: readFileSync(join(tls, 'leaf.pem')), key: readFileSync(join(tls, 'leaf.key')), maxSendHeaderBlockLength: 1024 * 1024, maxHeaderListPairs: 100_000, maxSessionMemory: 256, settings: { maxHeaderListSize: 4 * 1024 * 1024 } });
  let h2Lines = 0;
  h2.on('stream', (stream: http2.ServerHttp2Stream) => {
    const lines = linesFor(responseNo++);
    h2Lines = lines.length;
    stream.respond({ ':status': 200, 'set-cookie': lines, 'content-type': 'text/plain' });
    stream.end('ok');
  });
  await new Promise<void>((resolve) => h2.listen(0, '127.0.0.1', resolve));
  const port = (h2.address() as { port: number }).port;
  for (const level of ['strict', 'standard'] as const) {
    process.env.SORA_ISOLATION = level;
    const runs: Record<number, Run> = {};
    let row = 0;
    for (const k of [1, ...CONC]) {
      const tenantId = `name:h2-${level}-${k}`;
      // 最初のホストの行を、保存の 1 行の上限（savedStateMaxBytes）の近くまで埋める（いちばん短い形の Cookie）
      const cookie = (i: number) => ({ name: `r${i}`, value: '', path: '/' });
      const count = Math.floor((limits().savedStateMaxBytes - 2) / (JSON.stringify(cookie(99_999)).length + 1));
      dbSaveTenantCookies(tenantId, '127.0.0.1', Array.from({ length: count }, (_, i) => cookie(i)));
      row = dbGetTenantCookies(tenantId, '127.0.0.1')?.length ?? 0;
      runs[k] = await concurrently(k, async () => (await (await fetchWithSafeRedirects(`https://127.0.0.1:${port}/`, 20_000, 0, undefined, undefined, tenantId)).response.text()) === 'ok', () => closeHttpSession('127.0.0.1', tenantId));
    }
    Object.assign(result[level], { h2: runs, row, h2Lines });
  }
  h2.close();
}
console.log(`RESULT ${JSON.stringify(result)}`);
process.exit(0);
