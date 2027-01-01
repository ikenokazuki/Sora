import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BUNDLE } from '../scripts/build-binary.js';

const root = (path: string) => new URL(`../${path}`, import.meta.url);
const containerfile = readFileSync(root('Containerfile'), 'utf8');
const arg = (name: string): string | undefined => containerfile.match(new RegExp(`^ARG ${name}=(\\S+)$`, 'm'))?.[1];
/** `FROM … AS <name>` の段の中身（次の FROM まで） */
const stageOf = (name: string): string => containerfile.split(/^FROM /m).find((stage) => new RegExp(`^\\S+ AS ${name}\\n`).test(stage)) ?? '';

describe('Containerfile の固定: wreq-js の native をソースからビルドする段', () => {
  test('ソースの版は、bun.lock でインストールされる wreq-js と同じ（JS と native の版を食い違わせない）', () => {
    const installed = JSON.parse(readFileSync(root('node_modules/wreq-js/package.json'), 'utf8')).version as string;
    // 食い違ったら: Containerfile の WREQ_JS_VERSION を上げ、WREQ_JS_REV を、そのタグ（v<版>）のコミットの SHA にし、
    // bun scripts/wreq-native/update.ts で vendor/wreq-js の固定を作り直す
    expect(arg('WREQ_JS_VERSION')).toBe(installed);
  });

  test('コミットは、40 桁の SHA で固定する（タグが動いても、別のソースをビルドしない）', () => {
    expect(arg('WREQ_JS_REV')).toMatch(/^[0-9a-f]{40}$/);
  });

  test('自前の native は、npm のビルド済みの native と同じ場所（@wreq-js/binding-linux-x64-gnu の中）を置き換える', () => {
    // 実行ファイルは、native を埋め込まず、実行ファイルの隣の node_modules の、この場所から読む（patches/wreq-js@3.2.0.patch）。
    // 最終段（実行ファイルが読む）・compile の段（ビルドの時点のプロファイルの確認）・prod-deps の段（イメージの確認に足す node_modules）で置く
    const copy = 'COPY --from=wreq-native /wreq-js.linux-x64-gnu.node /app/node_modules/@wreq-js/binding-linux-x64-gnu/wreq-js.linux-x64-gnu.node\n';
    for (const stage of ['compile', 'prod-deps']) expect(stageOf(stage)).toContain(copy);
    expect(containerfile.split(/^FROM /m).at(-1)).toContain(copy);
    // 置き換える前にファイルがあることを確かめる（wreq-js のパッケージの構成が変わったら、黙って npm のものを使い続けずに、ビルドを落とす）
    expect(containerfile).toContain('test -f node_modules/@wreq-js/binding-linux-x64-gnu/wreq-js.linux-x64-gnu.node');
  });

  test('wreq-js の JS は、native を @wreq-js/binding-<target> からも探す（上の置き換えが効く前提。wreq-js を上げて探し方が変わったら、ここで気づく）', () => {
    const dist = readFileSync(root('node_modules/wreq-js/dist/wreq-js.js'), 'utf8');
    expect(dist).toMatch(/@wreq-js\/binding-\$\{target\}/);
  });
});

