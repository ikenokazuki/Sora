/**
 * test_state_leak.test.ts の見本（試験としては動かさない。8 回目の再監査）: 名前を式で決める環境変数の戻しは、回す一覧の名前だけを戻す。
 * 「漏れ:」の印の行が、その印のとおりに検査に落ちる（ほかの行は落ちない）。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe } from 'bun:test';

describe('一覧を回す戻しは、その一覧の名前だけを戻す', () => {
  const KEYS = ['SORA_LOOP_A', 'SORA_LOOP_B'];
  let saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    process.env.SORA_LOOP_A = '1';
    process.env.SORA_LOOP_C = '1'; // 漏れ: env SORA_LOOP_C
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
});

describe('名前のある関数の引数・置き場に足した名前も、一覧になる', () => {
  const env: Record<string, string | undefined> = {};
  const setEnv = (k: string, v: string) => {
    if (!(k in env)) env[k] = process.env[k];
    process.env[k] = v;
  };
  beforeEach(() => setEnv('SORA_SET_A', '1'));
  afterEach(() => {
    for (const k of Object.keys(env)) {
      const v = env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
});

describe('解けない一覧の戻しは、どの名前も戻さず、それ自体が落ちる', () => {
  const names = (): string[] => ['SORA_DYN_A'];
  beforeAll(() => {
    process.env.SORA_DYN_A = '1'; // 漏れ: env SORA_DYN_A
  });
  afterAll(() => {
    for (const k of names()) delete process.env[k]; // 漏れ: env ?
  });
});

describe('process.env の全部の名前を回す戻しは、全部を戻す', () => {
  let snapshot: Record<string, string | undefined> = {};
  beforeAll(() => {
    snapshot = { ...process.env };
    for (const k of Object.keys(process.env)) if (k.startsWith('SORA_ALL_')) delete process.env[k];
    process.env.SORA_ALL_X = '1';
  });
  afterAll(() => {
    for (const k of Object.keys(process.env)) if (!(k in snapshot)) delete process.env[k];
    for (const [k, v] of Object.entries(snapshot)) if (v !== undefined) process.env[k] = v;
  });
});
