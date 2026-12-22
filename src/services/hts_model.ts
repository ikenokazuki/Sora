// 関税分類モデル zeiban（https://github.com/ikenokazuki/zeiban、Apache-2.0）。商品の文から米国 HTS の 10 桁の候補を出す。
// zeiban の実行ファイル（npm の zeiban-bin-linux-x64。optionalDependencies なので、linux-x64 で入れたときだけある）があれば、1 件ごとに別プロセスで動かす
// （本文の抽出と同じ範囲から借りた uid に落とし、時間・メモリ・出力量の上限の中で。1 件は起動と読み込みを含めて数十ミリ秒）。
// 無ければ、WebAssembly（外からの取り込みが無く、ファイルにも通信にも触れない）として、同じプロセスの中で動かす（1 件の計算は同期で、
// 数十ミリ秒のあいだ、ほかの処理を止める）。答えは同じ（計算の細部が違うので、確率は 1e-5 未満だけ違うことがある）。
// 判例の索引と同じく、使われたときだけ取得する（起動時の処理やタイマーは持たない）。取得するのは、コア（目録の zeiban.json・重みと 6 桁までの表の zeiban.bin）と、
// 頼みに出た国の小包（8・10 桁の表。米国は tariff-us.json・tariff-us.bin、EU は tariff-eu.*）と、実行ファイルが無いときだけ実行部の zeiban.wasm で、SHA-256 はここに固定してある。
// 初めての呼び出しは、取得と読み込みが済むまで待つ（国の小包は国ごとに用意するので、EU の取得の失敗・待ちは、米国の頼みを止めない）。
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { isCompiled } from '../child_role.js';
import { type ChildKilled, type ChildLimits, type ChildLineVerdict, runLimitedChild } from '../child_runner.js';
import { envError, envUrl } from '../config.js';
import { errorMessage, ResourceBusyError } from '../errors.js';
import { withExtractionUid } from '../extractor/rs_uid.js';
import { detectMemoryLimitBytes } from '../memory_limit.js';
import { readBodyWithLimit, writeBodyToFileWithLimit } from '../net/safe_transport.js';
import { currentCaller } from '../security/caller.js';
import { type QueuePolicy, SimpleSemaphore } from '../security/fair_queue.js';
import { limits as isolationLimits } from '../security/limits.js';
import { htsDirectory } from './hts_data.js';

export const HTS_MODEL_NAME = 'zeiban';
export const HTS_MODEL_VERSION = '0.9.0';
export const HTS_MODEL_HOMEPAGE = 'https://github.com/ikenokazuki/zeiban';
/** ファイルを置いた場所。SORA_HTS_MODEL_URL で、鏡や手元のフォルダ（file://）に替えられる。SHA-256 は替えられない（応答の組み立てが、この版に合わせてあるため）。 */
export const HTS_MODEL_URL = `${HTS_MODEL_HOMEPAGE}/releases/download/v${HTS_MODEL_VERSION}/`;
export const HTS_MODEL_FILES = {
  'zeiban.wasm': '418b491a7f1f1a686f3a204d15cd025795f3d5a90101c8ce3dd99b6a7df34bb5',
  'zeiban.json': 'a27de4397c8581a29711e6068eef30a7f75399289cdf924bb6c6fc4b7dde06f3',
  'zeiban.bin': '3b7b20e25ae6b5739031153b4f2ac227ade7339c6d1d7c23d17b5be27d7f4be0',
  'tariff-us.json': 'f42fc44f600afc942dd370475957f091533cfb5583f3c50fb03bff22d0f851c5',
  'tariff-us.bin': 'a2283380470beada63974b06710f8a488c165cd73ab9c5fa8d9275348868e77f',
  'tariff-eu.json': '4bf30310a19909e1e11753c0e696dcc7c1c765a30eff8139dc68af52bf09c3bf',
  'tariff-eu.bin': '8a0bdc9c55763548be0eca0731484337ceeaea11e439baf4d06a8517d0609c41',
} as const;
type ModelFile = keyof typeof HTS_MODEL_FILES;
/** 上位の件数。モデルの確度は、この件数で合わせ込んである。 */
const TOP_K = 5;
const FETCH_TIMEOUT_MS = 300_000;
/** モデルのファイル 1 つの大きさの上限（SHA-256 を確かめる前に読む量）。v0.9.0 のコア（zeiban.bin）は 75MB、国の小包は 6MB */
const HTS_MODEL_MAX_BYTES = 256 * 1024 * 1024;
const RETRY_MS = 60 * 60 * 1000;

