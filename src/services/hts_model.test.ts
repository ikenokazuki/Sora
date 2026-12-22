import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ResourceBusyError } from '../errors.js';
import { bodyBudget } from '../net/body_budget.js';
import { SimpleSemaphore } from '../security/fair_queue.js';
import { resetHtsDataForTest } from './hts_data.js';
import { bothAnswer, modelAnswer } from '../test_fixtures/hts_model.js';
import { within } from '../test_fixtures/wait.js';
import {
  HTS_MODEL_FILES,
  HtsModelInputError,
  HtsModelNoRowsError,
  type HtsModelTariffAnswer,
  classifyHts,
  ensureHtsModel,
  findZeibanBin,
  htsChildConcurrency,
  nativeHtsClassifier,
  setHtsModelForTest,
  setHtsModelShaForTest,
  setZeibanBinForTest,
  zeibanSearchDir,
} from './hts_model.js';

// 関税分類モデルの取得と読み込み。本物のファイル（v0.9.0 は、コアと 2 つの国の小包で約 87MB）は、SORA_TEST_HTS_MODEL_DIR にそのフォルダを渡したときだけ読む（ふだんと CI では飛ばす）。
const realModelDir = process.env.SORA_TEST_HTS_MODEL_DIR;
const tReal = test.skipIf(!realModelDir);

let dir: string;
const env: Record<string, string | undefined> = {};
const setEnv = (k: string, v: string | undefined) => {
  if (!(k in env)) env[k] = process.env[k];
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
};
const names = Object.keys(HTS_MODEL_FILES);

/** モデルのファイルへの取得を数える。respond が応答を返したファイルは、本当には取得しない（失敗・取得中のまま、を作る）。 */
function countFetches(respond?: (name: string) => Promise<Response> | Response | undefined): { urls: string[]; restore: () => void } {
  const original = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (names.some((n) => raw.endsWith(n))) urls.push(raw);
    const faked = respond?.(raw.split('/').pop() ?? '');
    return faked ?? original(input as never, init);
  }) as typeof fetch;
  return { urls, restore: () => { globalThis.fetch = original; } };
}
const fileNames = (urls: string[]) => urls.map((u) => u.split('/').pop()).sort();

