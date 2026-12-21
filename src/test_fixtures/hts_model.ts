// テスト用の関税分類モデル。本物（コアと国の小包で約 87MB を取得して読み込む）の代わりに、品名に当たった規則の応答を返す。
import type { HtsClassifier, HtsModelMultiAnswer, HtsModelQuestion, HtsModelRequest, HtsModelResponse, HtsModelTariffAnswer, HtsTariff } from '../services/hts_model.js';

const DUTY = { general: '', special: '', other: '' };

export interface ModelAnswerOptions {
  /** 6 桁までが正しい確率（既定 0.95）。 */
  six?: number;
  /** 1 位の 10 桁が正しい確率（既定 0.6）。 */
  ten?: number;
  /** 国（既定 'us'）。 */
  tariff?: HtsTariff;
  /** 表の版（既定は米国 '2026HTSRev24'、EU 'XI-20261216'）。 */
  release?: string;
  /** 候補が分かれる段の質問（桁数と選択肢）。kind は桁から決める（6→heading6、8→heading8、10→leaf10）。flag は「聞いたほうがよい」の印（既定 true）。 */
  ask?: { digits: number; options: { prefix: string; label: string; code: string }[]; flag?: boolean };
  /** 質問をそのまま渡す（ask より優先）。v0.9.0 の実際の答えの形で書く。 */
  questions?: HtsModelQuestion[];
}

const KIND_BY_DIGITS: Record<number, HtsModelQuestion['kind']> = { 6: 'heading6', 8: 'heading8', 10: 'leaf10' };

/** モデルの応答（1 か国）を組み立てる。codes は数字だけの 10 桁で、先頭が 1 位。 */
export function modelAnswer(codes: string[], opts: ModelAnswerOptions = {}): HtsModelTariffAnswer {
  const rest = codes.slice(1);
  const ask = opts.ask;
  const tariff = opts.tariff ?? 'us';
  return {
    tariff,
    codes,
    scores: codes.map((_, i) => -i),
    htsRelease: opts.release ?? (tariff === 'eu' ? 'XI-20261216' : '2026HTSRev24'),
    hsCode: { code: codes[0], description: '' },
    sixDigit: codes[0].slice(0, 6),
    confidenceScore: opts.ten ?? 0.6,
    sixDigitConfidence: opts.six ?? 0.95,
    dutyRate: DUTY,
    alternates: rest.map((code) => ({ code, description: '', probabilityMass: 0.4 / rest.length, dutyRate: DUTY })),
    questions:
      opts.questions ??
      (ask
        ? [
            {
              kind: KIND_BY_DIGITS[ask.digits] ?? 'heading6',
              digits: ask.digits,
              ask: ask.flag ?? true,
              confidence: 0.5,
              prompt: 'Which is the closest?',
              promptJa: 'どれが最も近いですか？',
              options: ask.options.map((o) => ({ ...o, probabilityMass: 1 / ask.options.length, dutyRate: DUTY })),
            },
          ]
        : []),
  };
}

/** 2 か国の答え（zeiban の生の形。国ごとの答えには tariff の欄が無い）。6 桁と確度は、2 か国の 6 桁がそろうときだけ付く。 */
export function bothAnswer(us: HtsModelTariffAnswer, eu: HtsModelTariffAnswer, opts: { questions?: HtsModelQuestion[] } = {}): HtsModelMultiAnswer {
  const { tariff: _us, ...usRest } = us;
  const { tariff: _eu, ...euRest } = eu;
  const same = us.sixDigit === eu.sixDigit;
  return {
    ...(same ? { sixDigit: us.sixDigit, sixDigitConfidence: Math.min(us.sixDigitConfidence, eu.sixDigitConfidence) } : {}),
    questions: opts.questions ?? [],
    tariffs: { us: usRest, eu: euRest },
  };
}

/** 頼みの国で答えを選ぶ（米国・EU・2 か国）。fakeHtsModel の規則の答えに使う。 */
export function byTariff(us: HtsModelTariffAnswer, eu: HtsModelTariffAnswer, opts: { questions?: HtsModelQuestion[] } = {}): (req: HtsModelRequest) => HtsModelResponse {
  return (req) => (Array.isArray(req.tariff) ? bothAnswer(us, eu, opts) : req.tariff === 'eu' ? eu : us);
}

export type FakeHtsModel = HtsClassifier & { calls: HtsModelRequest[] };

/**
 * 品名＋説明に当たった最初の規則の応答を返すモデル（答えが関数なら、頼みを渡して呼ぶ）。受け取った入力は calls に残る。
 * どの規則にも当たらなければ失敗する（規則の書き漏れに気づくため）。
 */
export function fakeHtsModel(rules: [RegExp, HtsModelResponse | ((req: HtsModelRequest) => HtsModelResponse)][]): FakeHtsModel {
  const calls: HtsModelRequest[] = [];
  const classify = ((req: HtsModelRequest) => {
    calls.push(req);
    const hit = rules.find(([re]) => re.test(`${req.name} ${req.description ?? ''}`));
    if (!hit) throw new Error(`fakeHtsModel: 規則に無い入力です: ${req.name}`);
    return typeof hit[1] === 'function' ? hit[1](req) : hit[1];
  }) as FakeHtsModel;
  classify.calls = calls;
  return classify;
}