/** 国の表（小包）。us は米国の HTS、eu は EU の CN・TARIC。 */
export type HtsTariff = 'us' | 'eu';

/** 属性の答え（zeiban の attrs の値）。値の並びは「その他」の選択肢、null は「分からない」。 */
export type HtsAttrValue = string | string[] | null;

/**
 * モデルに渡す 1 件。素材と分類は、説明の中に書くより、欄で渡すほうがよく効く。prefix は、もう分かっている頭の桁（2・4・6・8・10 桁）。
 * skip は外す頭の桁（「どれでもない」の答え）、attrs は属性の質問の答え（どちらも zeiban にそのまま渡す）。tariff は国（小包。並びは 2 か国の答え）。
 */
export interface HtsModelRequest {
  name: string;
  material?: string;
  categories?: string;
  description?: string;
  prefix?: string;
  skip?: string[];
  attrs?: Record<string, HtsAttrValue>;
  tariff: HtsTariff | HtsTariff[];
}

export interface HtsModelDuty {
  general: string;
  special: string;
  other: string;
}

/** 質問の選択肢。属性の質問は value（「その他」は値の並びで isOther）、桁の質問は prefix（code・dutyRate は代表の行。2 か国をまとめた 6 桁の質問には無い）。 */
export interface HtsModelOption {
  prefix?: string;
  value?: string | string[];
  isOther?: boolean;
  label: string;
  labelJa?: string;
  /** 選択肢どうしの違いの部分の説明（label が空のことがある）。 */
  diffLabel?: string;
  diffLabelJa?: string;
  code?: string;
  probabilityMass: number;
  dutyRate?: HtsModelDuty;
}

/** 候補が分かれる段の質問。attribute（素材など）→ heading6 → heading8（EU だけ）→ leaf10 の順に出る。ask は、聞いたほうがよいという印。 */
export interface HtsModelQuestion {
  kind: 'attribute' | 'heading6' | 'heading8' | 'leaf10';
  digits?: number;
  attr?: string;
  ask: boolean;
  confidence: number;
  prompt: string;
  promptJa: string;
  options: HtsModelOption[];
  /** 「どれでもない」。選ぶと、skip の頭の桁を外して呼び直す。 */
  noneOfThese?: { label: string; labelJa: string; skip: string[] };
}

/** 1 か国のモデルの答え（zeiban の README の「使い方」の形）。コードは数字だけの 10 桁。 */
export interface HtsModelTariffAnswer {
  tariff: HtsTariff;
  /** 上位の 10 桁（点の高い順）。 */
  codes: string[];
  scores: number[];
  /** モデルが持つ関税率表の版（例: 2026HTSRev24、EU は XI-20261216）。 */
  htsRelease: string;
  hsCode: { code: string; description: string; descriptionJa?: string };
  sixDigit: string;
  /** 1 位の 10 桁が正しい確率。 */
  confidenceScore: number;
  /** 6 桁までが正しい確率。 */
  sixDigitConfidence: number;
  /** EU は 3 つとも空。 */
  dutyRate: HtsModelDuty;
  /** 2 位からの候補。probabilityMass は、候補の中での割合。 */
  alternates: { code: string; description: string; descriptionJa?: string; probabilityMass: number; dutyRate: HtsModelDuty }[];
  /** 候補が分かれる最初の段の質問（0 か 1 個）。 */
  questions: HtsModelQuestion[];
}

/** 1 か国の答えで、候補が空のとき（prefix・skip に当たる行が無い）。2 か国の答えの中では tariff が無い。 */
export interface HtsModelEmptyAnswer {
  tariff?: HtsTariff;
  codes: [];
  scores: [];
  htsRelease: string;
}

