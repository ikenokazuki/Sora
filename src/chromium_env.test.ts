import { describe, expect, test } from 'bun:test';
import { chromiumEnv, STEALTH_TIMEZONE } from './browser_engine.js';

describe('chromiumEnv（Chromium に渡す環境変数）', () => {
  test('運用者の秘密を渡さず、TZ はステルスのタイムゾーンにする。実行・描画に要るものは渡す', () => {
    const env = chromiumEnv({
      PATH: '/usr/bin',
      HOME: '/root',
      TZ: 'UTC',
      LANG: 'C.UTF-8',
      SSL_CERT_FILE: '/etc/ssl/certs/ca.pem',
      SORA_API_KEY: 'sk-secret',
      SORA_TRACKING_UPS_CLIENT_SECRET: 'ups-secret',
      SORA_ALERT_WEBHOOK_URL: 'https://hooks.example/T0/B0/x',
    });
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/root', TZ: STEALTH_TIMEZONE, LANG: 'C.UTF-8', SSL_CERT_FILE: '/etc/ssl/certs/ca.pem' });
  });

  test('外向きのプロキシの環境変数（大文字・小文字の 8 つ）は渡さない（資格情報が入りうる。Chromium は環境からプロキシを読まず、起動引数で受け取る）', () => {
    const proxy = 'http://op:SECRET_9f@proxy.example:3128';
    const env = chromiumEnv({
      PATH: '/usr/bin',
      HTTP_PROXY: proxy,
      HTTPS_PROXY: proxy,
      ALL_PROXY: 'socks5://op:SECRET_9f@proxy.example:1080',
      NO_PROXY: 'localhost',
      http_proxy: proxy,
      https_proxy: proxy,
      all_proxy: 'socks5://op:SECRET_9f@proxy.example:1080',
      no_proxy: 'localhost',
    });
    expect(env).toEqual({ PATH: '/usr/bin', TZ: STEALTH_TIMEZONE });
  });
});
