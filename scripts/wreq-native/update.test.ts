import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dropLockedPackages, parseMaxChromeProfile, parseWreqUtilPatches, patchCargoToml, readContainerfilePins, readMaxChromeProfile, readPackageVersion, setMaxChromeProfile } from './update.js';

const UPSTREAM_CARGO = `[package]
name = "wreq-js"
version = "3.2.0"

[dependencies]
# HTTP client with browser impersonation
wreq = { version = "0.16.0", default-features = false, features = ["cookies", "gzip"] }
wreq-util = { version = "0.2.0", features = ["emulation-serde", "tokio-rt"] }
webpki-root-certs = "1.0.9"

[build-dependencies]
serde = { version = "1.0.229", features = ["derive"] }
wreq-util = { version = "0.2.0", features = ["emulation-serde", "tokio-rt"] }

[profile.release]
lto = true
`;

const WREQ_REV = 'cd76bcdf1307153de289d34e072528bdf0510a3b';
const BTLS_REV = '129887582a538b8f4dcf371d15c953335312ca37';
const HTTP2_REV = '3219d38910c22105ea7fc5464696f26589432e9c';

const PINS = {
  wreqUtilRev: '917d2581d6761a94db66466caa6c2eb4d4cdbd43',
  wreqVersion: '0.16.1',
  patches: {
    wreq: { repo: 'wreq', rev: WREQ_REV },
    btls: { repo: 'btls', rev: BTLS_REV },
    'btls-sys': { repo: 'btls', rev: BTLS_REV },
    http2: { repo: 'http2', rev: HTTP2_REV },
  },
};