describe('vendor/wreq-js の固定（上流の wreq-util の新しい Chrome プロファイル）', () => {
  const pins = JSON.parse(readFileSync(root('vendor/wreq-js/pins.json'), 'utf8')) as {
    wreqJs: { version: string; rev: string };
    wreqUtilRev: string;
    wreqVersion: string;
    patches: Record<string, { repo: string; rev: string }>;
    cargoImage: string;
  };
  const patch = readFileSync(root('vendor/wreq-js/Cargo.toml.patch'), 'utf8');
  const lock = readFileSync(root('vendor/wreq-js/Cargo.lock'), 'utf8');

  test('pins.json の wreq-js のタグ・コミットと cargo のイメージが、Containerfile と同じ', () => {
    expect(pins.wreqJs).toEqual({ version: arg('WREQ_JS_VERSION') as string, rev: arg('WREQ_JS_REV') as string });
    expect(containerfile).toContain(`FROM ${pins.cargoImage} AS wreq-native`);
  });

  test('patch が、pins.json の rev（wreq-util と、差し替えの全部）と wreq の版に向いている', () => {
    expect(patch).toContain(`rev = "${pins.wreqUtilRev}"`);
    expect(Object.keys(pins.patches)).toContain('wreq');
    const section = patch.slice(patch.indexOf('+[patch.crates-io]'));
    expect([...section.matchAll(/^\+([\w-]+) = \{ git = .*$/gm)].map((m) => m[0])).toEqual(
      Object.entries(pins.patches).map(([name, { repo, rev }]) => `+${name} = { git = "https://github.com/0x676e67/${repo}", rev = "${rev}" }`),
    );
    expect(patch).toContain(`wreq = { version = "=${pins.wreqVersion}"`);
  });

  test('Cargo.lock の git の依存が、同じ rev に固定されている（手で直して、patch と食い違わせない）', () => {
    const sources = new Set([...lock.matchAll(/^source = "git\+([^"]+)"$/gm)].map((m) => m[1]));
    expect(sources).toEqual(
      new Set([
        `https://github.com/0x676e67/wreq-util?rev=${pins.wreqUtilRev}#${pins.wreqUtilRev}`,
        ...Object.values(pins.patches).map(({ repo, rev }) => `https://github.com/0x676e67/${repo}?rev=${rev}#${rev}`),
      ]),
    );
  });

  test('native の直し（body-cancel.patch・removed-options.patch）を、Cargo.toml.patch のあとに当てる。それぞれ、決めた 1 ファイルだけを触る', () => {
    expect(containerfile).toContain('COPY vendor/wreq-js/Cargo.toml.patch vendor/wreq-js/Cargo.lock vendor/wreq-js/body-cancel.patch vendor/wreq-js/removed-options.patch /vendor/');
    expect(containerfile).toContain('git apply /vendor/Cargo.toml.patch && git apply /vendor/body-cancel.patch && git apply /vendor/removed-options.patch');
    const bodyCancel = readFileSync(root('vendor/wreq-js/body-cancel.patch'), 'utf8');
    expect([...bodyCancel.matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1])).toEqual(['rust/src/client.rs']);
    const removedOptions = readFileSync(root('vendor/wreq-js/removed-options.patch'), 'utf8');
    expect([...removedOptions.matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1])).toEqual(['rust/src/custom_emulation.rs']);
  });

  test('WREQ_MAX_CHROME_PROFILE は、3 桁の Chrome の版で、wreq の最小（136）以上', () => {
    const max = arg('WREQ_MAX_CHROME_PROFILE');
    expect(max).toMatch(/^\d{3}$/);
    expect(Number(max)).toBeGreaterThanOrEqual(136);
  });
});

describe('Bun の版（イメージと CI をそろえる）', () => {
  test('Containerfile の oven/bun は、版を固定し、CI の全ジョブの bun-version と同じ（CI で確かめていない版でイメージを作らない）', () => {
    const images = [...containerfile.matchAll(/^FROM docker\.io\/oven\/bun:(\S+) /gm)].map((m) => m[1]);
    expect(images.length).toBeGreaterThan(0);
    for (const tag of images) expect(tag).toMatch(/^\d+\.\d+\.\d+$/);
    const workflows = ['test.yml', 'live-tools.yml', 'docker-publish.yml', 'wreq-native-update.yml'].flatMap((name) =>
      [...readFileSync(root(`.github/workflows/${name}`), 'utf8').matchAll(/^\s+bun-version: (\S+)$/gm)].map((m) => `${name}: ${m[1]}`),
    );
    expect(workflows.length).toBeGreaterThanOrEqual(4);
    expect(new Set(images).size).toBe(1);
    expect(workflows.filter((line) => !line.endsWith(`: ${images[0]}`))).toEqual([]);
  });

  test('実機の確認（scripts/vps-check.sh）が使う Bun のイメージも、同じ版（Sora のイメージには bun が無いので、公開の Bun のイメージで動かす）', () => {
    const version = containerfile.match(/^FROM docker\.io\/oven\/bun:(\S+) /m)?.[1];
    expect(readFileSync(root('scripts/vps-check.sh'), 'utf8')).toContain(`check_image='docker.io/oven/bun:${version}-distroless'`);
  });
});

