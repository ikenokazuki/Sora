import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dbDeleteTenantSession, dbGetTenantCookies, dbSaveTenantCookies } from './db.js';
import { clearThrottledHosts, closeHttpSession, fetchWithSafeRedirects, getOrCreateHttpSession } from './http_fetcher.js';
import { app } from './index.js';

/** 失敗したら true。`expect().rejects` は使わない（Bun で、待ちが長引くことがある） */
const fails = (promise: Promise<unknown>) => promise.then(() => false, () => true);

const profile = 'chrome_142';

/** 転送の k 段目のホスト（k ≥ 1。127.0.1.1 から。最初のホストは 127.0.0.1） */
const hop = (k: number) => `127.0.${1 + Math.floor((k - 1) / 250)}.${((k - 1) % 250) + 1}`;
/** /jar の s 回目の、step 段目の転送先（close-cost の試験のホストと重ならない） */
const jarHop = (s: number, step: number) => hop(400 + s * 2 + step);
/** /carry の id 番の取得の転送先（ほかの試験のホストと重ならない） */
const carryHop = (id: number) => hop(600 + id);
const prevAllow = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
let server: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
  server = Bun.serve({
    hostname: '0.0.0.0',
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      const headers = new Headers();
      if (url.pathname === '/set') headers.append('set-cookie', `c${url.searchParams.get('i')}=v; Path=/`);
      // 覚えの字数の上限（64K 字）を超える量（2,000 字の値を 40 個）
      if (url.pathname === '/big') for (let i = 0; i < 40; i++) headers.append('set-cookie', `b${i}=${'x'.repeat(2000)}; Path=/`);
      // /jar: 最初のホストは毎回同じ名前の 90 個（値は回の番号）、2 段の転送先（回ごとに別のホスト）は、どれも新しい名前の 90 個
      if (url.pathname === '/jar') {
        const s = Number(url.searchParams.get('s'));
        const step = Number(url.searchParams.get('step') ?? 0);
        for (let i = 0; i < 90; i++) headers.append('set-cookie', step === 0 ? `a${i}=s${s}; Path=/` : `h${s}_${step}_${i}=1; Path=/`);
        if (step < 2) {
          headers.set('location', `http://${jarHop(s, step + 1)}:${server.port}/jar?s=${s}&step=${step + 1}`);
          return new Response(null, { status: 302, headers });
        }
        headers.set('content-type', 'text/html');
        return new Response('<html><body><main><p>jar page</p></main></body></html>', { headers });
      }
      // /carry: 最初のホストは f{id} を出して、転送先 X（取得ごとに別）へ。X の 1 段目は need{id} と、ほかの 89 個（1 つ 800 字。2 つの取得の分で、受けた字数の上限・持ち込みの字数の上限を超える。Path が違うので、続きの段には送らない）を出して、
      // 同じ X の 2 段目へ。2 段目は need{id} を、3 段目（最初のホスト）は f{id} を、受けた Cookie に求める（無ければ本文は missing）
      if (url.pathname === '/carry') {
        const id = Number(url.searchParams.get('id'));
        const step = Number(url.searchParams.get('step') ?? 0);
        const sent = req.headers.get('cookie') ?? '';
        const next = (host: string, n: number) => {
          headers.set('location', `http://${host}:${server.port}/carry?id=${id}&step=${n}`);
          return new Response(null, { status: 302, headers });
        };
        if (step === 0) {
          headers.append('set-cookie', `f${id}=1; Path=/`);
          return next(carryHop(id), 1);
        }
        if (step === 1) {
          headers.append('set-cookie', `need${id}=1; Path=/`);
          for (let i = 0; i < 89; i++) headers.append('set-cookie', `junk${id}_${i}=${'v'.repeat(800)}; Path=/junk`);
          return next(carryHop(id), 2);
        }
        if (step === 2) return sent.includes(`need${id}=1`) ? next('127.0.0.1', 3) : new Response('missing need');
        return new Response(sent.includes(`f${id}=1`) ? 'ok' : 'missing first');
      }
      // /hop: n 段の転送（段ごとに別のホスト）。転送先は、同じ名前の Cookie を 2 つの Path で出す（名前 → 値で引くと、1 つにまとまる）
      const k = Number(url.searchParams.get('k') ?? 0);
      const n = Number(url.searchParams.get('n') ?? 0);
      if (k > 0) {
        headers.append('set-cookie', `s=r${k}; Path=/`);
        headers.append('set-cookie', `s=d${k}; Path=/hop`);
      }
      if (k < n) {
        headers.set('location', `http://${hop(k + 1)}:${server.port}/hop/x?k=${k + 1}&n=${n}`);
        return new Response(null, { status: 302, headers });
      }
      return new Response('ok', { headers });
    },
  });
});
afterAll(() => {
  server.stop(true);
  if (prevAllow === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prevAllow;
});

describe('セッションの池: 同じキー（tenant・ドメイン）の最初の取得が同時に来たとき', () => {
  test('全員が同じセッションを受け、池に残るのもそれ', async () => {
    const domain = 'pool-same.example';
    try {
      const sessions = await Promise.all(Array.from({ length: 8 }, () => getOrCreateHttpSession(domain, profile, undefined, 'tenantP')));
      expect(new Set(sessions).size).toBe(1);
      expect(await getOrCreateHttpSession(domain, profile, undefined, 'tenantP')).toBe(sessions[0]);
    } finally {
      await closeHttpSession(domain, 'tenantP');
    }
  });

  test('同時の取得のどれが受けた Cookie も、閉じるときに保存される（池の外に取り残されない）', async () => {
    const tenant = 'name:pool-cookies';
    try {
      const got = await Promise.all(Array.from({ length: 4 }, (_, i) => fetchWithSafeRedirects(`http://127.0.0.1:${server.port}/set?i=${i}`, 20_000, 0, undefined, undefined, tenant)));
      for (const { response } of got) await response.text();
      await closeHttpSession('127.0.0.1', tenant);
      const saved = (dbGetTenantCookies(tenant, '127.0.0.1') ?? []).map((cookie) => cookie.name).sort();
      expect(saved).toEqual(['c0', 'c1', 'c2', 'c3']);
    } finally {
      await closeHttpSession('127.0.0.1', tenant);
      dbDeleteTenantSession(tenant, '127.0.0.1', `http://127.0.0.1:${server.port}`);
    }
  });

  test('キーが違えば、同時でも別のセッション（tenant・ドメイン・資格情報の分離キーのどれが違っても）', async () => {
    const domain = 'pool-keys.example';
    try {
      const sessions = await Promise.all([
        getOrCreateHttpSession(domain, profile, undefined, 'tenantA'),
        getOrCreateHttpSession(domain, profile, undefined, 'tenantB'),
        getOrCreateHttpSession(`other-${domain}`, profile, undefined, 'tenantA'),
        getOrCreateHttpSession(domain, profile, undefined, 'tenantA', 'cred-test'),
      ]);
      expect(new Set(sessions).size).toBe(4);
    } finally {
      await closeHttpSession(domain, 'tenantA');
      await closeHttpSession(domain, 'tenantB');
      await closeHttpSession(`other-${domain}`, 'tenantA');
      await closeHttpSession(domain, 'tenantA', 'cred-test');
    }
  });

  test('作成に失敗したら待っていた全員が失敗し、失敗は覚えない（次の取得は作り直す）', async () => {
    const domain = 'pool-fail.example';
    try {
      const bad = Array.from({ length: 3 }, () => fails(getOrCreateHttpSession(domain, 'no-such-browser' as never, undefined, 'tenantP')));
      expect(await Promise.all(bad)).toEqual([true, true, true]);
      const session = await getOrCreateHttpSession(domain, profile, undefined, 'tenantP');
      expect(typeof session.fetch).toBe('function');
      expect(await getOrCreateHttpSession(domain, profile, undefined, 'tenantP')).toBe(session);
    } finally {
      await closeHttpSession(domain, 'tenantP');
    }
  });

  test('保存済みの Cookie は作るときに戻り、資格情報付きの分離セッションには戻さない', async () => {
    const domain = 'pool-restore.example';
    dbSaveTenantCookies('tenantP', domain, [{ name: 'saved', value: 'v', domain }]);
    try {
      const [first, second] = await Promise.all([
        getOrCreateHttpSession(domain, profile, undefined, 'tenantP'),
        getOrCreateHttpSession(domain, profile, undefined, 'tenantP'),
      ]);
      expect(first.getAllCookies().map((cookie) => cookie.name)).toContain('saved');
      expect(second).toBe(first);
      const isolated = await getOrCreateHttpSession(domain, profile, undefined, 'tenantP', 'cred-test');
      expect(isolated.getAllCookies().map((cookie) => cookie.name)).not.toContain('saved');
    } finally {
      await closeHttpSession(domain, 'tenantP');
      await closeHttpSession(domain, 'tenantP', 'cred-test');
      dbSaveTenantCookies('tenantP', domain, []);
    }
  });

  test('閉じたあとの取得は、新しいセッションを作る（作成の途中の記録が残って、閉じたものを返さない）', async () => {
    const domain = 'pool-reopen.example';
    try {
      const first = await getOrCreateHttpSession(domain, profile, undefined, 'tenantP');
      await closeHttpSession(domain, 'tenantP');
      const second = await getOrCreateHttpSession(domain, profile, undefined, 'tenantP');
      expect(second).not.toBe(first);
    } finally {
      await closeHttpSession(domain, 'tenantP');
    }
  });
});

describe('池のセッションを閉じる手間（Cookie を出したホストは応答のときに覚え、閉じるときは引くだけ）', () => {
  /** 閉じる間に、イベントループが止まってよい時間（ミリ秒）と、伸びを比べるときの下限（タイマーのぶれ） */
  const BUDGET_MS = 250;
  const FLOOR_MS = 25;
  /** 1 つの池のセッションが覚える、Cookie を出したホストの数（http_fetcher.ts の COOKIE_SETTER_HOSTS_MAX） */
  const SETTER_HOSTS = 16;

  /** n 段の転送を 1 つの池のセッションで受けて、閉じる。閉じる間に、イベントループが止まった最長の時間（ミリ秒） */
  const closeStall = async (n: number, tenant: string): Promise<number> => {
    const { response } = await fetchWithSafeRedirects(`http://127.0.0.1:${server.port}/hop/x?k=0&n=${n}`, 60_000, n, undefined, undefined, tenant);
    await response.text();
    let longest = 0;
    let last = performance.now();
    const tick = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }, 1);
    try {
      last = performance.now();
      await closeHttpSession('127.0.0.1', tenant);
      longest = Math.max(longest, performance.now() - last);
    } finally {
      clearInterval(tick);
    }
    return longest;
  };
  const rowsOf = (tenant: string, n: number) => ['127.0.0.1', ...Array.from({ length: n }, (_, i) => hop(i + 1))].map((host) => (dbGetTenantCookies(tenant, host) ?? []).map((c) => `${c.name}=${c.value} ${c.path}`).sort());

  test('ホストと Cookie を倍にしても、閉じる間に止まる時間は、ほぼ線形で予算の中。Cookie は出したホストの行にだけ入る（同じ名前・違う Path も。覚えの上限より先のホストは、どの行にも入れない）', async () => {
    const stalls: number[] = [];
    const problems: string[] = [];
    for (const n of [100, 200]) {
      const tenant = `name:close-cost-${n}`;
      try {
        stalls.push(await closeStall(n, tenant));
        // 最初のホスト（出していない）には無い。覚えた分のホストは、自分が出した 2 つだけ。それより先のホストは、保存しない
        const want = ['127.0.0.1', ...Array.from({ length: n }, (_, i) => hop(i + 1))].map((_, i) => (i === 0 || i > SETTER_HOSTS ? [] : [`s=d${i} /hop`, `s=r${i} /`]));
        rowsOf(tenant, n).forEach((row, i) => {
          if (JSON.stringify(row) !== JSON.stringify(want[i])) problems.push(`n=${n} ${i === 0 ? '127.0.0.1' : hop(i)} の行: ${JSON.stringify(row)}（期待 ${JSON.stringify(want[i])}）`);
        });
      } finally {
        await closeHttpSession('127.0.0.1', tenant);
        for (const host of ['127.0.0.1', ...Array.from({ length: n }, (_, i) => hop(i + 1))]) dbDeleteTenantSession(tenant, host, '');
      }
    }
    const [small, big] = stalls;
    if (big >= BUDGET_MS) problems.unshift(`n=200 で ${Math.round(big)} ms 止まった（予算 ${BUDGET_MS} ms）`);
    // 倍の大きさで、線形なら 2 倍。3 倍を超えたら、線形より速く伸びている
    if (Math.max(big, FLOOR_MS) > 3 * Math.max(small, FLOOR_MS)) problems.unshift(`n=100 で ${Math.round(small)} ms、n=200 で ${Math.round(big)} ms（線形より速く伸びる）`);
    expect(problems.slice(0, 8)).toEqual([]);
  }, 120_000);

  test('覚えの字数の上限を超えた Cookie は、出したホストの行にも保存しない（上限までのものは保存する）', async () => {
    const tenant = 'name:close-cost-big';
    try {
      const { response } = await fetchWithSafeRedirects(`http://127.0.0.1:${server.port}/big`, 20_000, 0, undefined, undefined, tenant);
      await response.text();
      await closeHttpSession('127.0.0.1', tenant);
      const saved = (dbGetTenantCookies(tenant, '127.0.0.1') ?? []).map((c) => c.name);
      expect(saved.length).toBeGreaterThan(0);
      expect(saved.length).toBeLessThan(40);
      expect(saved).toEqual(Array.from({ length: saved.length }, (_, i) => `b${i}`));
    } finally {
      await closeHttpSession('127.0.0.1', tenant);
      dbDeleteTenantSession(tenant, '127.0.0.1', '');
    }
  });
});