describe('HTS classification model (zeiban): fetch and load', () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'sora-hts-model-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    setHtsModelForTest(undefined);
    setZeibanBinForTest(undefined);
    resetHtsDataForTest();
  });
  beforeEach(() => {
    setHtsModelForTest(undefined);
    // ここの試験は、WebAssembly の経路（3 つのファイル）。実行ファイルの経路は、試験の中で場所を決める
    setZeibanBinForTest(null);
    setHtsModelShaForTest(undefined);
    setEnv('SORA_HTS_DIR', join(dir, 'hts'));
    rmSync(join(dir, 'hts'), { recursive: true, force: true });
  });
  afterEach(() => {
    setHtsModelShaForTest(undefined);
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const k of Object.keys(env)) delete env[k];
  });

  /** 中身の違う 3 つのファイルを置いた場所。 */
  function wrongFiles(): string {
    const src = join(dir, 'wrong');
    mkdirSync(src, { recursive: true });
    for (const n of names) writeFileSync(join(src, n), `not ${n}`);
    return `file://${src}/`;
  }

  const US = modelAnswer(['6912004400']);
  const EU = modelAnswer(['6912002990'], { tariff: 'eu' });
  /**
   * 実行ファイルの経路の偽物: 中身が偽物の 6 つのファイル（SHA-256 は、試験の間だけ、その中身に合わせる）と、
   * 頼みの国に応じて答える偽の実行ファイル（国の小包がフォルダに無ければ、答えずに止まる）
   */
  function fakeModel(): void {
    const src = join(dir, 'fake');
    mkdirSync(src, { recursive: true });
    const sha: Record<string, string> = {};
    for (const n of names.filter((n) => n !== 'zeiban.wasm')) {
      writeFileSync(join(src, n), `fake ${n}`);
      sha[n] = createHash('sha256').update(`fake ${n}`).digest('hex');
    }
    setHtsModelShaForTest(sha);
    setEnv('SORA_HTS_MODEL_URL', `file://${src}/`);
    const bin = join(dir, 'fake-zeiban');
    writeFileSync(
      bin,
      `#!/bin/sh\nread -r line\ncase "$line" in\n*'"tariff":"eu"'*) [ -f "$1/tariff-eu.bin" ] || exit 5; echo '${JSON.stringify(EU)}';;\n*) [ -f "$1/tariff-us.bin" ] || exit 5; echo '${JSON.stringify(US)}';;\nesac\n`,
    );
    chmodSync(bin, 0o755);
    setZeibanBinForTest(bin);
  }

  it('fetches only the core and the US pack for a US request, and the EU pack only when a request names EU', async () => {
    fakeModel();
    const fetches = countFetches();
    try {
      expect((await classifyHts({ name: 'Ceramic Coffee Mug', tariff: 'us' })).tariffs.us?.codes[0]).toBe('6912004400');
      expect(fileNames(fetches.urls)).toEqual(['tariff-us.bin', 'tariff-us.json', 'zeiban.bin', 'zeiban.json']);
      expect((await classifyHts({ name: 'Ceramic Coffee Mug', tariff: 'eu' })).tariffs.eu?.codes[0]).toBe('6912002990');
      expect(fileNames(fetches.urls)).toEqual(['tariff-eu.bin', 'tariff-eu.json', 'tariff-us.bin', 'tariff-us.json', 'zeiban.bin', 'zeiban.json']);
    } finally {
      fetches.restore();
    }
  });

  it('keeps answering US requests while the EU pack fails, and remembers the EU failure for an hour', async () => {
    fakeModel();
    const fetches = countFetches((name) => (name === 'tariff-eu.bin' ? new Response('busy', { status: 503 }) : undefined));
    try {
      const eu = await within(5_000, classifyHts({ name: 'Ceramic Coffee Mug', tariff: 'eu' }).catch((e) => e));
      expect(String(eu.message)).toContain('tariff-eu.bin');
      expect((await classifyHts({ name: 'Ceramic Coffee Mug', tariff: 'us' })).tariffs.us?.codes[0]).toBe('6912004400');
      const count = fetches.urls.length;
      const again = await within(5_000, classifyHts({ name: 'Ceramic Coffee Mug', tariff: 'eu' }).catch((e) => e));
      expect(String(again.message)).toContain('EU の小包');
      expect(String(again.message)).toContain('tariff-eu.bin');
      expect(fetches.urls).toHaveLength(count);
    } finally {
      fetches.restore();
    }
  });

  it('answers a US request without waiting for an EU pack that is still downloading', async () => {
    fakeModel();
    let release = () => {};
    const held = new Promise<Response>((resolve) => {
      release = () => resolve(new Response('late', { status: 503 }));
    });
    const fetches = countFetches((name) => (name === 'tariff-eu.bin' ? held : undefined));
    try {
      const eu = classifyHts({ name: 'Ceramic Coffee Mug', tariff: 'eu' }).catch((e) => e);
      const us = await within(3_000, classifyHts({ name: 'Ceramic Coffee Mug', tariff: 'us' }));
      expect(us.tariffs.us?.codes[0]).toBe('6912004400');
      expect(fetches.urls.some((u) => u.endsWith('tariff-eu.bin'))).toBe(true);
      release();
      expect(String((await within(3_000, eu)).message)).toContain('tariff-eu.bin');
    } finally {
      release();
      fetches.restore();
    }
  });

  it('refuses files whose SHA-256 differs from the pinned one, does not save them, and keeps the failure instead of fetching again', async () => {
    setEnv('SORA_HTS_MODEL_URL', wrongFiles());
    const fetches = countFetches();
    try {
      // 同時の呼び出しは 1 回の取得にまとめる（WebAssembly の経路のファイルは 5 つ: 実行部・コア・米国の小包）
      const results = await Promise.allSettled([ensureHtsModel(['us']), ensureHtsModel(['us']), classifyHts({ name: 'Ceramic Coffee Mug', tariff: 'us' })]);
      expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
      expect(String((results[0] as PromiseRejectedResult).reason)).toContain('SHA-256 が違います');
      expect(fetches.urls).toHaveLength(5);
      for (const n of names) expect(existsSync(join(dir, 'hts', 'zeiban', n))).toBe(false);
      // 失敗のあと 1 時間は取り直さず、理由を付けて断る（コアと米国の小包は並べて取るので、先に覚えた失敗の側の名前で断る）
      const again = await classifyHts({ name: 'Ceramic Coffee Mug', tariff: 'us' }).catch((e) => e);
      expect(again.message).toMatch(/^関税分類モデル(（米国の小包）)?を用意できませんでした/);
      expect(again.message).toContain('SHA-256 が違います');
      expect(fetches.urls).toHaveLength(5);
    } finally {
      fetches.restore();
    }
  });

  it('does not remember a busy refusal (the body budget of Sora is full) for an hour: the next call fetches again', async () => {
    setEnv('SORA_HTS_DIR', undefined); // 保存先が無い（DB がメモリ上）ときは、本文の予算の中で読む
    setEnv('SORA_HTS_MODEL_URL', wrongFiles());
    const hold = bodyBudget['totalBytes']() - bodyBudget.used();
    bodyBudget.reserve('name:filler', hold);
    let held = true;
    const fetches = countFetches();
    try {
      expect(await classifyHts({ name: 'Ceramic Coffee Mug', tariff: 'us' }).catch((e) => e)).toBeInstanceOf(ResourceBusyError);
      bodyBudget.release('name:filler', hold);
      held = false;
      // 次の呼び出しは、混み合いを覚えて断らず、取り直す（ここでは、中身の違うファイルなので SHA-256 の誤り）
      const again = await classifyHts({ name: 'Ceramic Coffee Mug', tariff: 'us' }).catch((e) => e);
      expect(again).not.toBeInstanceOf(ResourceBusyError);
      expect(String(again.message)).toContain('SHA-256 が違います');
      expect(fetches.urls).toHaveLength(10);
    } finally {
      if (held) bodyBudget.release('name:filler', hold);
      fetches.restore();
    }
  });

  it('says which file could not be fetched', async () => {
    setEnv('SORA_HTS_MODEL_URL', `file://${join(dir, 'missing')}/`);
    const err = await ensureHtsModel(['us']).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).toMatch(/zeiban\.(wasm|json|bin)|missing/);
  });

  it('rejects a location the setting does not allow (only https:// and file://)', async () => {
    setEnv('SORA_HTS_MODEL_URL', 'ftp://example.com/zeiban/');
    const err = await ensureHtsModel(['us']).catch((e) => e);
    expect(String(err.message)).toContain('SORA_HTS_MODEL_URL');
  });

  tReal('loads the real model from the given folder, answers English and Japanese, and reuses the saved files', async () => {
    setEnv('SORA_HTS_MODEL_URL', `file://${realModelDir}/`);
    const fetches = countFetches();
    try {
      const en = (await classifyHts({ name: 'Mens crew neck t-shirt', material: '100% cotton, knitted', tariff: 'us' })).tariffs.us;
      expect(en?.codes[0]).toBe('6109100012');
      expect(en?.codes).toHaveLength(5);
      expect(en?.sixDigit).toBe('610910');
      expect(en?.htsRelease).toBe('2026HTSRev24');
      const ja = (await classifyHts({ name: 'メンズ 半袖 Tシャツ', material: '綿100% ニット', tariff: 'us' })).tariffs.us;
      expect(ja?.codes[0]).toBe('6109100012');
      const narrowed = (await classifyHts({ name: 'Mens crew neck t-shirt', prefix: '610990', tariff: 'us' })).tariffs.us;
      expect(narrowed?.codes[0]).toBe('6109901007');
      expect(narrowed?.codes.every((c) => c.startsWith('610990'))).toBe(true);
      expect(narrowed?.sixDigitConfidence).toBe(1);
      expect(String(await classifyHts({ name: 'Mens crew neck t-shirt', prefix: '61099', tariff: 'us' }).then(() => 'answered', (e) => e))).toContain('prefix');
      // WebAssembly の経路: コアの 2 つ・実行部・米国の小包の 2 つ
      expect(fileNames(fetches.urls)).toEqual(['tariff-us.bin', 'tariff-us.json', 'zeiban.bin', 'zeiban.json', 'zeiban.wasm']);
      for (const n of ['tariff-us.bin', 'tariff-us.json', 'zeiban.bin', 'zeiban.json', 'zeiban.wasm']) expect(existsSync(join(dir, 'hts', 'zeiban', n))).toBe(true);
      // 保存済みのファイル（SHA-256 が合うもの）があれば、取得しない
      setHtsModelForTest(undefined);
      setEnv('SORA_HTS_MODEL_URL', `file://${join(dir, 'missing')}/`);
      expect((await classifyHts({ name: 'Mens crew neck t-shirt', material: '100% cotton, knitted', tariff: 'us' })).tariffs.us?.codes[0]).toBe('6109100012');
      expect(fetches.urls).toHaveLength(5);
    } finally {
      fetches.restore();
    }
  }, 60_000);

  tReal('answers EU and both from the real files: mug → 6912002990 (EU), t-shirt both → us 6109100012 / eu 6109100090', async () => {
    setEnv('SORA_HTS_MODEL_URL', `file://${realModelDir}/`);
    const fetches = countFetches();
    try {
      const mug = (await classifyHts({ name: 'Ceramic Coffee Mug', tariff: 'eu' })).tariffs.eu;
      expect(mug?.codes[0]).toBe('6912002990');
      expect(mug?.htsRelease).toBe('XI-20261216');
      expect(fileNames(fetches.urls)).toEqual(['tariff-eu.bin', 'tariff-eu.json', 'zeiban.bin', 'zeiban.json', 'zeiban.wasm']);
      const both = await classifyHts({ name: 'Mens crew neck t-shirt', material: '100% cotton, knitted', tariff: ['us', 'eu'] });
      expect(both.tariffs.us?.codes[0]).toBe('6109100012');
      expect(both.tariffs.eu?.codes[0]).toBe('6109100090');
      expect(both.tariffs.eu?.tariff).toBe('eu');
      const bad = await classifyHts({ name: 'Ceramic Coffee Mug', attrs: { material: 'gold' }, tariff: 'eu' }).catch((e) => e);
      expect(bad).toBeInstanceOf(HtsModelInputError);
      expect(bad.message).toBe('不明な属性値: material=gold');
    } finally {
      fetches.restore();
    }
  }, 60_000);

  // 実行ファイル（npm の zeiban-bin-linux-x64。linux-x64 のときだけ入る）
  const nativeBin = join(import.meta.dir, '../../node_modules/zeiban-bin-linux-x64/zeiban');
  test.skipIf(!realModelDir || !existsSync(nativeBin))('with the executable, gives the same answers from a child per request, and does not fetch zeiban.wasm', async () => {
    setEnv('SORA_HTS_MODEL_URL', `file://${realModelDir}/`);
    setZeibanBinForTest(nativeBin);
    const fetches = countFetches();
    try {
      const en = (await classifyHts({ name: 'Mens crew neck t-shirt', material: '100% cotton, knitted', tariff: 'us' })).tariffs.us;
      expect(en?.codes[0]).toBe('6109100012');
      expect(en?.codes).toHaveLength(5);
      expect(en?.htsRelease).toBe('2026HTSRev24');
      const ja = (await classifyHts({ name: 'メンズ 半袖 Tシャツ', material: '綿100% ニット', tariff: 'us' })).tariffs.us;
      expect(ja?.codes[0]).toBe('6109100012');
      const narrowed = (await classifyHts({ name: 'Mens crew neck t-shirt', prefix: '610990', tariff: 'us' })).tariffs.us;
      expect(narrowed?.codes[0]).toBe('6109901007');
      let refused: unknown;
      try {
        await classifyHts({ name: 'Mens crew neck t-shirt', prefix: '61099', tariff: 'us' });
      } catch (error) {
        refused = error;
      }
      expect(String(refused)).toContain('prefix');
      // 実行ファイルの経路: コアの 2 つと米国の小包の 2 つ（実行部の zeiban.wasm は取らない）
      expect(fileNames(fetches.urls)).toEqual(['tariff-us.bin', 'tariff-us.json', 'zeiban.bin', 'zeiban.json']);
      expect(existsSync(join(dir, 'hts', 'zeiban', 'zeiban.wasm'))).toBe(false);
      // EU と 2 か国（EU の小包を足しても、米国の答えは変わらない）
      expect((await classifyHts({ name: 'Ceramic Coffee Mug', tariff: 'eu' })).tariffs.eu?.codes[0]).toBe('6912002990');
      const both = await classifyHts({ name: 'Mens crew neck t-shirt', material: '100% cotton, knitted', tariff: ['us', 'eu'] });
      expect(both.tariffs.us?.codes[0]).toBe('6109100012');
      expect(both.tariffs.eu?.codes[0]).toBe('6109100090');
    } finally {
      fetches.restore();
    }
  }, 60_000);
});