describe('依存に当てるパッチ（patchedDependencies）', () => {
  const patched = (JSON.parse(readFileSync(root('package.json'), 'utf8')).patchedDependencies ?? {}) as Record<string, string>;

  test('bun install をする段は、その前にパッチのフォルダをコピーする（無いと、イメージのビルドが失敗する）', () => {
    expect(Object.keys(patched).length).toBeGreaterThan(0);
    const stages = containerfile.split(/^FROM /m).filter((stage) => /^RUN bun install /m.test(stage));
    expect(stages.length).toBeGreaterThan(0);
    for (const stage of stages) expect(stage.indexOf('\nCOPY patches ./patches\n')).toBeGreaterThan(-1);
    for (const stage of stages) expect(stage.indexOf('\nCOPY patches ./patches\n')).toBeLessThan(stage.search(/^RUN bun install /m));
  });

  test('turndown の仕上げは、空白の長い並びで二乗にならない形（パッチが当たっている）', () => {
    expect(patched['turndown@7.2.5']).toBe('patches/turndown@7.2.5.patch');
    for (const file of ['turndown.cjs.js', 'turndown.es.js']) {
      // 直した行があることを確かめる（パッチの説明のコメントには、前の正規表現の字がある）
      expect(readFileSync(root(`node_modules/turndown/lib/${file}`), 'utf8')).toContain("return output.join('').replace(/^[\\t\\r\\n]+/, '').trimEnd();");
    }
  });

  test('wreq-js は、native を固定の名前で読む（compile の実行ファイルに native が入る。無いと、実行ファイルは Bun の fetch に落ちる）', () => {
    expect(patched['wreq-js@3.2.0']).toBe('patches/wreq-js@3.2.0.patch');
    // Bun が読むのは exports の "bun"（.cjs）
    expect(readFileSync(root('node_modules/wreq-js/dist/wreq-js.cjs'), 'utf8')).toContain('return require("@wreq-js/binding-linux-x64-gnu");');
  });

  test('住所のライブラリは、読み直さずに新しいインスタンスを作れる（compile の実行ファイルでは、モジュールを読み直せない）', () => {
    expect(patched['@geolonia/normalize-japanese-addresses@3.1.3']).toBe('patches/@geolonia%2Fnormalize-japanese-addresses@3.1.3.patch');
    expect(readFileSync(root('node_modules/@geolonia/normalize-japanese-addresses/dist/main-node-esm.mjs'), 'utf8')).toContain('export { config, normalize, requestHandlers, version, __soraCreateInstance };');
  });
});

describe('Sora の実行ファイル（scripts/build-binary.ts。本体と、信頼できない入力を読む子の入口を、1 つにまとめる）', () => {
  const finalStage = containerfile.split(/^FROM /m).at(-1) ?? '';

  test('compile の入口は src/compiled_main.ts で、子の入口（PDF の解析・ページの変換・住所データの構築）を、その振り分けが読み込む（無いと、strict は起動しない）', () => {
    expect(stageOf('compile')).toContain('RUN bun scripts/build-binary.ts /app/sora');
    expect(readFileSync(root('package.json'), 'utf8')).toContain('"build": "bun --no-env-file scripts/build-binary.ts sora"');
    expect(BUNDLE.entrypoints).toEqual([fileURLToPath(root('src/compiled_main.ts'))]);
    // wreq-js の native は、どの種類も埋め込まない（埋め込むと、起動のたびに一時フォルダへ書き出してから読む。使わない musl の分だけで 9 MB ある）
    expect(BUNDLE.external).toContain('@wreq-js/binding-*');
    const main = readFileSync(root('src/compiled_main.ts'), 'utf8');
    for (const entry of ['./pdf_child_main.js', './html_convert_child_main.js', './services/address_build_main.js']) expect(main).toContain(`import('${entry}')`);
  });

  test('最終段は、実行ファイルを入口にし、bun・node_modules の全体・JS のまとめを置かない', () => {
    expect(finalStage).toContain('COPY --from=compile /app/sora /app/sora\n');
    expect(finalStage).toContain('ENTRYPOINT ["/usr/bin/tini", "--", "/app/sora"]');
    expect(finalStage).not.toMatch(/\/usr\/local\/bin\/bun|server\.js|pdf-parse\.js|html-convert\.js|address-build\.js|COPY --from=\S+ \/app\/node_modules \/app\/node_modules/);
  });

  test('埋め込んだ native を、共有の /tmp に書き出させない（BUN_TMPDIR=/dev/null。/tmp は別の uid の子と共有。書き出しが要る native は、読み込みに失敗する）', () => {
    expect(finalStage).toMatch(/^ENV BUN_TMPDIR=\/dev\/null$/m);
  });

  test('イメージの確認（scripts/verify-image.sh）の docker build は、どれも -f でファイルを指定する（docker は Containerfile を探さない。podman の docker 互換は探すので、手元では気づかない）', () => {
    const builds = readFileSync(root('scripts/verify-image.sh'), 'utf8').split('\n').filter((line) => /^\s*docker build /.test(line));
    expect(builds.length).toBeGreaterThan(0);
    expect(builds.filter((line) => !/ -f \S/.test(line))).toEqual([]);
  });
});