describe('池のセッションのジャーの上限（受けた Set-Cookie が 1,000 行・128K 字を超えたセッションでは、次の段を送らず、送っている要求が終わったら保存して閉じる）', () => {
  test('同じ池のキーの同時の取得で、転送の途中にセッションが上限を超えても、続きの段には、その取得が前の段で受けた Cookie を送る（ほかのホストのものも、最初のホストのものも）', async () => {
    const tenant = 'name:carry';
    const ids = Array.from({ length: 16 }, (_, i) => i);
    try {
      clearThrottledHosts();
      // 2 本目の 1 段目で上限（128K 字）を超える。超えたあとの段は、新しいセッションで送る。持ち込みも 2 本分は入らないので、2 本目はさらに次のセッションへ替わる
      // （入るだけ入れると、新しいものから入れて need が落ちる）
      const bodies = await Promise.all(ids.map(async (id) => {
        const { response } = await fetchWithSafeRedirects(`http://127.0.0.1:${server.port}/carry?id=${id}`, 20_000, 5, undefined, undefined, tenant);
        return response.text();
      }));
      expect(bodies).toEqual(ids.map(() => 'ok'));
    } finally {
      await closeHttpSession('127.0.0.1', tenant);
      for (const host of ['127.0.0.1', ...ids.map(carryHop)]) dbDeleteTenantSession(tenant, host, '');
    }
  }, 60_000);

  test('REST の /scrape を続けても、共有の（legacy の）セッションのジャーは上限の中。外したセッションは、その取得の終わりに保存して閉じ、行は Cookie を出したホストのもの', async () => {
    const hosts = (s: number) => [jarHop(s, 1), jarHop(s, 2)];
    const row = (host: string) => (dbGetTenantCookies('legacy', host) ?? []).map((c) => `${c.name}=${c.value}`).sort();
    const want = (s: number) => [1, 2].map((step) => Array.from({ length: 90 }, (_, i) => `h${s}_${step}_${i}=1`).sort());
    const touched = ['127.0.0.1', ...Array.from({ length: 8 }, (_, s) => hosts(s + 1)).flat()];
    const problems: string[] = [];
    const sizes: string[] = [];
    try {
      await closeHttpSession('127.0.0.1');
      for (const host of touched) dbDeleteTenantSession('legacy', host, '');
      for (let s = 1; s <= 8; s++) {
        clearThrottledHosts();
        const res = await app.request('/scrape', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: `http://127.0.0.1:${server.port}/jar?s=${s}`, mode: 'fast', noCache: true }) });
        const body = await res.text();
        if (res.status !== 200 || !body.includes('jar page')) problems.push(`${s} 回目: ${res.status} ${body.slice(0, 200)}`);
        // 1 回で 270 行。4 回目と 8 回目に 1,000 行を超え、その取得の終わりに閉じる（いま池にあるのは、超えていないセッション）
        const jar = (await getOrCreateHttpSession('127.0.0.1', profile, undefined, 'legacy', undefined, true)).getAllCookies().length;
        if (jar > 1000 + 90) sizes.push(`${s} 回目のあと、ジャーに ${jar} 個（上限は受けた 1,000 行と戻した 90 個）`);
        if (s === 4) {
          // 閉じる呼び出しの前に、外したセッションが保存した: 最初のホストの行は最後の値、転送先の行は、そのホストが出したものだけ
          if (JSON.stringify(row('127.0.0.1')) !== JSON.stringify(Array.from({ length: 90 }, (_, i) => `a${i}=s4`).sort())) problems.push(`4 回目のあとの 127.0.0.1 の行: ${row('127.0.0.1').slice(0, 3)}…（${row('127.0.0.1').length} 個）`);
          for (let t = 1; t <= 4; t++) hosts(t).forEach((host, i) => { if (JSON.stringify(row(host)) !== JSON.stringify(want(t)[i])) problems.push(`4 回目のあとの ${host} の行: ${row(host).length} 個`); });
        }
      }
      await closeHttpSession('127.0.0.1');
      if (JSON.stringify(row('127.0.0.1')) !== JSON.stringify(Array.from({ length: 90 }, (_, i) => `a${i}=s8`).sort())) problems.push(`最後の 127.0.0.1 の行: ${row('127.0.0.1').slice(0, 3)}…`);
      for (let t = 1; t <= 8; t++) hosts(t).forEach((host, i) => { if (JSON.stringify(row(host)) !== JSON.stringify(want(t)[i])) problems.push(`最後の ${host} の行: ${row(host).length} 個`); });
    } finally {
      await closeHttpSession('127.0.0.1');
      for (const host of touched) dbDeleteTenantSession('legacy', host, '');
    }
    expect([...sizes, ...problems].slice(0, 8)).toEqual([]);
  }, 60_000);
});