/** 2 か国の答え（zeiban の生の形）。questions は 2 か国をまとめた質問。国ごとの答えには tariff の欄が無い。6 桁と確度は、2 か国でそろうときだけある。 */
export interface HtsModelMultiAnswer {
  sixDigit?: string;
  sixDigitConfidence?: number;
  questions: HtsModelQuestion[];
  tariffs: Partial<Record<HtsTariff, Omit<HtsModelTariffAnswer, 'tariff'> | HtsModelEmptyAnswer>>;
}

/** 子・WebAssembly・テストの偽物が返す、zeiban の生の答え。 */
export type HtsModelResponse = HtsModelTariffAnswer | HtsModelEmptyAnswer | HtsModelMultiAnswer;

export type HtsClassifier = (req: HtsModelRequest) => HtsModelResponse | Promise<HtsModelResponse>;

/** classifyHts の答え。1 か国の頼みでも同じ形（questions は 2 か国をまとめた質問で、1 か国では空。国ごとの質問は tariffs の中）。 */
export interface HtsModelAnswer {
  questions: HtsModelQuestion[];
  tariffs: Partial<Record<HtsTariff, HtsModelTariffAnswer>>;
}

/** 頼みの誤り（zeiban のエラーの行のうち、利用者が渡した属性の誤り）と、頼みの国のどれかで候補が空の答え。呼ぶ側は利用者の入力の誤りとして返す。 */
export class HtsModelInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HtsModelInputError';
  }
}

/** 頼みの国のどれかで候補が空の答え（hsPrefix・skip の下に行が無い）。EU の照合は、これだけを「表に無い」とする。 */
export class HtsModelNoRowsError extends HtsModelInputError {
  constructor() {
    super('指定の hsPrefix・skip に当たる行がありません');
    this.name = 'HtsModelNoRowsError';
  }
}

const DutySchema = z.object({ general: z.string(), special: z.string(), other: z.string() });
const QuestionSchema = z.object({
  kind: z.enum(['attribute', 'heading6', 'heading8', 'leaf10']),
  digits: z.number().optional(),
  attr: z.string().optional(),
  ask: z.boolean(),
  confidence: z.number(),
  prompt: z.string(),
  promptJa: z.string(),
  options: z.array(
    z.object({
      prefix: z.string().optional(),
      value: z.union([z.string(), z.array(z.string())]).optional(),
      isOther: z.boolean().optional(),
      label: z.string(),
      labelJa: z.string().optional(),
      diffLabel: z.string().optional(),
      diffLabelJa: z.string().optional(),
      code: z.string().optional(),
      probabilityMass: z.number(),
      dutyRate: DutySchema.optional(),
    }),
  ),
  noneOfThese: z.object({ label: z.string(), labelJa: z.string(), skip: z.array(z.string()) }).optional(),
});
const TariffSchema = z.enum(['us', 'eu']);
const EmptySchema = z.object({ tariff: TariffSchema.optional(), codes: z.tuple([]), scores: z.tuple([]), htsRelease: z.string() });
const TariffAnswerSchema = z.object({
  codes: z.array(z.string()).min(1),
  scores: z.array(z.number()),
  htsRelease: z.string(),
  hsCode: z.object({ code: z.string(), description: z.string(), descriptionJa: z.string().optional() }),
  sixDigit: z.string(),
  confidenceScore: z.number(),
  sixDigitConfidence: z.number(),
  dutyRate: DutySchema,
  alternates: z.array(z.object({ code: z.string(), description: z.string(), descriptionJa: z.string().optional(), probabilityMass: z.number(), dutyRate: DutySchema })),
  questions: z.array(QuestionSchema),
});
const CountrySchema = z.union([TariffAnswerSchema, EmptySchema]);
/**
 * 実行ファイルの答えの形（1 か国の答え・空の答え・2 か国の答えのどれか）。子は乗っ取られうるので、形の合わない行は約束違反として捨てる。
 * 知らない欄（units など）は捨てる
 */
