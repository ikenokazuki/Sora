// API の文書の画面（/docs）: 外のスクリプトは、版を固定した 1 つのファイルだけを SRI つきで読む。
// CSP で、それ以外の読み込みと、自分のサーバー以外への接続を止める（CDN や配布物が書き換えられても、Sora のオリジンで動かさない）
import { describe, expect, test } from 'bun:test';
import { app } from './index.js';

const DEFAULT_CSP = "default-src 'none'; frame-ancestors 'none';";

/** CSP の値を、指示の名前 → 値の列にする */
function directives(csp: string | null): Record<string, string[]> {
  return Object.fromEntries((csp ?? '').split(';').map((part) => part.trim().split(/\s+/)).filter((words) => words[0]).map(([name, ...values]) => [name, values]));
}

describe('/docs', () => {
  test('Scalar を版の固定・SRI つきで読み、CSP は、そのファイルだけを許し、接続は自分のサーバーだけにする', async () => {
    const res = await app.request('/docs');
    expect(res.status).toBe(200);
    const html = await res.text();
    const tags = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
    expect(tags).toHaveLength(1);
    const src = tags[0].match(/\bsrc="([^"]+)"/)?.[1];
    expect(src).toMatch(/^https:\/\/cdn\.jsdelivr\.net\/npm\/@scalar\/api-reference@\d+\.\d+\.\d+\/dist\/browser\/standalone\.js$/);
    expect(tags[0]).toMatch(/\bintegrity="sha384-[A-Za-z0-9+/]{64}"/);
    expect(tags[0]).toContain('crossorigin="anonymous"');

    const d = directives(res.headers.get('content-security-policy'));
    expect(d['default-src']).toEqual(["'none'"]);
    expect(d['script-src']).toEqual([src as string]);
    expect(d['connect-src']).toEqual(["'self'"]);
    expect(d['frame-ancestors']).toEqual(["'none'"]);
    expect(d['base-uri']).toEqual(["'none'"]);
    expect(d['form-action']).toEqual(["'none'"]);
    // 外の場所は、スクリプトのファイルだけ（フォントなども自分のサーバーか data: だけ）
    expect(Object.values(d).flat().filter((value) => /^(https?:|\*)/.test(value))).toEqual([src as string]);
    expect(Object.values(d).flat()).not.toContain("'unsafe-eval'");
  });

  test('Scalar の、外へ接続する機能（既定のフォント・AI のチャット・テレメトリ）を、設定で切る', async () => {
    const html = await (await app.request('/docs')).text();
    const config = JSON.parse(html.match(/data-configuration='([^']+)'/)?.[1] ?? '{}');
    expect(config).toMatchObject({ withDefaultFonts: false, agent: { disabled: true }, telemetry: false });
  });
});

describe('ほかの経路', () => {
  test('/ を含め、既定の CSP（何も読み込ませない）', async () => {
    for (const path of ['/', '/health', '/openapi.json']) {
      expect((await app.request(path)).headers.get('content-security-policy'), path).toBe(DEFAULT_CSP);
    }
  });

  test('/swagger は無い（Swagger UI は v5.0.0 で外した。文書は /docs）', async () => {
    expect((await app.request('/swagger')).status).toBe(404);
  });
});
