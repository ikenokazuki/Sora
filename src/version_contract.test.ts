import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { SORA_VERSION } from './types.js';
import { installExternalApiFixtures } from './test_fixtures/external_apis.js';
describe('version contract', () => {
  test('runtime matches package', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(SORA_VERSION).toBe(pkg.version);
  });
  test('detailed health reports the same version', async () => {
    const { checkDetailedHealth } = await import('./services/health.js');
    const restore = installExternalApiFixtures(); // 外部への疎通確認（気象庁・P2P地震情報・e-Gov）は、固定応答にする
    try {
      const report = await checkDetailedHealth();
      expect(report.version).toBe(SORA_VERSION);
    } finally {
      restore();
    }
  });
});