const ResponseSchema = z.union([
  TariffAnswerSchema.extend({ tariff: TariffSchema }),
  EmptySchema,
  z.object({
    sixDigit: z.string().optional(),
    sixDigitConfidence: z.number().optional(),
    questions: z.array(QuestionSchema),
    tariffs: z.object({ us: CountrySchema.optional(), eu: CountrySchema.optional() }),
  }),
]);
/** 分類できない頼み（name が無いなど）のときの、実行ファイルの行 */
const ErrorLineSchema = z.object({ error: z.string() });
const ERROR_TEXT_MAX = 300;
/** zeiban のエラーの行のうち、利用者が渡した属性（attrs）の誤り。ほかの行（国の小包が無い・目録と一式が合わないなど）は、モデルの側の故障 */
const ATTRS_ERROR = /^(不明な属性|attrs の値が不正|attrs は JSON オブジェクト)/;
const modelError = (message: string): Error =>
  ATTRS_ERROR.test(message) ? new HtsModelInputError(message) : new Error(`関税分類モデルが失敗しました（${message}）`);

/** zeiban の実行ファイルの、node_modules の中の場所（npm の zeiban-bin-linux-x64・zeiban-bin-linux-arm64）。子の監視（/proc の RSS）と uid の切り替えが Linux のものなので、ほかの OS は WebAssembly で動かす */
const zeibanBinPath = (platform: string, arch: string): string | undefined =>
  platform === 'linux' && (arch === 'x64' || arch === 'arm64') ? join('node_modules', `zeiban-bin-linux-${arch}`, 'zeiban') : undefined;
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
let zeibanBinOverride: string | null | undefined;

/**
 * 実行ファイルを探す場所の起点。compile した Sora の実行ファイル（イメージの /app/sora）は、その隣の node_modules。
 * ソース（src/services/）は、リポジトリの node_modules（2 つ上）
 */
export const zeibanSearchDir = (compiled = isCompiled()): string => (compiled ? dirname(process.execPath) : MODULE_DIR);

/** zeiban の実行ファイルを探す。無ければ（Linux の x64・arm64 でない・入れていない）undefined で、WebAssembly で動かす */
export function findZeibanBin(
  moduleDir: string = zeibanSearchDir(),
  exists: (path: string) => boolean = existsSync,
  platform: string = process.platform,
  arch: string = process.arch,
): string | undefined {
  if (zeibanBinOverride !== undefined) return zeibanBinOverride ?? undefined;
  const bin = zeibanBinPath(platform, arch);
  if (!bin) return undefined;
  return [join(moduleDir, bin), join(moduleDir, '..', '..', bin)].find((path) => exists(path));
}

/** テスト用: 実行ファイルの場所を決める（null = 無いことにして WebAssembly で動かす。undefined = 探す、に戻す） */
export function setZeibanBinForTest(bin?: string | null): void {
  zeibanBinOverride = bin;
}

/** 実行ファイルの子の上限。読み込みと 1 件で、0.1 秒ほど・RSS は約 70MB（v0.9.0 のコアと米国の小包） */
const NATIVE_LIMITS: ChildLimits = { memoryMb: 256, hardMs: 15_000, maxOutputBytes: 256 * 1024, pollMs: 50, exitGraceMs: 1_000 };

/**
 * 実行ファイルの子を同時に動かす数。子が上限（NATIVE_LIMITS.memoryMb）まで膨らんでも、子の合計が機械のメモリの 25% に収まる数（256 MB なら 1 GB ごとに 1 つ）を、1〜4 に丸める。
 * 分からないときは 1。ふだんの子は RSS 約 70MB で、そのうち約 60MB は子どうしで共有するモデルのファイル
 */
export function htsChildConcurrency(memBytes: number | undefined): number {
  if (memBytes === undefined) return 1;
  return Math.min(4, Math.max(1, Math.floor(memBytes / 4 / (NATIVE_LIMITS.memoryMb * 1024 ** 2))));
}

function htsQueuePolicy(): QueuePolicy {
  const current = isolationLimits();
  return { perTenant: current.htsQueuePerTenant, total: current.htsQueueTotal, waitMs: current.htsQueueWaitMs, sharePercent: current.htsTenantSharePercent };
}

/** 分類の順番（実行ファイルなら、同時に動く子の数）。数は機械のメモリ（起動のときに 1 回だけ読む）から決め、全員で共有する */
export const htsSlots = new SimpleSemaphore(htsChildConcurrency(detectMemoryLimitBytes()), { resource: 'hts', policy: htsQueuePolicy });
/** 試験の差し替え口: 分類の順番 */
let slotsOverride: SimpleSemaphore | undefined;