describe('patchCargoToml', () => {
  test('wreq の版を固定し、wreq-util（dependencies と build-dependencies の 2 つ）を git の rev に向け、[patch.crates-io] を足す', () => {
    const out = patchCargoToml(UPSTREAM_CARGO, PINS);
    expect(out).toContain('wreq = { version = "=0.16.1", default-features = false, features = ["cookies", "gzip"] }');
    expect(out.match(/wreq-util = \{ git = "https:\/\/github.com\/0x676e67\/wreq-util", rev = "917d2581d6761a94db66466caa6c2eb4d4cdbd43", features/g)).toHaveLength(2);
    expect(out).not.toContain('wreq-util = { version');
    expect(out).toContain('[patch.crates-io]');
    expect(out).toContain(`[patch.crates-io]
wreq = { git = "https://github.com/0x676e67/wreq", rev = "${WREQ_REV}" }
btls = { git = "https://github.com/0x676e67/btls", rev = "${BTLS_REV}" }
btls-sys = { git = "https://github.com/0x676e67/btls", rev = "${BTLS_REV}" }
http2 = { git = "https://github.com/0x676e67/http2", rev = "${HTTP2_REV}" }
`);
    // ほかの行は、そのまま
    expect(out).toContain('webpki-root-certs = "1.0.9"');
    expect(out).toContain('[profile.release]\nlto = true');
  });

  test('想定と違う形は、黙って通さずに落とす', () => {
    expect(() => patchCargoToml(UPSTREAM_CARGO.replace('wreq = {', 'wreq_ = {'), PINS)).toThrow('wreq の version の指定');
    expect(() => patchCargoToml(UPSTREAM_CARGO.replace(/\[build-dependencies\][\s\S]*\[profile/, '[profile'), PINS)).toThrow('1 箇所');
    expect(() => patchCargoToml(`${UPSTREAM_CARGO}\n[patch.crates-io]\nfoo = "1"\n`, PINS)).toThrow('[patch.crates-io]');
  });
});

describe('parseWreqUtilPatches / readPackageVersion', () => {
  const WREQ_UTIL_CARGO = `[package]
name = "wreq-util"
version = "0.2.0"

[dependencies]
http2 = { version = "0.5.17", optional = true }

[patch.crates-io]
wreq = { git = "https://github.com/0x676e67/wreq", rev = "${WREQ_REV}" }
btls = { git = "https://github.com/0x676e67/btls", rev = "${BTLS_REV}" }
btls-sys = { git = "https://github.com/0x676e67/btls", rev = "${BTLS_REV}" }
# 上流が足した差し替え
http2 = { git = "https://github.com/0x676e67/http2", rev = "${HTTP2_REV}" }
`;

  // 上流が netty・http2 を足したとき、決め打ちの 3 つだけを写していて、crates.io の netty（機能 http2 が無い）を選び、解決に失敗した
  test('wreq-util の [patch.crates-io] の差し替えを、全部、並びのまま読む', () => {
    expect(parseWreqUtilPatches(WREQ_UTIL_CARGO)).toEqual(PINS.patches);
    expect(Object.keys(parseWreqUtilPatches(WREQ_UTIL_CARGO))).toEqual(['wreq', 'btls', 'btls-sys', 'http2']);
    expect(parseWreqUtilPatches(`${WREQ_UTIL_CARGO}\n[profile.release]\nlto = true\n`)).toEqual(PINS.patches);
    expect(readPackageVersion(WREQ_UTIL_CARGO)).toBe('0.2.0');
  });

  test('読めない行（rev が無い・ブランチの指定・知らない持ち主）は、飛ばさずに落とす', () => {
    const http2 = /^http2 = \{ git.*$/m;
    for (const bad of [
      'http2 = "0.5"',
      'http2 = { git = "https://github.com/0x676e67/http2", branch = "master" }',
      `http2 = { git = "https://github.com/someone-else/http2", rev = "${HTTP2_REV}" }`,
    ])
      expect(() => parseWreqUtilPatches(WREQ_UTIL_CARGO.replace(http2, bad))).toThrow('読めない行');
  });

  test('[patch.crates-io] が無い・wreq が無い・同じリポジトリの rev が違うときは落とす', () => {
    expect(() => parseWreqUtilPatches(WREQ_UTIL_CARGO.replace('[patch.crates-io]', '[other]'))).toThrow('[patch.crates-io] が無い');
    expect(() => parseWreqUtilPatches(WREQ_UTIL_CARGO.replace(/^wreq = .*$/m, ''))).toThrow('wreq が無い');
    expect(() => parseWreqUtilPatches(WREQ_UTIL_CARGO.replace(/(btls-sys.*rev = ")1298/, '$1ffff'))).toThrow('rev が違う');
  });
});

describe('dropLockedPackages', () => {
  // 上流が http2 を差し替えたとき、前回の Cargo.lock の http2 0.5.17（crates.io）に留まり、netty が求める 0.5.20 とぶつかった
  test('差し替えるクレートの固定だけを外す（名前の前方一致では外さない。ほかの依存と、先頭の行はそのまま）', () => {
    const pkg = (name: string, extra = '') => `[[package]]\nname = "${name}"\nversion = "0.5.17"\n${extra}`;
    const head = '# This file is automatically @generated by Cargo.\nversion = 4\n';
    const lock = [head, pkg('btls'), pkg('http', 'dependencies = [\n "http2",\n]\n'), pkg('http2'), pkg('http2-extra')].join('\n');
    expect(dropLockedPackages(lock, ['btls', 'http2'])).toBe([head, pkg('http', 'dependencies = [\n "http2",\n]\n'), pkg('http2-extra')].join('\n'));
  });
});

describe('parseMaxChromeProfile（wreq-util の src/emulate.rs）', () => {
  const EMULATE_RS = `define_enum!(
    Profile, Chrome100,
    Emulation,

    // Chrome versions
    Chrome100 => ("chrome_100", v100::emulation),
    Chrome153 => ("chrome_153", v153::emulation),
    Chrome154 => ("chrome_154", v154::emulation),
    // Edge versions
    Edge101 => ("edge_101", edge101::emulation),
    Firefox139 => ("firefox_139", firefox139::emulation),
);`;

  test('Profile の一覧から、Chrome の最大の版を読む（edge・firefox は数えない）', () => {
    expect(parseMaxChromeProfile(EMULATE_RS)).toBe(154);
  });

  test('並びに依らず、最大を返す（文字列の比べ方ではなく、数として）', () => {
    expect(parseMaxChromeProfile('("chrome_155", a), ("chrome_100", b)')).toBe(155);
  });

  test('chrome のプロファイルが 1 つも読めなければ落とす（上流の書き方が変わった）', () => {
    expect(() => parseMaxChromeProfile('Firefox139 => ("firefox_139", f),')).toThrow('chrome_');
  });
});

describe('readMaxChromeProfile / setMaxChromeProfile', () => {
  const CONTAINERFILE = 'ARG WREQ_JS_VERSION=3.2.0\nARG WREQ_MAX_CHROME_PROFILE=154\nFROM x AS y\n';

  test('ARG WREQ_MAX_CHROME_PROFILE を読む', () => {
    expect(readMaxChromeProfile(CONTAINERFILE)).toBe(154);
  });

  test('その 1 行だけを書き換える', () => {
    expect(setMaxChromeProfile(CONTAINERFILE, 155)).toBe(CONTAINERFILE.replace('=154', '=155'));
  });

  test('136 未満・3 桁でない版は、書かずに落とす', () => {
    for (const bad of [135, 15, 1550, 154.5, Number.NaN]) expect(() => setMaxChromeProfile(CONTAINERFILE, bad)).toThrow('Chrome の版');
  });

  test('ARG が無い・2 つあるときは落とす（形が変わったのを、黙って通さない）', () => {
    expect(() => readMaxChromeProfile('FROM x\n')).toThrow('WREQ_MAX_CHROME_PROFILE');
    expect(() => setMaxChromeProfile(`${CONTAINERFILE}ARG WREQ_MAX_CHROME_PROFILE=150\n`, 155)).toThrow('WREQ_MAX_CHROME_PROFILE');
  });

  test('実際の Containerfile から読める', () => {
    const max = readMaxChromeProfile(readFileSync(new URL('../../Containerfile', import.meta.url), 'utf8'));
    expect(max).toBeGreaterThanOrEqual(136);
    expect(max).toBeLessThan(1000);
  });
});

describe('readContainerfilePins（実際の Containerfile）', () => {
  test('wreq-native の段のイメージ・wreq-js のタグ・コミットを読める', () => {
    const pins = readContainerfilePins(readFileSync(new URL('../../Containerfile', import.meta.url), 'utf8'));
    expect(pins.rustImage).toMatch(/^docker\.io\/library\/rust:\d+\.\d+\.\d+-bookworm$/);
    expect(pins.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pins.rev).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe('open-pr.sh が作る枝', () => {
  // 決まりに合わない名前だと、.githooks/pre-push が、その枝への人の push（直しの追加）を止める
  test('枝の名前は、.githooks/pre-push の決まりに合う', () => {
    const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
    const branch = read('scripts/wreq-native/open-pr.sh').match(/^branch="([^"]+)"$/m)?.[1].replace('$max', '157');
    const pattern = read('.githooks/pre-push').match(/^pattern='([^']+)'$/m)?.[1];
    expect(branch).toMatch(new RegExp(pattern as string));
  });
});