describe('イメージに入るライセンスの表示', () => {
  const finalStage = containerfile.split(/^FROM /m).at(-1) ?? '';

  test('最後の段が、LICENSE・NOTICE と、NOTICE が挙げる Apache-2.0 の部品（wreq-js の native に静的に入る wreq・btls・BoringSSL など）のライセンスの本文を入れる', () => {
    expect(finalStage).toMatch(/^COPY LICENSE NOTICE \/usr\/share\/licenses\/sora\/$/m);
    expect(finalStage).toMatch(/^COPY --from=wreq-native \/usr\/share\/common-licenses\/Apache-2\.0 \/usr\/share\/licenses\/sora\/Apache-2\.0$/m);
    expect(readFileSync(root('NOTICE'), 'utf8')).toContain('/usr/share/licenses/sora/');
  });

  test('HTS の推測に使う zeiban の実行ファイル（node_modules の中）のライセンスを入れる。npm の版は、範囲でなく 1 つに固定する', () => {
    expect(finalStage).toContain('COPY --from=compile /app/node_modules/zeiban-bin-linux-x64/LICENSE /usr/share/licenses/zeiban/LICENSE\n');
    // Sora の実行ファイルの隣の node_modules から探す（src/services/hts_model.ts の zeibanSearchDir）
    expect(finalStage).toContain('COPY --from=compile /app/node_modules/zeiban-bin-linux-x64/zeiban /app/node_modules/zeiban-bin-linux-x64/zeiban\n');
    // 実行ファイルが無ければ、ビルドを落とす（npm のパッケージの構成が変わったとき、黙って WebAssembly に戻らないため）
    expect(stageOf('compile')).toContain('test -x node_modules/zeiban-bin-linux-x64/zeiban');
    const optional = JSON.parse(readFileSync(root('package.json'), 'utf8')).optionalDependencies as Record<string, string>;
    expect(optional['zeiban-bin-linux-x64']).toMatch(/^\d+\.\d+\.\d+$/);
    // arm64 の Linux（ソースから動かすとき）の実行ファイルも、同じ版に固定する
    expect(optional['zeiban-bin-linux-arm64']).toBe(optional['zeiban-bin-linux-x64']);
    expect(readFileSync(root('NOTICE'), 'utf8')).toContain('/usr/share/licenses/zeiban/');
  });
});