type NativeFinal = { kind: 'answer'; response: HtsModelResponse } | { kind: 'error'; message: string };

function readNativeLine(raw: string): ChildLineVerdict<NativeFinal> {
  let message: unknown;
  try {
    message = JSON.parse(raw);
  } catch {
    return { violation: 'JSON として読めない行がありました' };
  }
  const answer = ResponseSchema.safeParse(message);
  if (answer.success) return { final: { kind: 'answer', response: answer.data } };
  const failed = ErrorLineSchema.safeParse(message);
  if (failed.success) return { final: { kind: 'error', message: failed.data.error.slice(0, ERROR_TEXT_MAX) } };
  return { violation: '答えの形が正しくありません' };
}

/** 止めた・止まった子を、運用者のために記録する（利用者の応答には、理由だけを出す）。stderr の末尾は子が書いたものなので、JSON の文字列にして出す */
function logKilled(outcome: ChildKilled): void {
  const tail = outcome.stderrTail.trim().slice(-300);
  console.warn(`[Sora/HTS] 関税分類モデルのプロセスを止めました（${outcome.reason}: ${outcome.detail}）${tail ? ` stderr: ${JSON.stringify(tail)}` : ''}`);
}

/**
 * zeiban の実行ファイルで分類する。1 件ごとに、本文の抽出と同じ範囲から借りた uid に落として起動し（extractor/rs_uid.ts）、
 * 頼みを 1 行で渡して、答えの 1 行を受け取る。dir は、目録（zeiban.json）と一式（zeiban.bin）を置いたフォルダ。同時に動かす数は classifyHts の順番（htsSlots）で絞る
 */
export function nativeHtsClassifier(bin: string, dir: string, limits: ChildLimits = NATIVE_LIMITS): HtsClassifier {
  return async (req) => {
    const stdin = new TextEncoder().encode(`${JSON.stringify(req)}\n`);
    const outcome = await withExtractionUid([bin, dir, String(TOP_K)], (launch) => runLimitedChild<NativeFinal>(stdin, limits, readNativeLine, launch));
    if (outcome.kind === 'killed') {
      logKilled(outcome);
      throw new Error(`関税分類モデルが答えませんでした（${outcome.reason === 'time' ? `時間の上限 ${Math.round(limits.hardMs / 1000)} 秒を過ぎました` : 'プロセスが途中で止まりました'}）`);
    }
    if (outcome.value.kind === 'error') throw modelError(outcome.value.message);
    return outcome.value.response;
  };
}