// 同じファイルの別の describe に置くと、上の afterAll より先に走ることがあるので、ここでは何も共有しない
describe('HTS classification model: test double', () => {
  it('uses the classifier a test installs, without fetching anything', async () => {
    setHtsModelForTest(() => ({ tariff: 'us', codes: ['6912004400'], scores: [0], htsRelease: 'r', hsCode: { code: '6912004400', description: '' }, sixDigit: '691200', confidenceScore: 1, sixDigitConfidence: 1, dutyRate: { general: '', special: '', other: '' }, alternates: [], questions: [] }));
    try {
      expect((await classifyHts({ name: 'x', tariff: 'us' })).tariffs.us?.codes).toEqual(['6912004400']);
    } finally {
      setHtsModelForTest(undefined);
    }
  });

  it('puts a one-country answer and a two-country answer into the same shape', async () => {
    const us = modelAnswer(['6912004400']);
    const eu = modelAnswer(['6912002990'], { tariff: 'eu' });
    const question = {
      kind: 'heading6' as const,
      digits: 6,
      ask: true,
      confidence: 0.5,
      prompt: 'Which is the closest?',
      promptJa: 'どれが最も近いですか？',
      options: [{ prefix: '691200', label: 'Other ceramic', probabilityMass: 0.6 }, { prefix: '691110', label: 'Porcelain', probabilityMass: 0.4 }],
    };
    setHtsModelForTest((req) => (Array.isArray(req.tariff) ? bothAnswer(us, eu, { questions: [question] }) : us));
    try {
      expect(await classifyHts({ name: 'mug', tariff: 'us' })).toEqual({ questions: [], tariffs: { us } });
      const both = await classifyHts({ name: 'mug', tariff: ['us', 'eu'] });
      expect(both.questions).toEqual([question]);
      expect(both.tariffs).toEqual({ us, eu });
    } finally {
      setHtsModelForTest(undefined);
    }
  });

  it('turns an empty answer of zeiban (no row under the given hsPrefix and skip), even in one of two countries, into HtsModelInputError', async () => {
    const { tariff: _, ...us } = modelAnswer(['6109100012']);
    const empty = { codes: [] as [], htsRelease: 'XI-20261216', scores: [] as [] };
    const cases = [
      { tariff: 'eu' as const, answer: { ...empty, tariff: 'eu' as const } },
      { tariff: ['us' as const, 'eu' as const], answer: { questions: [], sixDigit: '610910', tariffs: { us, eu: empty } } },
    ];
    try {
      for (const { tariff, answer } of cases) {
        setHtsModelForTest(() => answer);
        const err = await classifyHts({ name: 'mug', prefix: '6109100012', tariff }).catch((e) => e);
        expect(err).toBeInstanceOf(HtsModelInputError);
        // 空の答えは、ほかの頼みの誤りと見分けられる（EU の照合が「表に無い」とするのは、これだけ）
        expect(err).toBeInstanceOf(HtsModelNoRowsError);
        expect(err.message).toBe('指定の hsPrefix・skip に当たる行がありません');
      }
    } finally {
      setHtsModelForTest(undefined);
    }
  });
});

