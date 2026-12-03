import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * scripts/runtime-update-check.sh が比べるイメージを、コードのリリース（v<版>）から選ぶこと。
 * 本物の gh・docker は呼ばない（PATH の先頭に偽物を置く）。偽の docker は、受けた引数を書いて失敗し、スクリプトをそこで止める。
 */
describe('runtime-update-check.sh: 比べるリリース', () => {
  let dir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sora-runtime-check-'));
    // GitHub の「最新のリリース」が、データのリリース（判例の索引）になった状態
    writeFileSync(
      join(dir, 'gh'),
      `#!/bin/sh
case "$1 $2" in
  "release view") echo cross-index-2 ;;
  "release list") printf '%s\\n' cross-index-2 v5.9.0 v5.10.0 v4.2.0 ;;
  *) exit 1 ;;
esac
`,
    );
    writeFileSync(join(dir, 'docker'), `#!/bin/sh\necho "$*" >> "${join(dir, 'docker.log')}"\nexit 1\n`);
    chmodSync(join(dir, 'gh'), 0o755);
    chmodSync(join(dir, 'docker'), 0o755);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('データのリリースが最新でも、版の最も新しいコードのリリースのイメージを取る', () => {
    const run = Bun.spawnSync(['bash', 'scripts/runtime-update-check.sh'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, DRY_RUN: '1', IMAGE: 'ghcr.io/example/sora' },
    });
    expect(run.exitCode).not.toBe(0); // 偽の docker が止める
    expect(readFileSync(join(dir, 'docker.log'), 'utf8').split('\n')[0]).toBe('pull -q ghcr.io/example/sora:5.10.0');
  });
});
