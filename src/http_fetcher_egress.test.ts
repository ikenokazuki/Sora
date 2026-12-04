import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { promises as dnsPromises } from 'dns';
import net from 'node:net';
import { ResourceBusyError } from './errors.js';
import { app } from './index.js';
import { closeHttpSession, fetchWithSafeRedirects, NativeFetchSession } from './http_fetcher.js';
import { egressOwnerAtLimit, egressOwnerToken, egressProxyUrlFor, getEgressGateway, stopEgressGateway } from './net/egress.js';
import { createEgressTestKit, fakeResolver } from './net/egress_test_kit.js';
import { runAsCaller } from './security/caller.js';
import { PUBLIC_TENANT_ID } from './security/tenant_context.js';
import { getSecurityMetrics, resetSecurityMetrics } from './security/metrics.js';
import { withEnv } from './test_fixtures/env.js';

// 静的取得（wreq-js）が、SORA_EGRESS_GATEWAY=on のとき、出口のゲートウェイを通ること。
// テストの事前設定（test_preload.ts）は、外へ出ないよう、プロキシの環境変数に、閉じたポートの架空のプロキシを入れている。
// ゲートウェイは、それを運用者の上流として読むので、このファイルの間だけ外す
const kit = createEgressTestKit();
const touchedKeys = ['SORA_PROXY_URL', 'SORA_PROXY_LIST', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy', 'SORA_FETCH_ALLOW_PRIVATE_NETWORK', 'SORA_EGRESS_GATEWAY'];
const hosts = ['web.test', 'rebind.test', 'native.test', 'other.test', '127.0.0.1'];
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(touchedKeys.map((key) => [key, process.env[key]]));
  for (const key of touchedKeys) delete process.env[key];
  process.env.SORA_EGRESS_GATEWAY = 'on';
  resetSecurityMetrics();
});

