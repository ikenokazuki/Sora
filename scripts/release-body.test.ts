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

  /** 切ったときに末尾に付ける注（続きのリンク）の長さ。切った本文の最後の項目のあとの部分 */
  const noteLength = (): number => {
    const body = releaseBody(`# Sora v2\n\n${`- ${'あ'.repeat(998)}\n`.repeat(200)}`, URL_FULL);
    return body.length - body.lastIndexOf('\n\n（') - 1;
  };

  test('項目の区切りが、ちょうど上限から注を引いた位置にあっても、上限を超えない', () => {
    const head = '# Sora v9\n\n- ';
    const at = RELEASE_BODY_LIMIT - noteLength();
    for (const shift of [-2, -1, 0, 1, 2]) {
      const notes = `${head}${'あ'.repeat(at + shift - head.length)}\n- tail ${'x'.repeat(10_000)}\n`;
      const body = releaseBody(notes, URL_FULL);
      expect({ shift, length: body.length <= RELEASE_BODY_LIMIT }).toEqual({ shift, length: true });
      expect(body).toContain(`](${URL_FULL})`);
    }
  });

  test('上限の手前に項目の区切りが無ければ、行の区切りで切る（本文を捨てて注だけにしない）', () => {
    const line = `${'x'.repeat(999)}\n`;
    const body = releaseBody(`# Sora v9\n\n${line.repeat(200)}`, URL_FULL);
    expect(body.length).toBeLessThanOrEqual(RELEASE_BODY_LIMIT);
    expect(body.length).toBeGreaterThan(RELEASE_BODY_LIMIT - noteLength() - line.length);
    expect(body.slice(0, body.lastIndexOf('\n\n（') + 1).endsWith(line)).toBe(true);
  });

  test('リポジトリの中への相対のリンクは、全文のリンクと同じ版の絶対の URL にする（リリースのページでは、相対は /releases/tag/ の下になる）', () => {
    const notes = '# Sora v2\n\n- [3.12](README.md#watch-owner-migration)・[strict](docs/operations/strict.md)・[上](#v5-env)・[外](https://example.com/a)・`[x](y)` ではない\n\n# Sora v1\n';
    expect(releaseBody(notes, URL_FULL)).toBe(
      '# Sora v2\n\n- [3.12](https://github.com/ikenokazuki/Sora/blob/v9.9.9/README.md#watch-owner-migration)'
        + '・[strict](https://github.com/ikenokazuki/Sora/blob/v9.9.9/docs/operations/strict.md)・[上](#v5-env)・[外](https://example.com/a)・`[x](y)` ではない\n\n',
    );
  });

  test('いまの RELEASE_NOTES.md の本文は、上限の中に収まる（切ったときは、続きのリンクが付く）', () => {
    const notes = readFileSync(new URL('../RELEASE_NOTES.md', import.meta.url), 'utf8');
    const body = releaseBody(notes, URL_FULL);
    expect(body.startsWith('# Sora v')).toBe(true);
    expect(body.length).toBeLessThanOrEqual(RELEASE_BODY_LIMIT);
  });
});