describe('ビルドの文脈（Containerfile が読むリポジトリのファイル）', () => {
  /** イメージの材料: COPY の元・bun scripts/ の入口（と、その script が読む src）・builder から最後の段に写すリポジトリのファイル */
  const imageInputs = (): string[] => {
    const inputs = new Set<string>();
    for (const m of containerfile.matchAll(/^COPY (?!--from)(.+) \S+$/gm)) for (const src of (m[1] ?? '').split(' ')) if (src !== '.') inputs.add(src.replace(/\*$/, ''));
    for (const m of containerfile.matchAll(/^RUN bun (scripts\/\S+)/gm)) {
      inputs.add(m[1] ?? '');
      for (const i of readFileSync(root(m[1] ?? ''), 'utf8').matchAll(/'\.\.\/(src\/[^']+)\.[jt]s'/g)) inputs.add(`${i[1]}.ts`);
    }
    for (const m of containerfile.matchAll(/^COPY --from=builder \/app\/(\S+) /gm)) if (existsSync(root(m[1] ?? ''))) inputs.add(m[1] ?? '');
    return [...inputs];
  };

  test('イメージの材料を変える PR では、containerfile-check（イメージを実際にビルドする CI）が動く', () => {
    const workflow = readFileSync(root('.github/workflows/containerfile-check.yml'), 'utf8');
    const block = workflow.slice(workflow.indexOf('    paths:\n'), workflow.indexOf('\nconcurrency:'));
    const globs = [...block.matchAll(/^ {6}- (\S+)$/gm)].map((m) => new Bun.Glob(m[1] ?? ''));
    const covered = (path: string) => globs.some((g) => g.match(path) || g.match(`${path}/x`));
    const inputs = imageInputs();
    expect(inputs).toContain('scripts/build-ca-bundle.ts');
    expect(inputs).toContain('scripts/build-binary.ts');
    expect(inputs).toContain('src/compiled_main.ts');
    // COPY . . の中身は、.dockerignore で決まる
    if (containerfile.includes('\nCOPY . .\n')) inputs.push('.dockerignore');
    expect(inputs.filter((path) => !covered(path))).toEqual([]);
  });

  test('.dockerignore は、秘密・手元の DB・道具の設定を外し、イメージの材料は外さない', () => {
    const patterns = readFileSync(root('.dockerignore'), 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#'))
      .map((line) => new Bun.Glob(line.replace(/\/$/, '')));
    // ディレクトリに合う形は、その中のすべてを外す（Docker と同じ）
    const ignored = (path: string) => path.split('/').some((_, i, parts) => patterns.some((g) => g.match(parts.slice(0, i + 1).join('/'))));
    for (const path of ['.env', '.env.local', 'src/.env', 'sora.db', 'sora.db-wal', 'data/sora.db', 'src/cache.db', '.claude/settings.json', '.claude/settings.local.json']) {
      expect({ path, ignored: ignored(path) }).toEqual({ path, ignored: true });
    }
    for (const path of [...imageInputs(), 'src/index.ts', 'packages/audio-signature/src/index.ts', 'tsconfig.json']) {
      expect({ path, ignored: ignored(path) }).toEqual({ path, ignored: false });
    }
  });
});

describe('公開のワークフロー（docker-publish.yml）', () => {
  const workflow = readFileSync(root('.github/workflows/docker-publish.yml'), 'utf8');
  const buildJob = workflow.slice(workflow.indexOf('\n  build-candidate:'), workflow.indexOf('\n  live:'));

  test('ビルドするジョブが、metadata-action の OCI のラベル（版・コミット・ソース）をイメージに付ける', () => {
    const meta = buildJob.indexOf('uses: docker/metadata-action@');
    const build = buildJob.indexOf('docker build ');
    expect(meta).toBeGreaterThan(-1);
    expect(build).toBeGreaterThan(meta);
    expect(buildJob).toMatch(/: \$\{\{ steps\.meta\.outputs\.labels \}\}\n/);
    expect(buildJob.slice(build, buildJob.indexOf('\n', build))).toMatch(/ "\$\{label_args\[@\]\}" /);
  });

  test('押す候補のイメージにも、イメージの中の確認（scripts/verify-image.sh）を流す（ビルドのあと、押すイメージとして保存する前）', () => {
    // 土台のイメージは版を固定しないので、Containerfile の PR で確かめたイメージと、押すイメージは別のビルド
    const build = buildJob.indexOf('docker build ');
    const verify = buildJob.indexOf('run: bash scripts/verify-image.sh "$CANDIDATE_TAG"\n');
    expect(verify).toBeGreaterThan(build);
    expect(buildJob.indexOf('docker save ')).toBeGreaterThan(verify);
  });

  test('押すジョブは、リリースの本文（scripts/release-body.ts）を、イメージを押す前に作る（失敗したら、何も押さずに止まる）', () => {
    const pushJob = workflow.slice(workflow.indexOf('\n  build-and-push:'));
    const push = pushJob.indexOf('- name: Retag tested candidate and push\n');
    expect(push).toBeGreaterThan(-1);
    expect(pushJob.indexOf('uses: oven-sh/setup-bun@')).toBeGreaterThan(-1);
    expect(pushJob.indexOf('uses: oven-sh/setup-bun@')).toBeLessThan(push);
    expect(pushJob.indexOf('bun scripts/release-body.ts ')).toBeGreaterThan(-1);
    expect(pushJob.indexOf('bun scripts/release-body.ts ')).toBeLessThan(push);
    expect(pushJob.indexOf('uses: softprops/action-gh-release@')).toBeGreaterThan(push);
  });

  test('タグのビルドは、タグの版と package.json の版が違えば止まる', () => {
    expect(buildJob).toContain("if: startsWith(github.ref, 'refs/tags/v')");
    expect(buildJob).toMatch(/"\$\{GITHUB_REF_NAME#v\}" != "\$version"/);
    expect(buildJob).toContain('version="$(jq -r .version package.json)"');
  });
});