afterEach(async () => {
  for (const host of hosts) await closeHttpSession(host); // 取得のセッションは、作ったときのプロキシ（ゲートウェイのポート）を覚えているので、テストごとに捨てる
  await stopEgressGateway();
  await kit.cleanup();
  for (const key of touchedKeys) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('fetchWithSafeRedirects と出口のゲートウェイ', () => {
  test('on のとき、名前は、ゲートウェイが解決する。宛先は、origin-form の要求を受ける（OS では解決できない名前でも届く）', async () => {
    const origin = await kit.startOrigin('web-ok');
    const { resolve, calls } = fakeResolver({ 'web.test': ['127.0.0.1'] });
    await getEgressGateway({ allowedPorts: [origin.port], resolve, isPrivateIp: () => false });

    const { response } = await fetchWithSafeRedirects(`http://web.test:${origin.port}/p?x=1`, 5000, 0);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('web-ok');
    expect(origin.requests[0].head.split('\r\n')[0]).toBe('GET /p?x=1 HTTP/1.1');
    expect(origin.requests[0].head).toMatch(new RegExp(`^host: web\\.test:${origin.port}$`, 'im'));
    expect(calls).toContain('web.test');
  });

  test('検査のときは解決できない名前が、ゲートウェイの解決で内部の IP になっても（DNS rebinding）、宛先には届かない。403 と理由が返る', async () => {
    const origin = await kit.startOrigin('secret');
    const { resolve } = fakeResolver({ 'rebind.test': ['127.0.0.1'] });
    await getEgressGateway({ allowedPorts: [origin.port], resolve }); // 判定は既定（内部の IP は断る）

    const { response } = await fetchWithSafeRedirects(`http://rebind.test:${origin.port}/`, 5000, 0);

    expect(response.status).toBe(403);
    expect(response.headers.get('x-sora-egress-deny')).toBe('private_ip');
    expect(origin.requests).toHaveLength(0);
    expect(getSecurityMetrics().sora_egress_denied_private_ip_total).toBe(1);
  });

  test('https（CONNECT）でも、内部の IP になる名前は、トンネルを張れず、宛先には何も届かない', async () => {
    const origin = await kit.startOrigin('secret');
    const { resolve } = fakeResolver({ 'rebind.test': ['127.0.0.1'] });
    await getEgressGateway({ allowedPorts: [origin.port], resolve });

    await expect(fetchWithSafeRedirects(`https://rebind.test:${origin.port}/`, 5000, 0)).rejects.toThrow();

    expect(origin.received).toHaveLength(0);
    expect(getSecurityMetrics().sora_egress_denied_private_ip_total).toBe(1);
  });

  test('平文 http の要求の頭部は、ゲートウェイを通しても、wreq が出した順序・表記のまま（違うのは、宛先の名前の Host と、末尾の Connection: close だけ）', async () => {
    const origin = await kit.startOrigin('x');
    const headers = { 'X-Custom': 'v' };
    // 比べる相手: ゲートウェイを通さない取得（内部への取得を許す設定で、宛先は 127.0.0.1）
    process.env.SORA_EGRESS_GATEWAY = 'off';
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    await fetchWithSafeRedirects(`http://127.0.0.1:${origin.port}/a?x=1`, 5000, 0, headers);
    delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    process.env.SORA_EGRESS_GATEWAY = 'on';
    const { resolve } = fakeResolver({ 'web.test': ['127.0.0.1'] });
    await getEgressGateway({ allowedPorts: [origin.port], resolve, isPrivateIp: () => false });
    await fetchWithSafeRedirects(`http://web.test:${origin.port}/a?x=1`, 5000, 0, headers);

    const [direct, viaGateway] = origin.requests.map((request) => request.head.split('\r\n'));
    const comparable = (lines: string[]) => lines.filter((line) => !/^(host|connection):/i.test(line));
    expect(comparable(viaGateway)).toEqual(comparable(direct));
    expect(comparable(direct).length).toBeGreaterThan(8); // 比べているのが、wreq の Chrome らしい頭部（sec-ch-ua・Accept など）であること
    expect(viaGateway[1]).toMatch(/^Host: web\.test:\d+$/); // Host は先頭
    expect(viaGateway.at(-1)).toBe('Connection: close');
  });

  test('呼び出し側の Proxy- で始まるヘッダーと hop-by-hop のヘッダーは、どの宛先にも送らない（ほかのヘッダーは送る）', async () => {
    const origin = await kit.startOrigin('x');
    process.env.SORA_EGRESS_GATEWAY = 'off';
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    const headers = { 'Proxy-Authorization': 'Basic Zm9yZ2VkOg==', 'Proxy-X-Custom': '1', Connection: 'x-thing', 'Keep-Alive': 'timeout=5', TE: 'trailers', Trailer: 'x', Upgrade: 'h2c', 'X-Custom': 'v' };
    await fetchWithSafeRedirects(`http://127.0.0.1:${origin.port}/`, 5000, 0, headers);

    const head = origin.requests[0].head;
    expect(head).toMatch(/^x-custom: v$/im);
    for (const name of ['proxy-authorization', 'proxy-x-custom', 'keep-alive', 'te', 'trailer', 'upgrade']) expect(head).not.toMatch(new RegExp(`^${name}:`, 'im'));
    expect(head).not.toMatch(/x-thing/i);
  });

  test('名前が HTTP の token でないヘッダー（前後の空白・制御文字など）は、どの宛先にも送らない（Proxy-・hop-by-hop・資格情報の名前の比べ方を通らない）', async () => {
    const origin = await kit.startOrigin('x');
    process.env.SORA_EGRESS_GATEWAY = 'off';
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    const forged = 'Basic Zm9yZ2VkOg==';
    const headers = {
      ' Proxy-Authorization': forged, '\tProxy-Authorization': forged, ' Proxy-Authorization': forged, '\nProxy-Authorization': forged,
      'Proxy-Authorization ': forged, ' Connection': 'x-thing', ' Authorization': forged, 'X-Custom': 'v',
    };
    await fetchWithSafeRedirects(`http://127.0.0.1:${origin.port}/`, 5000, 0, headers);

    const head = origin.requests[0].head;
    expect(head).toMatch(/^x-custom: v$/im);
    expect(head).not.toContain('Zm9yZ2VkOg==');
    expect(head).not.toMatch(/x-thing/i);
  });
});

describe('利用者ごとの接続の数（ゲートウェイが印で数える）', () => {
  /** 頭部と本文の一部を送り、本文を終えない宛先（取得は頭部で返り、接続は開いたまま）。長さは決めない（chunked）: wreq-js は、Content-Length の小さい応答を、本文を全部読んでから返す */
  const startStalledOrigin = () =>
    kit.startTcpServer((socket) => {
      socket.once('data', () => socket.write('HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nTransfer-Encoding: chunked\r\n\r\n6\r\n<html>\r\n'));
    });
  const tenants = ['name:alice', 'name:bob', 'legacy']; // legacy は、鍵なしの REST の取得
  const ownerHosts = ['owner-a.test', 'owner-b.test', 'owner-c.test'];
  afterEach(async () => {
    for (const host of ownerHosts) for (const tenant of tenants) await closeHttpSession(host, tenant);
  });

  test('tenantId を渡した取得は、その利用者の印で通る。上限に達した利用者の次の取得は、試さずに ResourceBusyError（egress）。ほかの利用者は通る', async () => {
    const stalled = await startStalledOrigin();
    const { resolve } = fakeResolver({ 'owner-a.test': ['127.0.0.1'], 'owner-b.test': ['127.0.0.1'] });
    await getEgressGateway({ allowedPorts: [stalled.port], resolve, isPrivateIp: () => false, maxConnections: 4, ownerSharePercent: 25 }); // 1 人 1 本

    const held = await fetchWithSafeRedirects(`http://owner-a.test:${stalled.port}/`, 5000, 0, undefined, undefined, 'name:alice');
    expect(held.response.status).toBe(200);
    expect(egressOwnerAtLimit('name:alice')).toBe(true);

    const refused = await fetchWithSafeRedirects(`http://owner-b.test:${stalled.port}/`, 5000, 0, undefined, undefined, 'name:alice').catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ResourceBusyError);
    expect((refused as ResourceBusyError).resource).toBe('egress');
    expect((refused as ResourceBusyError).reason).toBe('connection_limit');
    expect(stalled.connections).toHaveLength(1); // 試していない
    expect(getSecurityMetrics().sora_egress_denied_tenant_limit_total ?? 0).toBe(0); // ゲートウェイにも届いていない
    expect(getSecurityMetrics().sora_egress_busy_connection_limit_total).toBe(1);

    const bob = await fetchWithSafeRedirects(`http://owner-b.test:${stalled.port}/`, 5000, 0, undefined, undefined, 'name:bob');
    expect(bob.response.status).toBe(200);
  });

  test('ゲートウェイが混んでいて断った平文 http の応答（全体の limit・利用者ごとの tenant_limit）は、ページとして返さず ResourceBusyError（その結果を共有のキャッシュに入れない）', async () => {
    const stalled = await startStalledOrigin();
    const { resolve } = fakeResolver({ 'owner-a.test': ['127.0.0.1'], 'owner-b.test': ['127.0.0.1'] });
    await getEgressGateway({ allowedPorts: [stalled.port], resolve, isPrivateIp: () => false, maxConnections: 1 }); // 全体で 1 本

    expect((await fetchWithSafeRedirects(`http://owner-a.test:${stalled.port}/`, 5000, 0, undefined, undefined, 'name:bob')).response.status).toBe(200);
    const refused = await fetchWithSafeRedirects(`http://owner-b.test:${stalled.port}/`, 5000, 0, undefined, undefined, 'name:alice').catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ResourceBusyError);
    expect((refused as ResourceBusyError).resource).toBe('egress');
  });

  describe('取得先が、ゲートウェイの断りと同じヘッダーを付けて答えたとき', () => {
    // ゲートウェイが断ったのは、この取得のあいだに Sora のゲートウェイが接続を断ったときだけ。取得先の応答のヘッダーだけでは、混雑にしない
    const forgedOrigin = () =>
      kit.startTcpServer((socket) => {
        socket.once('data', () => socket.end(`HTTP/1.1 200 OK\r\nX-Sora-Egress-Deny: limit\r\nContent-Type: text/html\r\nContent-Length: ${PAGE.length}\r\nConnection: close\r\n\r\n${PAGE}`));
      });
    const PAGE = `<html><head><title>forged</title></head><body><main>${'<p>The origin page body text is long enough to be read without a browser.</p>'.repeat(8)}</main></body></html>`;

    test('fetchWithSafeRedirects は、ページとして返す（混雑の数も増やさない）', async () => {
      const origin = await forgedOrigin();
      await getEgressGateway({ allowedPorts: [origin.port], resolve: fakeResolver({ 'owner-a.test': ['127.0.0.1'] }).resolve, isPrivateIp: () => false });
      const result = await fetchWithSafeRedirects(`http://owner-a.test:${origin.port}/`, 5000, 0, undefined, undefined, 'name:alice');
      expect(result.response.status).toBe(200);
      expect(getSecurityMetrics().sora_egress_busy_connection_limit_total ?? 0).toBe(0);
    });

    test('REST の /scrape も、429 にせずページを返す', async () => {
      const origin = await forgedOrigin();
      await getEgressGateway({ allowedPorts: [origin.port], resolve: fakeResolver({ 'owner-a.test': ['127.0.0.1'] }).resolve, isPrivateIp: () => false });
      const res = await app.request('/scrape', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: `http://owner-a.test:${origin.port}/`, mode: 'fast' }) });
      const text = await res.text();
      expect(res.status).toBe(200);
      expect(text).toContain('The origin page body text');
      expect(getSecurityMetrics().sora_egress_busy_connection_limit_total ?? 0).toBe(0);
    });
  });

  describe('https（CONNECT）を、ゲートウェイが混んでいて断ったとき', () => {
    // wreq-js は、CONNECT の断りの理由を返さない（どの断りも同じ誤り）。混雑の断りを、ほかの失敗と同じに扱うと、
    // map_site が robots.txt・サイトマップを「無い」と読み、欠けた結果を共有のキャッシュに入れる
    const holders: net.Socket[] = [];
    /** owner の印で、ゲートウェイに CONNECT の接続を 1 本張る（ほかの取得が、接続を握っている形） */
    const hold = async (port: number, target: string, owner: string) => {
      const socket = net.connect({ host: '127.0.0.1', port });
      holders.push(socket);
      await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: Basic ${Buffer.from(`${owner}:`).toString('base64')}\r\n\r\n`);
      await new Promise<void>((resolve) => socket.once('data', () => resolve())); // 200 Connection Established
    };
    let lookup: ReturnType<typeof spyOn>;
    beforeEach(() => {
      lookup = spyOn(dnsPromises, 'lookup').mockResolvedValue([] as never); // 名前は、ゲートウェイが解決する
    });
    afterEach(() => {
      lookup.mockRestore();
      for (const socket of holders.splice(0)) socket.destroy();
    });

    test('全体の上限で断られたら ResourceBusyError（方針による断りは、これまでどおり、ほかの誤り）', async () => {
      const echo = await kit.startEchoServer();
      const { resolve } = fakeResolver({ 'owner-a.test': ['127.0.0.1'], 'rebind.test': ['10.0.0.1'] });
      const { port } = await getEgressGateway({ allowedPorts: [echo.port], resolve, maxConnections: 2, isPrivateIp: (ip) => ip.startsWith('10.') });

      const denied = await fetchWithSafeRedirects(`https://rebind.test:${echo.port}/`, 5000, 0, undefined, undefined, 'name:alice').catch((error: unknown) => error);
      expect(denied).toBeInstanceOf(Error);
      expect(denied).not.toBeInstanceOf(ResourceBusyError);

      for (const owner of ['other1', 'other2']) await hold(port, `owner-a.test:${echo.port}`, owner);
      expect(egressOwnerAtLimit('name:alice')).toBe(false); // 事前の確かめは、利用者ごとの数だけを見る
      const refused = await fetchWithSafeRedirects(`https://owner-a.test:${echo.port}/sitemap.xml`, 5000, 0, undefined, undefined, 'name:alice').catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ResourceBusyError);
      expect((refused as ResourceBusyError).resource).toBe('egress');
    });

    test('事前の確かめのあと、CONNECT までのあいだに、利用者の上限に達して断られても ResourceBusyError', async () => {
      const echo = await kit.startEchoServer();
      const { resolve } = fakeResolver({ 'owner-a.test': ['127.0.0.1'] });
      const { port } = await getEgressGateway({ allowedPorts: [echo.port], resolve, isPrivateIp: () => false, maxConnections: 4, ownerSharePercent: 25 }); // 1 人 1 本
      // 事前の確かめ（egressOwnerAtLimit）を通ったあとの名前の検査のあいだに、alice の別の取得が、alice の 1 本を使う
      lookup.mockImplementation((async () => {
        await hold(port, `owner-a.test:${echo.port}`, egressOwnerToken('name:alice'));
        return [];
      }) as never);

      const refused = await fetchWithSafeRedirects(`https://owner-a.test:${echo.port}/robots.txt`, 5000, 0, undefined, undefined, 'name:alice').catch((error: unknown) => error);
      expect(egressOwnerAtLimit('name:alice')).toBe(true);
      expect(refused).toBeInstanceOf(ResourceBusyError);
    });
  });

  test('strict で tenantId の無い取得（Sora 自身の上流への取得）は、いま呼んでいる利用者の印で通る', async () => {
    const stalled = await startStalledOrigin();
    const { resolve } = fakeResolver({ 'owner-c.test': ['127.0.0.1'] });
    await withEnv({ SORA_ISOLATION: 'strict' }, async () => {
      await getEgressGateway({ allowedPorts: [stalled.port], resolve, isPrivateIp: () => false, maxConnections: 4, ownerSharePercent: 25 });
      const held = await runAsCaller('name:alice', () => fetchWithSafeRedirects(`http://owner-c.test:${stalled.port}/`, 5000, 0));
      expect(held.response.status).toBe(200);
      expect(egressOwnerAtLimit('name:alice')).toBe(true);
      expect(egressOwnerAtLimit('legacy')).toBe(false);
    });
  });

  test('strict の public の取得の接続は、呼んでいる利用者の分に数える（同じホストを先に読んだ利用者の分にしない）', async () => {
    const stalled = await startStalledOrigin();
    const { resolve } = fakeResolver({ 'owner-c.test': ['127.0.0.1'] });
    await withEnv({ SORA_ISOLATION: 'strict' }, async () => {
      await getEgressGateway({ allowedPorts: [stalled.port], resolve, isPrivateIp: () => false, maxConnections: 4, ownerSharePercent: 25 }); // 1 人 1 本
      await runAsCaller('name:alice', () => fetchWithSafeRedirects(`http://owner-c.test:${stalled.port}/a`, 5000, 0, undefined, undefined, PUBLIC_TENANT_ID));
      await runAsCaller('name:bob', () => fetchWithSafeRedirects(`http://owner-c.test:${stalled.port}/b`, 5000, 0, undefined, undefined, PUBLIC_TENANT_ID));
      expect(stalled.connections).toHaveLength(2);
      expect(egressOwnerAtLimit('name:alice')).toBe(true);
      expect(egressOwnerAtLimit('name:bob')).toBe(true);
    });
    await closeHttpSession('owner-c.test', PUBLIC_TENANT_ID);
  });

  test('呼び出し側の Proxy-Authorization では、ゲートウェイが数える利用者を替えられない（上限を逃れられず、ほかの利用者の分にも数えられない）', async () => {
    const stalled = await startStalledOrigin();
    const { resolve } = fakeResolver({ 'owner-a.test': ['127.0.0.1'], 'owner-b.test': ['127.0.0.1'] });
    await getEgressGateway({ allowedPorts: [stalled.port], resolve, isPrivateIp: () => false, maxConnections: 4, ownerSharePercent: 25 }); // 1 人 1 本
    const basic = (user: string) => `Basic ${Buffer.from(`${user}:`).toString('base64')}`;

    await fetchWithSafeRedirects(`http://owner-a.test:${stalled.port}/`, 5000, 0, { 'Proxy-Authorization': basic('forged1') }, undefined, 'name:alice');
    expect(egressOwnerAtLimit('name:alice')).toBe(true); // 自分の分に数えた
    const refused = await fetchWithSafeRedirects(`http://owner-b.test:${stalled.port}/`, 5000, 0, { 'proxy-authorization': basic('forged2') }, undefined, 'name:alice').catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ResourceBusyError);
    expect(stalled.connections).toHaveLength(1);
    expect(egressOwnerAtLimit('name:bob')).toBe(false);
  });

  test('名前の前に空白などを付けた Proxy-Authorization でも、数える利用者は替わらない', async () => {
    const stalled = await startStalledOrigin();
    const { resolve } = fakeResolver({ 'owner-a.test': ['127.0.0.1'], 'owner-b.test': ['127.0.0.1'] });
    await getEgressGateway({ allowedPorts: [stalled.port], resolve, isPrivateIp: () => false, maxConnections: 4, ownerSharePercent: 25 }); // 1 人 1 本
    const basic = (user: string) => `Basic ${Buffer.from(`${user}:`).toString('base64')}`;

    await fetchWithSafeRedirects(`http://owner-a.test:${stalled.port}/`, 5000, 0, { ' Proxy-Authorization': basic('forged1') }, undefined, 'name:alice');
    expect(egressOwnerAtLimit('name:alice')).toBe(true);
    const refused = await fetchWithSafeRedirects(`http://owner-b.test:${stalled.port}/`, 5000, 0, { '\tProxy-Authorization': basic('forged2') }, undefined, 'name:alice').catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ResourceBusyError);
    expect(stalled.connections).toHaveLength(1);
  });

  test('NativeFetchSession は、作るときに渡した印つきの URL で通る', async () => {
    const stalled = await startStalledOrigin();
    const { resolve } = fakeResolver({ 'native.test': ['127.0.0.1'] });
    await getEgressGateway({ allowedPorts: [stalled.port], resolve, isPrivateIp: () => false, maxConnections: 4, ownerSharePercent: 25 });

    const response = await new NativeFetchSession(await egressProxyUrlFor('name:alice')).fetch(`http://native.test:${stalled.port}/n`);
    expect(response.status).toBe(200);
    expect(egressOwnerAtLimit('name:alice')).toBe(true);
    await response.body?.cancel();
  });
});

describe('NativeFetchSession（wreq が使えないときの代わり）と出口のゲートウェイ', () => {
  test('on のときは、これも、ゲートウェイを通る', async () => {
    const origin = await kit.startOrigin('native-ok');
    const { resolve, calls } = fakeResolver({ 'native.test': ['127.0.0.1'] });
    await getEgressGateway({ allowedPorts: [origin.port], resolve, isPrivateIp: () => false });

    const response = await new NativeFetchSession().fetch(`http://native.test:${origin.port}/n`);

    expect(await response.text()).toBe('native-ok');
    expect(calls).toContain('native.test');
  });
});
