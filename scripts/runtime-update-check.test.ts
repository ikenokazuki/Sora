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

/**
 * イメージの Bun の版の読み方。AOT のイメージ（v5.0.0 から）は bun が無いので、Sora の実行ファイルの --version の「Bun x.y.z」を読む。
 * 実行ファイルが無い前のイメージは、bun --version。偽の docker は、Bun を読んだあとの distroless の段で失敗して、スクリプトを止める。
 */
describe('runtime-update-check.sh: イメージの Bun の版', () => {
  let dir = '';

  const run = (aot: boolean) => {
    writeFileSync(
      join(dir, 'gh'),
      `#!/bin/sh
case "$1 $2" in
  "release view") echo v5.1.0 ;;
  "release list") echo v5.1.0 ;;
  "api repos/oven-sh/bun/releases/latest") echo bun-v1.5.0 ;;
  *) exit 1 ;;
esac
`,
    );
    writeFileSync(
      join(dir, 'docker'),
      `#!/bin/sh
echo "$*" >> "${join(dir, 'docker.log')}"
case "$*" in
  "pull -q "*) exit 0 ;;
  *"--entrypoint /usr/lib/chromium/chromium"*) echo "Chromium 148.0.7778.167" ;;
  *"debian:bookworm-slim"*) echo "148.0.7778.167-1~deb12u1" ;;
  *"--entrypoint /app/sora"*) ${aot ? `printf 'Sora 5.1.0\\nBun 1.5.0\\n'` : `echo 'exec: "/app/sora": no such file or directory' >&2; exit 127`} ;;
  *"--entrypoint /usr/local/bin/bun"*) echo 1.4.4 ;;
  *) exit 1 ;;
esac
`,
    );
    writeFileSync(join(dir, 'curl'), `#!/bin/sh\necho '{"versions":[{"version":"148.0.7778.167"}]}'\n`);
    for (const name of ['gh', 'docker', 'curl']) chmodSync(join(dir, name), 0o755);
    Bun.spawnSync(['bash', 'scripts/runtime-update-check.sh'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, DRY_RUN: '1', IMAGE: 'ghcr.io/example/sora' },
    });
    return readFileSync(join(dir, 'docker.log'), 'utf8')
      .split('\n')
      .filter((line) => line.includes('--version') && !line.includes('chromium'));
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sora-runtime-check-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('AOT のイメージ: Sora の実行ファイルの --version から読み、bun は探さない', () => {
    expect(run(true)).toEqual(['run --rm --entrypoint /app/sora ghcr.io/example/sora:5.1.0 --version']);
  });

  test('前のイメージ（実行ファイルが無い）: bun --version に戻る', () => {
    expect(run(false)).toEqual(['run --rm --entrypoint /app/sora ghcr.io/example/sora:5.1.0 --version', 'run --rm --entrypoint /usr/local/bin/bun ghcr.io/example/sora:5.1.0 --version']);
  });
});