describe('HTS classification model: the native zeiban executable, one child per request', () => {
  let work: string;
  const answer = { tariff: 'us' as const, codes: ['6912004400'], scores: [0], htsRelease: 'r', hsCode: { code: '6912004400', description: '' }, sixDigit: '691200', confidenceScore: 1, sixDigitConfidence: 1, dutyRate: { general: '', special: '', other: '' }, alternates: [], questions: [] };
  /** v0.9.0 の答えの行（EU の Coaster の実際の答えから縮めた形）。最初の質問が属性の質問で、選択肢に prefix・code が無い */
  const v090Line = {
    ...answer,
    tariff: 'eu',
    htsRelease: 'XI-20261216',
    units: [],
    hsCode: { code: '6912002990', description: 'CERAMIC PRODUCTS > …', descriptionJa: '陶磁製品 > …' },
    alternates: [{ code: '6912002390', description: 'CERAMIC PRODUCTS > … Stoneware', descriptionJa: '陶磁製品', probabilityMass: 0.1, dutyRate: { general: '', special: '', other: '' }, units: [] }],
    questions: [
      {
        ask: true,
        attr: 'material',
        confidence: 0.3455,
        informationGain: 0.18,
        kind: 'attribute',
        prompt: 'What is the primary material?',
        promptJa: '主な素材は何ですか？',
        options: [
          { label: 'Glass, ceramic, or stone', labelJa: 'ガラス・陶磁器・石材', probabilityMass: 0.965, value: 'glass_ceramic_stone' },
          { isOther: true, label: 'Other', labelJa: 'その他', probabilityMass: 0.035, value: ['metal_copper_brass', 'metal_base_other'] },
        ],
      },
    ],
  };
  const limits = { memoryMb: 256, hardMs: 2_000, maxOutputBytes: 64 * 1024, pollMs: 50, exitGraceMs: 500 };
  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), 'sora-hts-native-'));
  });
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  /** 本物の代わりの実行ファイル（シェル）。body は、標準入力の 1 行を $line に読んだあとに動く */
  function fakeZeiban(name: string, body: string): string {
    const path = join(work, name);
    writeFileSync(path, `#!/bin/sh\nread -r line\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  }
  /** 失敗を返す（expect().rejects は、終わらない Promise で時間切れが効かないので使わない） */
  async function errorOf(promise: unknown): Promise<Error> {
    try {
      await promise;
    } catch (error) {
      return error as Error;
    }
    throw new Error('失敗しなかった');
  }

  it('finds the executable of the npm package next to the bundle (the image) or in the repository (source), and none elsewhere', () => {
    const at = (...paths: string[]) => (path: string) => paths.includes(path);
    expect(findZeibanBin('/app', at('/app/node_modules/zeiban-bin-linux-x64/zeiban'))).toBe('/app/node_modules/zeiban-bin-linux-x64/zeiban');
    expect(findZeibanBin('/repo/src/services', at('/repo/node_modules/zeiban-bin-linux-x64/zeiban'))).toBe('/repo/node_modules/zeiban-bin-linux-x64/zeiban');
    expect(findZeibanBin('/elsewhere', () => false)).toBeUndefined();
  });

  it('looks for the package of the platform: linux-arm64 has its own executable, and other systems (macOS, Windows) use WebAssembly', () => {
    const at = (...paths: string[]) => (path: string) => paths.includes(path);
    const arm = '/app/node_modules/zeiban-bin-linux-arm64/zeiban';
    expect(findZeibanBin('/app', at(arm), 'linux', 'arm64')).toBe(arm);
    expect(findZeibanBin('/app', at(arm), 'linux', 'x64')).toBeUndefined();
    // 子の監視（/proc の RSS）と uid の切り替えは Linux のものなので、macOS の実行ファイルがあっても使わない
    expect(findZeibanBin('/app', at('/app/node_modules/zeiban-bin-darwin-arm64/zeiban'), 'darwin', 'arm64')).toBeUndefined();
  });

  it('searches from the folder of the compiled Sora executable (/app/sora → /app), or from this module when running the source', () => {
    expect(zeibanSearchDir(true)).toBe(dirname(process.execPath));
    expect(zeibanSearchDir(false)).toBe(import.meta.dir);
  });

  it('starts the executable with the folder of the model and the number of candidates, sends the request as one line, and returns the answer line', async () => {
    const bin = fakeZeiban('ok', `[ "$1" = "${work}/model" ] && [ "$2" = "5" ] || exit 3\ncase "$line" in *'"name":"cup"'*) ;; *) exit 4;; esac\necho '${JSON.stringify(answer)}'`);
    const classify = nativeHtsClassifier(bin, join(work, 'model'), limits);
    expect(await classify({ name: 'cup', tariff: 'us' })).toEqual(answer);
  });

  it('accepts the answer line of v0.9.0, whose first question is an attribute question without prefix or code', async () => {
    const bin = fakeZeiban('v090', `echo '${JSON.stringify(v090Line)}'`);
    const got = (await nativeHtsClassifier(bin, work, limits)({ name: 'Coaster', tariff: 'eu' })) as HtsModelTariffAnswer;
    expect(got.tariff).toBe('eu');
    expect(got.questions[0].kind).toBe('attribute');
    expect(got.questions[0].attr).toBe('material');
    expect(got.questions[0].options[1].value).toEqual(['metal_copper_brass', 'metal_base_other']);
  });

  it('turns the error line of zeiban (an unknown attribute) into HtsModelInputError with its text as is', async () => {
    const bin = fakeZeiban('error', `echo '{"error":"不明な属性値: material=gold"}'`);
    const err = await errorOf(nativeHtsClassifier(bin, work, limits)({ name: 'cup', attrs: { material: 'gold' }, tariff: 'us' }));
    expect(err).toBeInstanceOf(HtsModelInputError);
    expect(err.message).toBe('不明な属性値: material=gold');
  });

  it('treats an error line that is not about the request (the EU pack is missing from the folder) as a failure of the model, not as an input error', async () => {
    const bin = fakeZeiban('nopack', `echo '{"error":"国 eu の小包（tariff-eu.json・.bin）が無い"}'`);
    const err = await errorOf(nativeHtsClassifier(bin, work, limits)({ name: 'cup', tariff: 'eu' }));
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(HtsModelInputError);
    expect(err.message).toContain('国 eu の小包（tariff-eu.json・.bin）が無い');
  });

  it('accepts the empty answer line and the two-country answer line of v0.9.0 (the countries inside carry no tariff)', async () => {
    const empty = { codes: [], htsRelease: 'XI-20261216', scores: [], tariff: 'eu' };
    expect(await nativeHtsClassifier(fakeZeiban('empty', `echo '${JSON.stringify(empty)}'`), work, limits)({ name: 'cup', prefix: '6109100012', tariff: 'eu' })).toEqual(empty as never);
    const both = bothAnswer(answer, { ...answer, tariff: 'eu', htsRelease: 'XI-20261216' });
    const multi = { ...both, tariffs: { ...both.tariffs, eu: { codes: [], htsRelease: 'XI-20261216', scores: [] } } };
    expect(await nativeHtsClassifier(fakeZeiban('both', `echo '${JSON.stringify(multi)}'`), work, limits)({ name: 'cup', tariff: ['us', 'eu'] })).toEqual(multi as never);
  });

  it('stops the child and fails when it answers in a shape that is not the answer of zeiban (the child may be taken over)', async () => {
    const bin = fakeZeiban('bad', `echo '{"codes":"6912004400"}'`);
    expect((await errorOf(nativeHtsClassifier(bin, work, limits)({ name: 'cup', tariff: 'us' }))).message).toContain('関税分類モデル');
  });

  it('fails when the child ends without answering, or does not answer within the time limit', async () => {
    expect((await errorOf(nativeHtsClassifier(fakeZeiban('crash', 'exit 1'), work, limits)({ name: 'cup', tariff: 'us' }))).message).toContain('関税分類モデル');
    const started = Date.now();
    const slow = await errorOf(nativeHtsClassifier(fakeZeiban('slow', 'sleep 30'), work, { ...limits, hardMs: 300 })({ name: 'cup', tariff: 'us' }));
    expect(slow.message).toContain('関税分類モデル');
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('starts one child per gigabyte of machine memory, from 1 to 4 (a child is stopped at 256 MB, so the children stay within a quarter of the memory)', () => {
    const GB = 1024 ** 3;
    expect(htsChildConcurrency(undefined)).toBe(1);
    expect(htsChildConcurrency(GB / 2)).toBe(1);
    expect(htsChildConcurrency(2.5 * GB)).toBe(2);
    expect(htsChildConcurrency(4 * GB)).toBe(4);
    expect(htsChildConcurrency(64 * GB)).toBe(4);
  });

  it('classifyHts starts no more children at once than the slots allow (the others wait for their turn instead of starting together)', async () => {
    // 同時に 2 つ動くと、2 つ目の mkdir が失敗して答えない
    const bin = fakeZeiban('lock', `mkdir "${work}/running" 2>/dev/null || exit 5\nsleep 0.2\nrmdir "${work}/running"\necho '${JSON.stringify(answer)}'`);
    setHtsModelForTest(nativeHtsClassifier(bin, work, limits), new SimpleSemaphore(1, { resource: 'hts' }));
    try {
      const got = await within(10_000, Promise.all([1, 2, 3].map(() => classifyHts({ name: 'cup', tariff: 'us' }))));
      expect(got.map((one) => one.tariffs.us?.codes)).toEqual([answer.codes, answer.codes, answer.codes]);
    } finally {
      setHtsModelForTest();
    }
  });

  it('classifyHts refuses with a busy error of the classification model when too many requests wait for their turn', async () => {
    const bin = fakeZeiban('hold', `sleep 0.3\necho '${JSON.stringify(answer)}'`);
    setHtsModelForTest(nativeHtsClassifier(bin, work, limits), new SimpleSemaphore(1, { resource: 'hts', policy: () => ({ perTenant: 1, total: 1, waitMs: 5_000, sharePercent: 100 }) }));
    try {
      const running = [classifyHts({ name: 'cup', tariff: 'us' }), classifyHts({ name: 'cup', tariff: 'us' })];
      const err = await errorOf(classifyHts({ name: 'cup', tariff: 'us' }));
      expect(err).toBeInstanceOf(ResourceBusyError);
      expect((err as ResourceBusyError).resource).toBe('hts');
      expect(err.message).toContain('関税分類モデル');
      expect((await within(10_000, Promise.all(running))).length).toBe(2);
    } finally {
      setHtsModelForTest();
    }
  });
});
