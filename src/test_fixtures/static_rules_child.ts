// src/static_fallback_rules.test.ts が子プロセスで走らせる（wreq-js の native と Bun の fetch は、起動時の SSL_CERT_FILE・NODE_EXTRA_CA_CERTS を読む）。
// 引数: <場面> [--no-wreq]。--no-wreq では wreq-js を読めなくして、代わりのセッション（標準の fetch）で、同じ取得（fetchWithSafeRedirects）をする。
// 出力: RESULT {"outcome":"ok <状態> <本文>" か "error: <文>","proxy":<プロキシが受けた数>,"target":<宛先が直接受けた数>}
import { createServer } from 'node:net';

if (process.argv.includes('--no-wreq')) {
  Bun.plugin({ name: 'no-wreq', setup: (build) => { build.onLoad({ filter: /node_modules\/wreq-js\// }, () => { throw new Error('wreq-js は使えない（テスト）'); }); } });
}
const kase = process.argv[2];
const dir = `${import.meta.dir}/tls/`;
const hits = { proxy: 0, target: 0 };
const count = (key: keyof typeof hits, body: string) => () => {
  hits[key]++;
  return new Response(body);
};
const target = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: count('target', 'from target') });
const tlsTarget = Bun.serve({ hostname: '127.0.0.1', port: 0, tls: { cert: Bun.file(`${dir}leaf.pem`), key: Bun.file(`${dir}leaf.key`) }, fetch: count('target', 'from target') });
const httpProxy = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: count('proxy', 'via proxy') });
// SOCKS5 の受け口のふり（つないだことだけを数えて、すぐ切る）
const socks = createServer((socket) => {
  hits.proxy++;
  socket.destroy();
}).listen(0, '127.0.0.1');
await new Promise((resolve) => socks.once('listening', resolve));
const socksPort = (socks.address() as { port: number }).port;

const urls: Record<string, string> = {
  proxy: `http://127.0.0.1:${target.port}/`,
  'proxy-list': `http://127.0.0.1:${target.port}/`,
  'proxy-unresolvable-name': 'http://unresolvable-name.invalid/',
  'proxy-socks5': `http://127.0.0.1:${target.port}/`,
  'dns-fail-closed': 'http://unresolvable-name.invalid/',
  'trust-store-untrusted': `https://127.0.0.1:${tlsTarget.port}/`,
  'trust-store-trusted': `https://127.0.0.1:${tlsTarget.port}/`,
  'untrusted-default': `https://127.0.0.1:${tlsTarget.port}/`,
};
if (kase === 'proxy' || kase === 'proxy-unresolvable-name') process.env.SORA_PROXY_URL = `http://127.0.0.1:${httpProxy.port}`;
if (kase === 'proxy-list') process.env.SORA_PROXY_LIST = `http://127.0.0.1:${httpProxy.port}`;
if (kase === 'proxy-socks5') process.env.SORA_PROXY_URL = `socks5://127.0.0.1:${socksPort}`;

const { fetchWithSafeRedirects } = await import('../http_fetcher.js');
const outcome = await fetchWithSafeRedirects(urls[kase], 4000, 0, undefined, undefined, 'name:static-rules')
  .then(async ({ response }) => `ok ${response.status} ${await response.text()}`, (error: Error) => `error: ${error.message}`);
console.log(`RESULT ${JSON.stringify({ outcome, ...hits })}`);
process.exit(0);