function baseUrl(): string {
  const invalid = envError('SORA_HTS_MODEL_URL');
  if (invalid) throw new Error(invalid);
  const url = envUrl('SORA_HTS_MODEL_URL') ?? HTS_MODEL_URL;
  return url.endsWith('/') ? url : `${url}/`;
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const CHUNK = 1 << 20;

/** ファイルを少しずつ読んで、each に渡す（一式は 75MB あるので、丸ごとの写しを JS の側に作らない）。 */
function readChunks(path: string, each: (chunk: Uint8Array, offset: number) => void): void {
  const fd = openSync(path, 'r');
  try {
    const buf = new Uint8Array(CHUNK);
    for (let offset = 0; ; ) {
      const n = readSync(fd, buf, 0, CHUNK, offset);
      if (n === 0) break;
      each(buf.subarray(0, n), offset);
      offset += n;
    }
  } finally {
    closeSync(fd);
  }
}

function sha256File(path: string): string {
  const hash = createHash('sha256');
  readChunks(path, (chunk) => hash.update(chunk));
  return hash.digest('hex');
}

/** 取得を始める（成功の応答だけ返す）。 */
async function requestFile(name: ModelFile): Promise<Response> {
  const url = baseUrl() + name;
  const res = await fetch(url, { headers: { 'User-Agent': 'Sora-Trade-Compliance-Fetcher/1.0' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`関税分類モデルの取得に失敗しました (HTTP ${res.status}): ${url}`);
  return res;
}

let shaOverride: Partial<Record<ModelFile, string>> = {};
/** テスト用: 確かめる SHA-256 を、ファイルごとに替える（undefined で、固定の値に戻す）。中身が偽物のファイルで、取得と用意の流れを試すため */
export function setHtsModelShaForTest(sha?: Partial<Record<ModelFile, string>>): void {
  shaOverride = sha ?? {};
}

const expectedSha = (name: ModelFile): string => shaOverride[name] ?? HTS_MODEL_FILES[name];

function assertSha256(name: ModelFile, got: string): void {
  const want = expectedSha(name);
  if (got !== want) throw new Error(`関税分類モデルの ${name} の SHA-256 が違います（期待 ${want.slice(0, 12)}…、実際 ${got.slice(0, 12)}…）`);
}

/** 取得して、SHA-256 を確かめる（保存先が無いとき。中身をメモリに持つ）。 */
async function fetchFile(name: ModelFile): Promise<Uint8Array> {
  const bytes = await readBodyWithLimit(await requestFile(name), HTS_MODEL_MAX_BYTES, { timeoutMs: FETCH_TIMEOUT_MS });
  assertSha256(name, sha256(bytes));
  return bytes;
}

/**
 * 保存先に、SHA-256 の合うファイルを用意する（無いか、中身が違えば取得して、tmp に書いてから置き換える）。
 * 取得は、メモリに全体を持たずに tmp へ書き、書いたファイルで SHA-256 を確かめる（一式は 75MB）
 */
let tmpSeq = 0;
async function ensureSaved(name: ModelFile, dir: string): Promise<string> {
  const path = join(dir, name);
  if (existsSync(path) && sha256File(path) === expectedSha(name)) return path;
  const res = await requestFile(name);
  mkdirSync(dir, { recursive: true });
  // 呼ぶたびに別の名前（失敗のあとの取り直しが、前の取得の残りの書き込みと、同じ一時ファイルを取り合わない）
  const tmp = `${path}.${process.pid}.${++tmpSeq}.tmp`;
  try {
    await writeBodyToFileWithLimit(res, tmp, HTS_MODEL_MAX_BYTES, { timeoutMs: FETCH_TIMEOUT_MS });
    assertSha256(name, sha256File(tmp));
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
  return path;
}

interface ZeibanExports {
  memory: WebAssembly.Memory;
  zb_alloc(n: number): number;
  zb_free(p: number, n: number): void;
  zb_load(man: number, manLen: number, bin: number, binLen: number): number;
  zb_load_tariff(man: number, manLen: number, bin: number, binLen: number): number;
  zb_classify(req: number, len: number, k: number): number;
  zb_out_ptr(): number;
  zb_out_len(): number;
}

/** WebAssembly のモデル。classify で分類し、addTariff で国の小包を足す（足したものは wasm の側が持ち続ける）。 */
export interface HtsWasmModel {
  classify: HtsClassifier;
  addTariff(manifest: Uint8Array, bin: Uint8Array | string): void;
}

/**
 * wasm を立ち上げ、目録と一式（コア）を渡して読み込ませる。一式・小包は、中身（Uint8Array）か、保存したファイルのパスで渡す。
 * パスのときは、wasm のメモリへ直に読み込む（JS の側に 75MB の写しを残さない）。一式の場所は wasm の側が持ち続ける。
 */
export async function instantiateHtsModel(wasm: Uint8Array, manifest: Uint8Array, bundle: Uint8Array | string): Promise<HtsWasmModel> {
  const { instance } = await WebAssembly.instantiate(wasm, {});
  const ex = instance.exports as unknown as ZeibanExports;
  // wasm のメモリは伸びると付け替わるので、使うたびに ex.memory.buffer を取り直す
  const put = (bytes: Uint8Array) => {
    const p = ex.zb_alloc(bytes.length);
    new Uint8Array(ex.memory.buffer, p, bytes.length).set(bytes);
    return p;
  };
  const out = () => new TextDecoder().decode(new Uint8Array(ex.memory.buffer, ex.zb_out_ptr(), ex.zb_out_len()));
  /** 目録と中身を渡す（zb_load・zb_load_tariff。中身の場所は wasm の側が持ち続けるので、放さない） */
  const give = (load: ZeibanExports['zb_load'], what: string, man: Uint8Array, body: Uint8Array | string) => {
    let bodyPtr: number;
    let bodyLen: number;
    if (typeof body === 'string') {
      bodyLen = statSync(body).size;
      bodyPtr = ex.zb_alloc(bodyLen);
      const target = new Uint8Array(ex.memory.buffer, bodyPtr, bodyLen); // 読み込みの間は、wasm のメモリを伸ばす呼び出しをしない
      readChunks(body, (chunk, offset) => target.set(chunk, offset));
    } else {
      bodyLen = body.length;
      bodyPtr = put(body);
    }
    const mp = put(man);
    const rc = load(mp, man.length, bodyPtr, bodyLen);
    ex.zb_free(mp, man.length);
    if (rc !== 0) throw new Error(`関税分類モデルの${what}を読み込めませんでした（${out()}）`);
  };
  give(ex.zb_load, '一式', manifest, bundle);
  const encoder = new TextEncoder();
  return {
    classify: (req) => {
      const bytes = encoder.encode(JSON.stringify(req));
      const p = put(bytes);
      const code = ex.zb_classify(p, bytes.length, TOP_K);
      ex.zb_free(p, bytes.length);
      const text = out();
      if (code !== 0) throw modelError(text);
      return JSON.parse(text) as HtsModelResponse;
    },
    addTariff: (man, bin) => give(ex.zb_load_tariff, '国の小包', man, bin),
  };
}

/** コアのファイル（WebAssembly の経路は、実行部の zeiban.wasm も） */
const CORE_FILES = ['zeiban.json', 'zeiban.bin'] as const;
const WASM_CORE_FILES = ['zeiban.wasm', ...CORE_FILES] as const;
const packFiles = (tariff: HtsTariff) => [`tariff-${tariff}.json`, `tariff-${tariff}.bin`] as const;

/** 用意したコア。WebAssembly は、国の小包を addTariff で足す（実行ファイルの子は、保存先のフォルダの小包を、頼みの tariff で選んで読む）。 */
interface Core {
  classify: HtsClassifier;
  addTariff?(manifest: Uint8Array, bin: Uint8Array | string): void;
}

/** 用意の単位（コアと、国の小包）ごとの状態 */
interface Slot {
  value?: unknown;
  loading?: Promise<unknown>;
  /** loading を始めた利用者 */
  owner: string;
  lastError?: string;
  retryAt: number;
}
type SlotKey = 'core' | HtsTariff;
const SLOT_LABEL: Record<SlotKey, string> = { core: '', us: '（米国の小包）', eu: '（EU の小包）' };
let slots = new Map<SlotKey, Slot>();
let override: HtsClassifier | undefined;

/**
 * 用意の単位を 1 つ用意する。同時の要求は 1 回にまとめる。失敗したら 1 時間は取り直さず、同じ失敗を返す（Sora の側の混み合いは、その利用者の一時の断りなので覚えない）。
 * まとめた取得が、始めた利用者の混み合い（外への接続・本文の予算）で断られたら、ほかの利用者にはその断りを渡さず、自分の分で取り直す
 */
function prepare<T>(key: SlotKey, load: () => Promise<T>): Promise<T> {
  let slot = slots.get(key);
  if (!slot) {
    slot = { owner: '', retryAt: 0 };
    slots.set(key, slot);
  }
  if (slot.value !== undefined) return Promise.resolve(slot.value as T);
  if (slot.lastError && Date.now() < slot.retryAt) {
    return Promise.reject(new Error(`関税分類モデル${SLOT_LABEL[key]}を用意できませんでした（${slot.lastError}）。しばらくしてから再実行してください`));
  }
  if (!slot.loading) {
    // 状態は、この slot に書く（テストの差し替えで slots が替わったあとに終わった取得は、新しい状態に触れない）
    const s = slot;
    s.owner = currentCaller();
    s.loading = load()
      .then((value) => {
        s.value = value;
        s.lastError = undefined;
        return value;
      })
      .catch((err) => {
        if (!(err instanceof ResourceBusyError)) {
          s.lastError = errorMessage(err);
          s.retryAt = Date.now() + RETRY_MS;
        }
        throw err;
      })
      .finally(() => {
        s.loading = undefined;
      });
  }
  const owner = slot.owner;
  return (slot.loading as Promise<T>).catch((err) => {
    if (err instanceof ResourceBusyError && owner !== currentCaller()) return prepare(key, load);
    throw err;
  });
}

async function loadCore(): Promise<Core> {
  const root = htsDirectory();
  const bin = root ? findZeibanBin() : undefined;
  if (root && bin) {
    // 実行ファイルがあれば、コアを保存して、1 件ごとに別プロセスで読む（zeiban.wasm は取らない）
    const dir = join(root, HTS_MODEL_NAME);
    await Promise.all(CORE_FILES.map((name) => ensureSaved(name, dir)));
    return { classify: nativeHtsClassifier(bin, dir) };
  }
  if (root) {
    // 保存してから読む。一式は、保存したファイルから wasm のメモリへ直に読み込む
    const [wasm, manifest, bundle] = await Promise.all(WASM_CORE_FILES.map((name) => ensureSaved(name, join(root, HTS_MODEL_NAME))));
    return instantiateHtsModel(readFileSync(wasm), readFileSync(manifest), bundle);
  }
  // 保存先が無い（DB がメモリ上）ときは、取得した中身をそのまま渡す
  const [wasm, manifest, bundle] = await Promise.all(WASM_CORE_FILES.map((name) => fetchFile(name)));
  return instantiateHtsModel(wasm, manifest, bundle);
}

/** 国の小包を用意する（コアの取得と並べて取得し、WebAssembly なら、コアの用意を待って足す）。 */
async function loadPack(tariff: HtsTariff): Promise<true> {
  const root = htsDirectory();
  const [manifest, bin] = root
    ? await Promise.all(packFiles(tariff).map((name) => ensureSaved(name, join(root, HTS_MODEL_NAME))))
    : await Promise.all(packFiles(tariff).map((name) => fetchFile(name)));
  const core = await prepare('core', loadCore);
  core.addTariff?.(typeof manifest === 'string' ? readFileSync(manifest) : manifest, bin);
  return true;
}

/** モデルのコアと、渡した国の小包を用意する（取得・確かめ・読み込み。用意は国ごとなので、ほかの国の失敗・取得中を待たない）。 */
export async function ensureHtsModel(tariffs: HtsTariff[]): Promise<HtsClassifier> {
  if (override) return override;
  const core = prepare('core', loadCore);
  await Promise.all([core, ...tariffs.map((tariff) => prepare(tariff, () => loadPack(tariff)))]);
  return (await core).classify;
}

/** 分類の順番を、呼んでいる利用者の分として取ってから run を動かす（終わったら、失敗しても返す） */
async function inTurn<T>(run: () => T | Promise<T>): Promise<T> {
  const lease = await (slotsOverride ?? htsSlots).acquire(currentCaller());
  try {
    return await run();
  } finally {
    lease();
  }
}

const isEmpty = (answer: Omit<HtsModelTariffAnswer, 'tariff'> | HtsModelEmptyAnswer | undefined): answer is HtsModelEmptyAnswer | undefined => !answer?.codes.length;

/**
 * 1 件を分類する。初めての呼び出しは、モデルの取得と読み込みを待つ。頼みの国のどれかで候補が空なら HtsModelNoRowsError。
 * 分類の前に、順番（htsSlots）を呼んでいる利用者の分として取る（待つ数・時間の上限を超えたら ResourceBusyError）。取得と読み込みの間は、順番を握らない
 */
export async function classifyHts(req: HtsModelRequest): Promise<HtsModelAnswer> {
  const asked = Array.isArray(req.tariff) ? req.tariff : [req.tariff];
  const classify = await ensureHtsModel(asked);
  const raw = await inTurn(() => classify(req));
  const multi = 'tariffs' in raw;
  const tariffs: HtsModelAnswer['tariffs'] = {};
  for (const tariff of asked) {
    const answer = multi ? raw.tariffs[tariff] : raw;
    if (isEmpty(answer)) throw new HtsModelNoRowsError();
    tariffs[tariff] = { ...answer, tariff };
  }
  return { questions: multi ? raw.questions : [], tariffs };
}

/** テスト用: モデルを差し替える（undefined で、読み込み前の状態に戻す）。queue は分類の順番（省くと htsSlots） */
export function setHtsModelForTest(classifier?: HtsClassifier, queue?: SimpleSemaphore): void {
  override = classifier;
  slots = new Map();
  slotsOverride = queue;
}
