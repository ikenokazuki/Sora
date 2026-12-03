import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { RELEASE_BODY_LIMIT, releaseBody } from './release-body.js';

const URL_FULL = 'https://github.com/ikenokazuki/Sora/blob/v9.9.9/RELEASE_NOTES.md';

describe('releaseBody（タグのビルドで作る GitHub のリリースの本文）', () => {
  test('RELEASE_NOTES.md の最初の版の節だけを取り出す（次の版の見出しの前まで）', () => {
    const notes = '# Sora v2 — 新しい\n\n## 変更\n\n- a\n- b\n\n# Sora v1 — 古い\n\n- c\n';
    expect(releaseBody(notes, URL_FULL)).toBe('# Sora v2 — 新しい\n\n## 変更\n\n- a\n- b\n\n');
  });

  test('GitHub の上限を超えるときは、上限の手前の項目の区切りで切り、続きを RELEASE_NOTES.md へのリンクにする', () => {
    const item = `- ${'あ'.repeat(998)}\n`;
    const notes = `# Sora v2\n\n## 変更\n\n${item.repeat(200)}\n# Sora v1\n`;
    const body = releaseBody(notes, URL_FULL);
    expect(body.length).toBeLessThanOrEqual(RELEASE_BODY_LIMIT);
    expect(body).toContain(`](${URL_FULL})`);
    // 項目の途中では切らない
    const kept = body.slice(0, body.lastIndexOf('\n\n（'));
    expect(kept.endsWith(item.trimEnd())).toBe(true);
    expect(kept).not.toContain('# Sora v1');
  });

  test('いまの RELEASE_NOTES.md の本文は、上限の中に収まる（切ったときは、続きのリンクが付く）', () => {
    const notes = readFileSync(new URL('../RELEASE_NOTES.md', import.meta.url), 'utf8');
    const body = releaseBody(notes, URL_FULL);
    expect(body.startsWith('# Sora v')).toBe(true);
    expect(body.length).toBeLessThanOrEqual(RELEASE_BODY_LIMIT);
  });
});
