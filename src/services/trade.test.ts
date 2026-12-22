import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { clearCache } from '../cache.js';
import { crossFixture, installExternalApiFixtures } from '../test_fixtures/external_apis.js';
import { type FakeHtsModel, byTariff, fakeHtsModel, modelAnswer } from '../test_fixtures/hts_model.js';
import { within } from '../test_fixtures/browser_slots.js';
import { CPSC_HTS_LIST } from './cpsc_hts_data.js';
import { HTS_EXPORT_URL, resetHtsDataForTest } from './hts_data.js';
import { PredictHtsCodeRequestSchema, ProductComplianceRequestSchema } from '../types.js';
import { HTS_MODEL_VERSION, HtsModelInputError, type HtsModelQuestion, type HtsModelRequest, type HtsModelResponse, setHtsModelForTest } from './hts_model.js';
import {
  TradeInputError,
  checkCpscCertificate,
  checkFdaRegulated,
  checkProductCompliance,
  crossQueriesFor,
  findCpscListCategory,
  parseFiberContent,
  predictHtsCode,
  section1610cExclusionFor,
  stripNegations,
  verifyHsCode,
  verifyHtsCode,
} from './trade.js';

// HTS の10桁は関税分類モデルが決め、説明文・税率は USITC の関税率表から引き、CBP の分類判例は根拠として添える。
// ここでは、モデルを規則の表（品名 → 応答）に差し替えて、応答の組み立てを確かめる。本物のモデルは読まない。
const HELMET_OPTIONS = [
  { prefix: '6506103045', label: 'Athletic, recreational and sporting headgear', code: '6506103045' },
  { prefix: '6506103030', label: 'Motorcycle helmets', code: '6506103030' },
];
const MODEL_RULES: Parameters<typeof fakeHtsModel>[0] = [
  [/マグカップ/, modelAnswer(['6912004400'])],
  [/block|toy/i, modelAnswer(['9503000073', '9503000071'], { six: 0.97 })],
  [/mug|tableware/i, modelAnswer(['6912004400', '6912004500'])],
  [/helmet/i, modelAnswer(['6506103045', '6506103030'], { six: 0.7, ask: { digits: 10, options: HELMET_OPTIONS } })],
  [/dining table|furniture/i, modelAnswer(['9403608040', '9403608093'], { six: 0.8 })],
  [/penlight/i, modelAnswer(['9405428440'])],
  [/power bank|battery/i, modelAnswer(['8507600010', '8507600090'])],
  [/cream|cosmetic|serum/i, modelAnswer(['3304995000', '3304991000'])],
  [/tea/i, modelAnswer(['0902101050', '0902109050'])],
  [/t-shirt|undershirt|tee\b/i, modelAnswer(['6109100012', '6109100011'])],
  [/widget/i, modelAnswer(['9405114010', '9403608093'], { six: 0.2, ask: { digits: 4, options: [{ prefix: '9405', label: 'Luminaires and lighting fittings', code: '9405114010' }, { prefix: '9403', label: 'Other furniture', code: '9403608093' }] } })],
];
/** v0.9.0 の属性の質問（EU の Coaster の実際の答えの形を、米国の頼みに当てたもの）。「その他」は値の並び */
const MATERIAL_Q: HtsModelQuestion = {
  kind: 'attribute',
  attr: 'material',
  ask: true,
  confidence: 0.35,
  prompt: 'What is the primary material?',
  promptJa: '主な素材は何ですか？',
  options: [
    { value: 'wood_paper', label: 'Wood or paper', labelJa: '木・紙', probabilityMass: 0.6 },
    { value: 'glass_ceramic_stone', label: 'Glass, ceramic, or stone', labelJa: 'ガラス・陶磁器・石材', probabilityMass: 0.3 },
    { value: ['metal_copper_brass', 'metal_base_other'], isOther: true, label: 'Other', labelJa: 'その他', probabilityMass: 0.1 },
  ],
};
/** v0.9.0 の 6 桁の質問（米国の Ceramic Coffee Mug の実際の答えを縮めたもの）。6913.90 の行は、手元の関税率表の抜粋に無い */
const MUG_HEADING6: HtsModelQuestion = {
  kind: 'heading6',
  digits: 6,
  ask: true,
  confidence: 0.95,
  prompt: 'Which heading best describes the product?',
  promptJa: '商品に最も近い区分はどれですか？',
  options: [
    {
      prefix: '691200',
      code: '6912004400',
      label: '',
      labelJa: '陶磁製の食卓用品、台所用品その他の家庭用品及び化粧用品（磁器製のものを除く。）',
      diffLabel: 'CERAMIC PRODUCTS > Ceramic tableware, kitchenware, other household articles and toilet articles, other than of porcelain or china:',
      diffLabelJa: '陶磁製品 > 陶磁製の食卓用品、台所用品その他の家庭用品及び化粧用品（磁器製のものを除く。）',
      probabilityMass: 0.99,
    },
    {
      prefix: '691110',
      code: '6911104500',
      label: 'Tableware and kitchenware:',
      labelJa: '食卓用品及び台所用品',
      diffLabel: 'CERAMIC PRODUCTS > Tableware, kitchenware, other household articles and toilet articles, of porcelain or china: > Tableware and kitchenware:',
      diffLabelJa: '陶磁製品 > 磁器製の食卓用品、台所用品その他の家庭用品及び化粧用品 > 食卓用品及び台所用品',
      probabilityMass: 0.005,
    },
    { prefix: '691390', code: '6913905000', label: 'Other (other than: Of porcelain or china):', labelJa: 'その他のもの', probabilityMass: 0.005 },
  ],
  noneOfThese: { label: 'None of these', labelJa: 'どれでもない', skip: ['691200', '691110', '691390'] },
};
/** EU の答え（v0.9.0 の EU の Ceramic Coffee Mug の形）。説明は小包の表の英語の道筋と、6 桁までの日本語 */
function euAnswer(codes: string[], opts: { six?: number; ten?: number; questions?: HtsModelQuestion[] } = {}) {
  const answer = modelAnswer(codes, { ...opts, tariff: 'eu' });
  answer.hsCode = { code: codes[0], description: `CERAMIC PRODUCTS > ${codes[0]}`, descriptionJa: '陶磁製品 > 陶磁製の食卓用品' };
  return answer;
}
/** 2 か国をまとめた 6 桁の質問（選択肢は prefix だけで、コードが無い） */
const JOINT_HEADING6: HtsModelQuestion = {
  kind: 'heading6',
  digits: 6,
  ask: true,
  confidence: 0.6,
  prompt: 'Which heading best describes the product?',
  promptJa: '商品に最も近い区分はどれですか？',
  options: [
    { prefix: '691200', label: '', labelJa: '陶磁製の食卓用品（磁器製のものを除く。）', diffLabel: 'CERAMIC PRODUCTS > Ceramic tableware, other than of porcelain or china:', probabilityMass: 0.7 },
    { prefix: '691110', label: 'Tableware and kitchenware:', labelJa: '食卓用品及び台所用品', probabilityMass: 0.3 },
  ],
  noneOfThese: { label: 'None of these', labelJa: 'どれでもない', skip: ['691200', '691110'] },
};
/** EU の 8 桁の質問（CN の区分） */
const EU_HEADING8: HtsModelQuestion = {
  kind: 'heading8',
  digits: 8,
  ask: true,
  confidence: 0.6,
  prompt: 'Which subheading?',
  promptJa: 'どの区分ですか？',
  options: [
    { prefix: '69120029', code: '6912002990', label: 'Other', probabilityMass: 0.6 },
    { prefix: '69120023', code: '6912002390', label: 'Stoneware', probabilityMass: 0.4 },
  ],
  noneOfThese: { label: 'None of these', labelJa: 'どれでもない', skip: ['69120029', '69120023'] },
};
/** 米国の 10 桁の質問（手元の関税率表にある 2 行） */
const US_LEAF10: HtsModelQuestion = {
  kind: 'leaf10',
  digits: 10,
  ask: true,
  confidence: 0.6,
  prompt: 'Which line?',
  promptJa: 'どの行ですか？',
  options: [
    { prefix: '6912004400', code: '6912004400', label: '', diffLabel: 'Mugs and other steins', probabilityMass: 0.6 },
    { prefix: '6912004500', code: '6912004500', label: '', diffLabel: 'Cups valued over $5.25 per dozen', probabilityMass: 0.4 },
  ],
};
// ここでは実際の関税率表と判例の応答の抜粋（test_fixtures）で、推測の組み立てを確かめる。精度は eval/hts_predict_cases.json と scripts/eval-hts-predict.ts で測る。
describe('HTS prediction and product compliance', () => {
  let restore: (() => void) | undefined;
  let model: FakeHtsModel;
  beforeAll(() => {
    restore = installExternalApiFixtures();
  });
  afterAll(() => {
    restore?.();
    setHtsModelForTest(undefined);
  });
  beforeEach(() => {
    clearCache();
    resetHtsDataForTest();
    model = fakeHtsModel(MODEL_RULES);
    setHtsModelForTest(model);
  });

  describe('predictHtsCode', () => {
    it('takes the 10-digit code from the model, and the wording and the duty rate from the official tariff', async () => {
      const res = await predictHtsCode({
        productName: 'Wooden Building Blocks for Toddlers',
        description: 'Educational wooden puzzle block toy for children aged 3+. Non-toxic paint.',
        material: 'wood',
        targetAge: 'child',
      });
      expect(res.detectedSubheading).toBe('9503.00');
      expect(res.bestMatch.htsCode).toBe('9503.00.00.73');
      expect(res.bestMatch.description).toBe('3 to 12 years of age');
      expect(res.bestMatch.confidence).toBe('high');
      expect(res.bestMatch.score).toBe(60); // モデルの「この10桁が正しい確率」
      // 率はその行に無く、親の 9503.00.00 から継承（見出しの率を既定値にしない）
      expect(res.bestMatch.generalRate).toBe('Free');
      expect(res.bestMatch.rateFrom).toBe('9503.00.00');
      expect(res.bestMatch.reason).toContain('zeiban');
      expect(res.bestMatch.cpsc?.certificateType).toBe('CCC');
      expect(res.bestMatch.cpsc?.eFilingRequired).toBe(true);
      expect(res.candidates.map((c) => c.htsCode)).toEqual(['9503.00.00.73', '9503.00.00.71']);
      expect(res.candidates.map((c) => c.score)).toEqual([60, 40]); // 候補の中での割合
      expect(res.evidence.model).toMatchObject({ name: 'zeiban', version: HTS_MODEL_VERSION, htsRelease: '2026HTSRev24' });
      expect(res.evidence.crossStatus).toBe('ok');
      expect(res.evidence.crossQuery).toBe('wooden building blocks'); // "for Toddlers" より前の名詞句で判例を引く
      // 判例が挙げた古い小見出し（9503.30 は 9503.00 に統合された）も、現行の6桁に直して根拠に数える
      expect(res.evidence.rulings.length).toBeGreaterThan(0);
      expect(res.evidence.rulings[0].url).toStartWith('https://rulings.cbp.gov/ruling/');
      expect(res.evidence.dataFetchedAt).toBeTruthy();
      expect(res.inputCompleteness).toBe('complete');
      expect(res.decisionPoints).toBeUndefined();
      // モデルに渡すのは、品名・素材・分類・説明だけ（年齢・食品接触・電池は CPSC・FDA の判定に使う）
      expect(model.calls).toHaveLength(1);
      expect(model.calls[0]).toMatchObject({ name: 'Wooden Building Blocks for Toddlers', material: 'wood' });
      expect(Object.keys(model.calls[0]).sort()).toEqual(['attrs', 'categories', 'description', 'material', 'name', 'prefix', 'skip', 'tariff']);
    });

    it('flags FDA FD1 for tableware, and marks the candidates that a ruling also cites', async () => {
      const res = await predictHtsCode({
        productName: 'Ceramic Coffee Mug',
        description: 'Stoneware coffee mug for kitchen use',
        material: 'ceramic',
        targetAge: 'adult',
        foodContact: true,
      });
      expect(res.detectedSubheading).toBe('6912.00');
      expect(res.bestMatch.confidence).toBe('high');
      expect(res.category).toContain('Ceramic tableware');
      expect(res.bestMatch.fda?.fdFlag).toBe('FD1');
      expect(res.bestMatch.fda?.possiblePrograms).toContain('FCS');
      expect(res.candidates[0].sources).toEqual(['model', 'cbp-ruling']);
      expect(res.inputCompleteness).toBe('complete');
      expect(res.impactExplanation).toContain('十分に提供');
    });

    it('derives the confidence label from the model’s six-digit confidence (0.9 and up is high, 0.5 and up is medium)', async () => {
      const label = async (six: number) => {
        setHtsModelForTest(fakeHtsModel([[/./, modelAnswer(['6912004400'], { six })]]));
        return (await predictHtsCode({ productName: 'Ceramic Coffee Mug', material: 'ceramic' })).bestMatch.confidence;
      };
      expect(await label(0.9)).toBe('high');
      expect(await label(0.89)).toBe('medium');
      expect(await label(0.5)).toBe('medium');
      expect(await label(0.49)).toBe('low');
    });

    it('passes the model’s question on as a decision point with the official wording, and re-runs under the prefix the caller chose', async () => {
      const res = await predictHtsCode({
        productName: 'Aerodynamic Bicycle Helmet',
        description: 'Protective adult cycling helmet with adjustable chin strap.',
        targetAge: 'adult',
      });
      expect(res.detectedSubheading).toBe('6506.10');
      expect(res.bestMatch.confidence).toBe('medium');
      expect(res.missingInputs).toContain('classificationDetail');
      const dp = res.decisionPoints?.[0];
      expect(dp?.kind).toBe('leaf10');
      expect(dp?.tariff).toBe('us');
      expect(dp?.question).toStartWith('どれが最も近いですか？');
      expect(dp?.question).toContain('next');
      // 自転車用ヘルメットの枝は、"helmet" の語を含まない公式の説明（Athletic, recreational and sporting headgear）。日本語の無い選択肢は英語だけ
      expect(dp?.options.map((o) => o.text)).toEqual(['Athletic, recreational and sporting headgear', 'Motorcycle helmets']);
      // 選択肢のコードと税率は、手元の関税率表から引く
      expect(dp?.options.map((o) => o.code)).toEqual(['6506.10.30.45', '6506.10.30.30']);
      expect(dp?.options.map((o) => o.next)).toEqual([
        { tariff: 'us', hsPrefix: '6506103045' },
        { tariff: 'us', hsPrefix: '6506103030' },
      ]);
      expect(res.clarifyingQuestions?.some((q) => q.includes('選択肢'))).toBe(true);
      expect(res.impactExplanation).toContain('classificationDetail');

      const again = await predictHtsCode({ productName: 'Aerodynamic Bicycle Helmet', hsPrefix: '6506.10.30.30' });
      expect(model.calls.at(-1)?.prefix).toBe('6506103030'); // 点や空白は外して渡す
      expect(again.bestMatch.reason).toContain('指定された頭の桁');
      for (const bad of ['650', '65061030301', 'abcd']) {
        await expect(predictHtsCode({ productName: 'Aerodynamic Bicycle Helmet', hsPrefix: bad })).rejects.toBeInstanceOf(TradeInputError);
      }
    });

    it('an attribute question comes back with one option per value, a skip option, and next carrying the accumulated attrs', async () => {
      setHtsModelForTest(fakeHtsModel([[/./, modelAnswer(['6912004400', '6912004500'], { questions: [MATERIAL_Q] })]]));
      const res = await predictHtsCode({ productName: 'Ceramic Coffee Mug', hsPrefix: '69', attrs: { a: 'x' } });
      const dp = res.decisionPoints?.[0];
      expect(dp?.kind).toBe('attribute');
      expect(dp?.tariff).toBe('us');
      expect(dp?.question).toBe('主な素材は何ですか？ 選んだ選択肢の next を引数に重ねて再実行すると、その答えで選び直します。');
      expect(dp?.options.map((o) => o.text)).toEqual(['木・紙 / Wood or paper', 'ガラス・陶磁器・石材 / Glass, ceramic, or stone', 'その他 / Other', '分からない（飛ばす）']);
      expect(dp?.options[0].next).toEqual({ tariff: 'us', hsPrefix: '69', attrs: { a: 'x', material: 'wood_paper' } });
      expect(dp?.options[2].next.attrs?.material).toEqual(['metal_copper_brass', 'metal_base_other']);
      expect(dp?.options[3].next).toEqual({ tariff: 'us', hsPrefix: '69', attrs: { a: 'x', material: null } });
      // 属性の選択肢には、コードと税率が無い
      expect(dp?.options.some((o) => o.code !== undefined || o.generalRate !== undefined)).toBe(false);
      expect(dp?.noneOfThese).toBeUndefined();
      expect(res.missingInputs).toContain('classificationDetail');
    });

    it('the material is asked once: a model question about the material, or an answer in attrs.material, replaces the free-text material question', async () => {
      const FREE_TEXT = '素材は何ですか？ material に指定して再実行すると';
      // 確度が high でなく素材が無いと、自由記述の素材の質問を足す（モデルが素材を聞いていないとき）
      setHtsModelForTest(fakeHtsModel([[/./, modelAnswer(['6912004400', '6912004500'], { six: 0.6 })]]));
      const plain = await predictHtsCode({ productName: 'Coffee Mug' });
      expect(plain.clarifyingQuestions?.filter((q) => q.startsWith(FREE_TEXT))).toHaveLength(1);
      expect(plain.missingInputs).toContain('material');
      // モデルが素材を聞くなら、その質問だけ
      setHtsModelForTest(fakeHtsModel([[/./, modelAnswer(['6912004400', '6912004500'], { six: 0.6, questions: [MATERIAL_Q] })]]));
      const asked = await predictHtsCode({ productName: 'Coffee Mug' });
      expect(asked.decisionPoints?.[0].kind).toBe('attribute');
      expect(asked.clarifyingQuestions?.filter((q) => q.includes('素材'))).toHaveLength(1);
      expect(asked.missingInputs).not.toContain('material');
      // 素材を attrs で答えた（null の「飛ばす」も）あとは、もう聞かない
      setHtsModelForTest(fakeHtsModel([[/./, modelAnswer(['6912004400', '6912004500'], { six: 0.6 })]]));
      for (const material of ['glass_ceramic_stone', null]) {
        const answered = await predictHtsCode({ productName: 'Coffee Mug', attrs: { material } });
        expect(answered.clarifyingQuestions?.some((q) => q.startsWith(FREE_TEXT)) ?? false, String(material)).toBe(false);
        expect(answered.missingInputs ?? [], String(material)).not.toContain('material');
      }
      // EU だけの推測も同じ
      setHtsModelForTest(fakeHtsModel([[/./, modelAnswer(['6912002390', '6912002990'], { six: 0.6, tariff: 'eu', questions: [MATERIAL_Q] })]]));
      const eu = await predictHtsCode({ productName: 'Coffee Mug', tariff: 'eu' });
      expect(eu.clarifyingQuestions?.some((q) => q.startsWith(FREE_TEXT)) ?? false).toBe(false);
    });

    it('a heading6 question puts Japanese first, keeps the official English, maps the code to the local table, and returns noneOfThese with the skip added', async () => {
      setHtsModelForTest(fakeHtsModel([[/./, modelAnswer(['6912004400', '6912004500'], { questions: [MUG_HEADING6] })]]));
      const res = await predictHtsCode({ productName: 'Ceramic Coffee Mug', skip: ['630499'] });
      const dp = res.decisionPoints?.[0];
      expect(dp?.kind).toBe('heading6');
      // 6913.90 は手元の関税率表に無いので外す
      expect(dp?.options.map((o) => o.text)).toEqual([
        '陶磁製品 > 陶磁製の食卓用品、台所用品その他の家庭用品及び化粧用品（磁器製のものを除く。） / CERAMIC PRODUCTS > Ceramic tableware, kitchenware, other household articles and toilet articles, other than of porcelain or china:',
        '陶磁製品 > 磁器製の食卓用品、台所用品その他の家庭用品及び化粧用品 > 食卓用品及び台所用品 / CERAMIC PRODUCTS > Tableware, kitchenware, other household articles and toilet articles, of porcelain or china: > Tableware and kitchenware:',
      ]);
      expect(dp?.options.map((o) => o.code)).toEqual(['6912.00.44.00', '6911.10.45.00']);
      expect(dp?.options[0].next).toEqual({ tariff: 'us', hsPrefix: '691200', skip: ['630499'] });
      expect(dp?.noneOfThese).toEqual({ text: 'どれでもない（None of these）', next: { tariff: 'us', skip: ['630499', '691200', '691110', '691390'] } });
      expect(res.clarifyingQuestions?.some((q) => q.includes('どれでもない'))).toBe(true);
    });

    it('cuts each language part of an option text at 160 characters', async () => {
      const long: HtsModelQuestion = { ...MUG_HEADING6, options: MUG_HEADING6.options.slice(0, 2).map((o) => ({ ...o, diffLabel: `${o.diffLabel} ${'x'.repeat(300)}` })) };
      setHtsModelForTest(fakeHtsModel([[/./, modelAnswer(['6912004400', '6912004500'], { questions: [long] })]]));
      const [ja, en] = (await predictHtsCode({ productName: 'Ceramic Coffee Mug' })).decisionPoints?.[0].options[0].text.split(' / ') ?? [];
      expect(ja).toBe(MUG_HEADING6.options[0].diffLabelJa ?? '');
      expect(en.length).toBeLessThanOrEqual(160);
    });

    it('passes attrs and skip to the model and re-runs with them', async () => {
      await predictHtsCode({ productName: 'Ceramic Coffee Mug', attrs: { material: 'glass_ceramic_stone' }, skip: ['691110'] });
      expect(model.calls.at(-1)?.attrs).toEqual({ material: 'glass_ceramic_stone' });
      expect(model.calls.at(-1)?.skip).toEqual(['691110']);
    });

    it('an unknown attribute value from the caller is an input error with the text of the model, not a server error', async () => {
      setHtsModelForTest(() => {
        throw new HtsModelInputError('不明な属性値: material=gold');
      });
      const err = await predictHtsCode({ productName: 'Ceramic Coffee Mug', attrs: { material: 'gold' } }).catch((e) => e);
      expect(err).toBeInstanceOf(TradeInputError);
      expect(err.message).toContain('不明な属性値: material=gold');
    });

    it('when hsPrefix and skip leave no rows, it is an input error that says so', async () => {
      setHtsModelForTest(() => ({ codes: [], scores: [], htsRelease: '2026HTSRev24', tariff: 'us' }));
      const err = await predictHtsCode({ productName: 'Ceramic Coffee Mug', hsPrefix: '6912', skip: ['6912'] }).catch((e) => e);
      expect(err).toBeInstanceOf(TradeInputError);
      expect(err.message).toContain('指定の hsPrefix・skip に当たる行がありません');
    });

    it('every next in the answer, merged onto the original arguments, is accepted by the request schema', async () => {
      const runs: [HtsModelQuestion, Parameters<typeof predictHtsCode>[0]][] = [
        [MATERIAL_Q, { productName: 'Ceramic Coffee Mug', hsPrefix: '69', attrs: { a: 'x' } }],
        [MUG_HEADING6, { productName: 'Ceramic Coffee Mug', skip: ['630499'] }],
      ];
      for (const [question, args] of runs) {
        setHtsModelForTest(fakeHtsModel([[/./, modelAnswer(['6912004400', '6912004500'], { questions: [question] })]]));
        const res = await predictHtsCode(args);
        const nexts = (res.decisionPoints ?? []).flatMap((dp) => [...dp.options.map((o) => o.next), ...(dp.noneOfThese ? [dp.noneOfThese.next] : [])]);
        expect(nexts.length).toBeGreaterThan(2);
        for (const next of nexts) expect(PredictHtsCodeRequestSchema.safeParse({ ...args, ...next }).success, JSON.stringify(next)).toBe(true);
      }
    });

    it('bounds attrs (every next carries it again, once per option): 16 attributes, names and values of 64 characters, lists of 32', () => {
      const ok = { material: 'plastics', role: ['part', 'accessory'], gender_age: null };
      const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`a${i}`, 'x']));
      for (const schema of [PredictHtsCodeRequestSchema, ProductComplianceRequestSchema]) {
        const base = { productName: 'Ceramic Coffee Mug' };
        expect(schema.safeParse({ ...base, attrs: ok }).success).toBe(true);
        expect(schema.safeParse({ ...base, attrs: Object.fromEntries(Object.entries(many).slice(0, 16)) }).success).toBe(true);
        expect(schema.safeParse({ ...base, attrs: many }).success).toBe(false);
        expect(schema.safeParse({ ...base, attrs: { ['k'.repeat(65)]: 'x' } }).success).toBe(false);
        expect(schema.safeParse({ ...base, attrs: { material: 'x'.repeat(65) } }).success).toBe(false);
        expect(schema.safeParse({ ...base, attrs: { material: Array.from({ length: 33 }, () => 'plastics') } }).success).toBe(false);
        expect(schema.safeParse({ ...base, attrs: { material: ['x'.repeat(65)] } }).success).toBe(false);
      }
    });

    it('tariff eu returns the CN and TARIC codes with the confidence, candidates, table version and source, and no US parts', async () => {
      const euModel = fakeHtsModel([[/./, byTariff(modelAnswer(['6912004400']), euAnswer(['6912002990', '6912002390'], { six: 0.97, ten: 0.7 }))]]);
      setHtsModelForTest(euModel);
      crossFixture.asked = [];
      const r = await predictHtsCode({ productName: 'Ceramic Coffee Mug', tariff: 'eu' });
      if (r.tariff !== 'eu') throw new Error(`tariff ${r.tariff}`);
      expect(r.detectedSubheading).toBe('6912.00');
      expect(r.eu.cnCode).toBe('69120029');
      expect(r.eu.taricCode).toBe('6912002990');
      expect(r.eu.description).toBe('CERAMIC PRODUCTS > 6912002990');
      expect(r.eu.descriptionJa).toBe('陶磁製品 > 陶磁製の食卓用品');
      expect(r.eu.sixDigit).toBe('6912.00');
      expect(r.eu.score).toBe(70);
      expect(r.eu.confidence).toBe('high');
      expect(r.eu.candidates).toEqual([
        { taricCode: '6912002990', description: 'CERAMIC PRODUCTS > 6912002990', score: 60 },
        { taricCode: '6912002390', description: '', score: 40 },
      ]);
      expect(r.eu.tableVersion).toBe('XI-20261216');
      expect(r.eu.source).toContain('Open Government Licence v3.0');
      expect(r.eu.model).toEqual({ name: 'zeiban', version: HTS_MODEL_VERSION, url: 'https://github.com/ikenokazuki/zeiban' });
      expect(r.disclaimer).toContain('BTI');
      // 米国にしか無い部分（関税率表・判例・CPSC・FDA）は出さず、呼ばない
      for (const key of ['bestMatch', 'candidates', 'category', 'evidence']) expect(key in r, key).toBe(false);
      expect(crossFixture.asked).toEqual([]);
      expect(euModel.calls.map((c) => c.tariff)).toEqual(['eu']);
    });

    it('tariff eu asks for the material and the EU question, without US duty wording', async () => {
      setHtsModelForTest(fakeHtsModel([[/./, byTariff(modelAnswer(['6912004400']), euAnswer(['6912002990', '6912002390'], { six: 0.4, questions: [EU_HEADING8] }))]]));
      const r = await predictHtsCode({ productName: 'Ceramic Coffee Mug', tariff: 'eu' });
      if (r.tariff !== 'eu') throw new Error(`tariff ${r.tariff}`);
      expect(r.eu.confidence).toBe('low');
      expect(r.missingInputs).toEqual(['classificationDetail', 'material']);
      expect(r.decisionPoints?.[0]).toMatchObject({ kind: 'heading8', tariff: 'eu' });
      expect(r.decisionPoints?.[0].options.map((o) => o.code)).toEqual(['6912002990', '6912002390']);
      expect(r.decisionPoints?.[0].options.every((o) => o.generalRate === undefined)).toBe(true);
      expect(r.impactExplanation).not.toContain('関税率');
    });

    it('tariff both keeps the US answer as it is, adds eu, and notes when the six digits differ', async () => {
      const us = modelAnswer(['6912004400', '6912004500']);
      setHtsModelForTest(fakeHtsModel([[/./, byTariff(us, euAnswer(['6913100090']))]]));
      const r = await predictHtsCode({ productName: 'Ceramic Coffee Mug', tariff: 'both' });
      if (r.tariff !== 'both') throw new Error(`tariff ${r.tariff}`);
      expect(r.bestMatch.htsCode).toBe('6912.00.44.00');
      expect(r.detectedSubheading).toBe('6912.00');
      expect(r.eu?.taricCode).toBe('6913100090');
      expect(r.eu?.note).toBe('米国と EU で 6 桁が違います（米国 6912.00、EU 6913.10）。商品に合う方を確かめてください。');
      expect(r.disclaimer).toContain('USITC');
      expect(r.disclaimer).toContain('BTI');
      // 同じ 6 桁なら、注意は無い
      setHtsModelForTest(fakeHtsModel([[/./, byTariff(us, euAnswer(['6912002990']))]]));
      const same = await predictHtsCode({ productName: 'Ceramic Coffee Mug', tariff: 'both' });
      if (same.tariff !== 'both') throw new Error(`tariff ${same.tariff}`);
      expect(same.eu?.note).toBeUndefined();
      // tariff を省けば、米国だけ（eu は無い）
      const plain = await predictHtsCode({ productName: 'Ceramic Coffee Mug' });
      expect(plain.tariff).toBe('us');
      expect(plain.eu).toBeUndefined();
    });

    it('tariff both below six digits returns the joint six-digit question with noneOfThese and next.tariff both', async () => {
      const both = fakeHtsModel([[/./, byTariff(modelAnswer(['6912004400', '6912004500']), euAnswer(['6912002990']), { questions: [JOINT_HEADING6] })]]);
      setHtsModelForTest(both);
      const r = await predictHtsCode({ productName: 'Ceramic Coffee Mug', tariff: 'both', hsPrefix: '69' });
      expect(both.calls[0].tariff).toEqual(['us', 'eu']);
      expect(r.decisionPoints).toHaveLength(1);
      const dp = r.decisionPoints?.[0];
      expect(dp?.kind).toBe('heading6');
      expect(dp?.tariff).toBeUndefined();
      expect(dp?.options.map((o) => o.code)).toEqual([undefined, undefined]);
      expect(dp?.options.map((o) => o.next)).toEqual([
        { tariff: 'both', hsPrefix: '691200' },
        { tariff: 'both', hsPrefix: '691110' },
      ]);
      expect(dp?.noneOfThese?.next).toEqual({ tariff: 'both', hsPrefix: '69', skip: ['691200', '691110'] });
      expect(r.missingInputs).toContain('classificationDetail');
    });

    it('tariff both at six digits returns one question per country, each with its tariff and next.tariff of that country', async () => {
      setHtsModelForTest(fakeHtsModel([[/./, byTariff(modelAnswer(['6912004400', '6912004500'], { questions: [US_LEAF10] }), euAnswer(['6912002990', '6912002390'], { questions: [EU_HEADING8] }))]]));
      const r = await predictHtsCode({ productName: 'Ceramic Coffee Mug', tariff: 'both', hsPrefix: '691200' });
      expect(r.decisionPoints?.map((dp) => [dp.kind, dp.tariff])).toEqual([
        ['leaf10', 'us'],
        ['heading8', 'eu'],
      ]);
      expect(r.decisionPoints?.[0].options[0]).toMatchObject({ code: '6912.00.44.00', next: { tariff: 'us', hsPrefix: '6912004400' } });
      expect(r.decisionPoints?.[1].options[0]).toEqual({ text: 'Other', code: '6912002990', next: { tariff: 'eu', hsPrefix: '69120029' } });
      expect(r.decisionPoints?.[1].noneOfThese?.next).toEqual({ tariff: 'eu', hsPrefix: '691200', skip: ['69120029', '69120023'] });
    });

    it('tariff both with an eight-digit hsPrefix is an input error', async () => {
      const err = await predictHtsCode({ productName: 'Ceramic Coffee Mug', tariff: 'both', hsPrefix: '69120044' }).catch((e) => e);
      expect(err).toBeInstanceOf(TradeInputError);
      expect(err.message).toContain('tariff に国を 1 つ選んでください');
    });

    it('a failed EU pack fails the eu request with its name, and a following us request still answers', async () => {
      setHtsModelForTest((req) => {
        if (req.tariff !== 'us') throw new Error('関税分類モデル（EU の小包）を用意できませんでした（関税分類モデルの取得に失敗しました (HTTP 503): …/tariff-eu.bin）');
        return modelAnswer(['6912004400']);
      });
      for (const tariff of ['eu', 'both'] as const) {
        const err = await predictHtsCode({ productName: 'Ceramic Coffee Mug', tariff }).catch((e) => e);
        expect(err).not.toBeInstanceOf(TradeInputError);
        expect(err.message).toContain('tariff-eu.bin');
      }
      expect((await predictHtsCode({ productName: 'Ceramic Coffee Mug', tariff: 'us' })).bestMatch.htsCode).toBe('6912.00.44.00');
    });

    it('every next in an eu answer and in a both answer, merged onto the original arguments, is accepted by the request schema and re-runs', async () => {
      const runs: [Parameters<typeof fakeHtsModel>[0], Parameters<typeof predictHtsCode>[0]][] = [
        [[[/./, byTariff(modelAnswer(['6912004400']), euAnswer(['6912002990', '6912002390'], { questions: [EU_HEADING8] }))]], { productName: 'Ceramic Coffee Mug', tariff: 'eu', hsPrefix: '691200' }],
        [[[/./, byTariff(modelAnswer(['6912004400', '6912004500']), euAnswer(['6912002990']), { questions: [JOINT_HEADING6] })]], { productName: 'Ceramic Coffee Mug', tariff: 'both', hsPrefix: '69' }],
        [[[/./, byTariff(modelAnswer(['6912004400', '6912004500'], { questions: [US_LEAF10] }), euAnswer(['6912002990', '6912002390'], { questions: [EU_HEADING8] }))]], { productName: 'Ceramic Coffee Mug', tariff: 'both', hsPrefix: '691200' }],
      ];
      for (const [rules, args] of runs) {
        setHtsModelForTest(fakeHtsModel(rules));
        const res = await predictHtsCode(args);
        const nexts = (res.decisionPoints ?? []).flatMap((dp) => [...dp.options.map((o) => o.next), ...(dp.noneOfThese ? [dp.noneOfThese.next] : [])]);
        expect(nexts.length).toBeGreaterThan(2);
        for (const next of nexts) {
          const merged = { ...args, ...next };
          expect(PredictHtsCodeRequestSchema.safeParse(merged).success, JSON.stringify(next)).toBe(true);
          expect((await predictHtsCode(merged)).tariff, JSON.stringify(next)).toBe(next.tariff);
        }
      }
    });

    it('carries the model’s question as a decision point even when it does not need asking, without calling the input incomplete', async () => {
      setHtsModelForTest(fakeHtsModel([[/./, modelAnswer(['6506103045', '6506103030'], { six: 0.8, ask: { digits: 10, options: HELMET_OPTIONS, flag: false } })]]));
      const res = await predictHtsCode({ productName: 'Aerodynamic Bicycle Helmet', material: 'plastic', targetAge: 'adult' });
      expect(res.decisionPoints?.[0].options).toHaveLength(2);
      expect(res.missingInputs ?? []).not.toContain('classificationDetail');
      expect(res.clarifyingQuestions?.some((q) => q.includes('選択肢')) ?? false).toBe(false);
      // 確度が low なら、印が無くても確かめる
      setHtsModelForTest(fakeHtsModel([[/./, modelAnswer(['6506103045', '6506103030'], { six: 0.3, ask: { digits: 10, options: HELMET_OPTIONS, flag: false } })]]));
      const low = await predictHtsCode({ productName: 'Aerodynamic Bicycle Helmet', material: 'plastic', targetAge: 'adult' });
      expect(low.missingInputs).toContain('classificationDetail');
    });

    it('skips a model code that is not in the current tariff (the model is pinned to one revision), and stops trusting the model’s confidence', async () => {
      setHtsModelForTest(fakeHtsModel([[/./, modelAnswer(['9999000000', '6912004400'], { six: 0.97, ask: { digits: 6, options: [{ prefix: '999900', label: 'x', code: '9999000000' }, { prefix: '691200', label: 'y', code: '6912004400' }] } })]]));
      const res = await predictHtsCode({ productName: 'Ceramic Coffee Mug', material: 'ceramic' });
      expect(res.bestMatch.htsCode).toBe('6912.00.44.00');
      expect(res.bestMatch.confidence).toBe('low');
      expect(res.bestMatch.score).toBe(0);
      expect(res.bestMatch.reason).toContain('手元の関税率表に無い');
      expect(res.candidates.map((c) => c.htsCode)).toEqual(['6912.00.44.00']);
      expect(res.decisionPoints).toBeUndefined(); // モデルの質問は、モデルの1位を前提にしているので出さない

      setHtsModelForTest(fakeHtsModel([[/./, modelAnswer(['9999000000', '9998000000'])]]));
      const err = await predictHtsCode({ productName: 'Ceramic Coffee Mug' }).catch((e) => e);
      expect(err.message).toContain('関税率表に1つもありません');
      expect(err).not.toBeInstanceOf(TradeInputError); // 入力の誤りではない（REST では 500）
    });

    it('finds the 8-digit tariff line when the model writes a line that has no statistical suffix as 10 digits ending in 00', async () => {
      // 表の抜粋に、8桁で終わる行（掛け時計）を足す
      const extra = [
        { htsno: '9105', indent: '0', description: 'Other clocks:', general: '', special: '', other: '' },
        { htsno: '9105.21', indent: '1', description: 'Wall clocks: Electrically operated:', general: '', special: '', other: '' },
        { htsno: '9105.21.80', indent: '2', description: 'Other', general: '30¢ each + 6.9%', special: '', other: '' },
        { htsno: '9105.29', indent: '1', description: 'Wall clocks: Other:', general: '', special: '', other: '' },
        { htsno: '9105.29.10', indent: '2', description: 'Valued not over $5 each', general: '', special: '', other: '' },
        { htsno: '9105.29.10.10', indent: '3', description: 'Not designed to operate for over 47 hours', general: '', special: '', other: '' },
      ];
      const fixtureFetch = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const res = await fixtureFetch(input as never, init);
        return raw === HTS_EXPORT_URL ? Response.json([...((await res.json()) as unknown[]), ...extra]) : res;
      }) as typeof fetch;
      try {
        resetHtsDataForTest();
        // 9105.29.10.00 は、表では細分のある8桁の行（葉ではない）なので、当てはめない
        setHtsModelForTest(fakeHtsModel([[/./, modelAnswer(['9105291000', '9105218000'])]]));
        const res = await predictHtsCode({ productName: 'Wall Clock' });
        expect(res.bestMatch.htsCode).toBe('9105.21.80');
        expect(res.bestMatch.generalRate).toBe('30¢ each + 6.9%');
        expect(res.bestMatch.reason).toContain('手元の関税率表に無い');
        expect(res.candidates.map((c) => c.htsCode)).toEqual(['9105.21.80']);
      } finally {
        globalThis.fetch = fixtureFetch;
        resetHtsDataForTest();
      }
    });

    it('asks only what the CPSC/FDA checks actually need, not what keywords suggest', async () => {
      // 食器: 食品接触の有無で FDA の扱いが分かれる。電池は聞かない
      const mug = await predictHtsCode({ productName: 'Travel Coffee Mug', description: 'Insulated mug for hot drinks' });
      expect(mug.missingInputs).toContain('foodContact');
      expect(mug.missingInputs).not.toContain('hasBattery');
      expect(mug.clarifyingQuestions?.some((q) => q.includes('飲食物') && q.includes('接触'))).toBe(true);
      // 家具: CPSC のリストに子供用家具として近いコードがあるので、年齢と素材だけを聞く。食品接触や分類の確認は聞かない
      const table = await predictHtsCode({ productName: 'Solid Oak Dining Table', description: 'Modern minimalist wooden dining table for home furniture.' });
      expect(table.bestMatch.htsCode).toStartWith('9403.60');
      expect(table.missingInputs).toEqual(['targetAge', 'material']);
      // CPSC の一覧に無い電池では、年齢だけを聞く（12 歳以下向けなら CPSIA の CPC と eFiling が要る。audit fork B #5）
      const battery = await predictHtsCode({ productName: 'Rechargeable Power Bank', description: 'Portable lithium-ion battery pack with USB cable.' });
      expect(battery.missingInputs).toEqual(['targetAge']);
      expect((await predictHtsCode({ productName: 'Rechargeable Power Bank', targetAge: 'adult' })).missingInputs).toBeUndefined();
    });

    it('returns the cosmetic and food classes with their FDA flags', async () => {
      const cream = await predictHtsCode({ productName: 'Moisturizing Face Cream and Serum', description: 'Organic skincare lotion and beauty cosmetic cream.' });
      expect(cream.detectedSubheading).toBe('3304.99');
      expect(cream.bestMatch.fda?.fdFlag).toBe('FD2');
      expect(cream.bestMatch.fda?.possiblePrograms).toContain('COS');
      expect(cream.bestMatch.fda?.requiredActions?.some((a) => a.includes('MoCRA'))).toBe(true);

      const tea = await predictHtsCode({ productName: 'Matcha Green Tea Powder', description: 'Powdered green tea for beverage.' });
      expect(tea.bestMatch.htsCode).toStartWith('0902');
      expect(tea.bestMatch.fda?.fdFlag).toBe('FD4');
      expect(tea.bestMatch.fda?.priorNoticeRequired).toBe(true);
    });

    it('reads Japanese product text, and does not query the English ruling index for it', async () => {
      crossFixture.asked = [];
      const res = await predictHtsCode({ productName: '陶器のマグカップ', description: '食器' });
      expect(res.detectedSubheading).toBe('6912.00');
      expect('reader' in res.evidence.model).toBe(false);
      expect(res.evidence.crossStatus).toBe('no_rulings');
      expect(crossFixture.asked).toEqual([]);
      expect(model.calls[0]).toMatchObject({ name: '陶器のマグカップ', description: '食器' });
      await expect(predictHtsCode({ productName: '   ' })).rejects.toBeInstanceOf(TradeInputError);
    });

    it('still gives the same answer when the ruling database is unreachable (rulings are evidence, not part of the prediction)', async () => {
      crossFixture.fail = new Error('判例の索引を読めません（disk I/O error）');
      try {
        const res = await predictHtsCode({ productName: 'Ceramic Coffee Mug', description: 'Stoneware coffee mug for kitchen use', material: 'ceramic' });
        expect(res.evidence.crossStatus).toBe('unavailable');
        expect(res.evidence.crossNote).toContain('disk I/O error'); // 理由も残す
        expect(res.evidence.rulings).toEqual([]);
        expect(res.evidence.otherRulings).toBeUndefined();
        expect(res.detectedSubheading).toBe('6912.00');
        expect(res.bestMatch.confidence).toBe('high');
        expect(res.candidates[0].sources).toEqual(['model']);
        // 総合判定も、推測のコードで先へ進む
        const compliance = await checkProductCompliance({ productName: 'Ceramic Coffee Mug', description: 'Stoneware coffee mug for kitchen use', material: 'ceramic', foodContact: true });
        expect(compliance.overallStatus).not.toBe('needs_more_info');
        expect(compliance.fda?.fdFlag).toBe('FD1');
      } finally {
        crossFixture.fail = undefined;
      }
    });

    it('shows the rulings that cite another subheading separately, without changing the answer', async () => {
      // モデルは玩具と答え、判例（"ceramic coffee mug"）は 6912 を挙げている
      setHtsModelForTest(fakeHtsModel([[/./, modelAnswer(['9503000073'])]]));
      const res = await predictHtsCode({ productName: 'Ceramic Coffee Mug', description: 'Stoneware coffee mug for kitchen use', material: 'ceramic' });
      expect(res.bestMatch.htsCode).toBe('9503.00.00.73');
      expect(res.evidence.rulings).toEqual([]);
      expect(res.evidence.otherRulings?.length).toBeGreaterThan(0);
      expect(res.evidence.otherRulings?.length).toBeLessThanOrEqual(3);
      expect(res.evidence.otherRulings?.some((r) => r.tariffs.some((t) => t.startsWith('6912')))).toBe(true);
      expect(res.evidence.otherRulings?.every((r) => r.url.startsWith('https://rulings.cbp.gov/ruling/') && !r.tariffs.some((t) => t.startsWith('950300')))).toBe(true);
      expect(res.candidates[0].sources).toEqual(['model']);
      expect(res.bestMatch.reason).toContain('0件が同じ6桁');
    });

    it('does not pass the words the description rules out ("Not ceramic, not a mug") to the model', async () => {
      expect(stripNegations('Round coaster. Not textile, not tin foil, not ceramic. Without battery, non-toxic paint.')).not.toMatch(/textile|foil|ceramic|battery|toxic/);
      expect(stripNegations('Round coaster of PU leather, 8.8 cm')).toBe('Round coaster of PU leather, 8.8 cm');
      await predictHtsCode({ productName: 'Wooden Building Blocks for Toddlers', description: 'Educational wooden toy blocks for children aged 3+. Not ceramic, not a mug, not a helmet.' });
      expect(model.calls[0].description).toBe('Educational wooden toy blocks for children aged 3+.');
      // 否定の語を外しても、残りの文はそのまま渡る
      await predictHtsCode({ productName: 'Round Coaster', description: 'Round coaster of PU leather. Not textile, not tin foil. Diameter 8.8 cm, with a mug print.' });
      expect(model.calls[1].description).toBe('Round coaster of PU leather. Diameter 8.8 cm, with a mug print.');
    });

    it('puts the explicit material first in the ruling queries ("plastic coaster" reaches 3924.10 rulings that "coaster" alone does not show)', async () => {
      expect(crossQueriesFor('PU Leather Coaster', 'plastic').slice(0, 2)).toEqual(['plastic leather coaster', 'plastic coaster']);
      expect(crossQueriesFor('PU Leather Coaster')[0]).toBe('pu leather coaster');
      expect(crossQueriesFor('Wooden Building Blocks for Toddlers', 'wood')).toContain('wood building blocks');
      // 実際に判例の索引を引く照会語にも反映される
      crossFixture.asked = [];
      await predictHtsCode({ productName: 'Ceramic Coffee Mug', description: 'Coffee mug', material: 'plastic' });
      expect(crossFixture.asked[0]).toBe('plastic coffee mug');
    });

    it('asks for the material when the answer is not high-confidence and none was given, and not otherwise', async () => {
      const unsure = await predictHtsCode({ productName: 'Aerodynamic Bicycle Helmet', description: 'Protective adult cycling helmet.' });
      expect(unsure.bestMatch.confidence).not.toBe('high');
      expect(unsure.missingInputs).toContain('material');
      expect(unsure.clarifyingQuestions?.some((q) => q.includes('material に指定'))).toBe(true);
      const given = await predictHtsCode({ productName: 'Aerodynamic Bicycle Helmet', description: 'Protective adult cycling helmet.', material: 'plastic' });
      expect(given.clarifyingQuestions?.some((q) => q.includes('material に指定'))).toBe(false);
      const sure = await predictHtsCode({ productName: 'Ceramic Coffee Mug', description: 'Stoneware coffee mug for kitchen use', targetAge: 'adult', foodContact: true });
      expect(sure.bestMatch.confidence).toBe('high');
      expect(sure.clarifyingQuestions?.some((q) => q.includes('material に指定')) ?? false).toBe(false);
    });

    it('labels a doubtful answer low and carries the model’s question', async () => {
      const res = await predictHtsCode({ productName: 'Quantum Widget Model X', description: 'A completely novel gadget with no established classification.' });
      expect(res.bestMatch.confidence).toBe('low');
      expect(res.evidence.crossStatus).toBe('no_rulings');
      expect(res.missingInputs).toContain('classificationDetail');
    });
  });

  describe('verifyHtsCode', () => {
    it('confirms a 10-digit line and returns the inherited duty rate with its official position', async () => {
      const res = await verifyHtsCode({ hsCode: '6912.00.35.10', productDescription: 'Ceramic mug' });
      expect(res.verified).toBe(true);
      expect(res.matchLevel).toBe('exact');
      expect(res.generalRate).toBe('9.8%'); // 親の 6912.00.35 から継承（見出しの率ではない）
      expect(res.path?.[0]).toContain('Ceramic tableware');
      expect(res.inputCompleteness).toBe('complete');
    });

    it('asks for the 10-digit subdivision when an 8-digit line has finer lines', async () => {
      const res = await verifyHtsCode({ hsCode: '6912.00.48', productDescription: 'Ceramic mug' });
      expect(res.verified).toBe(true);
      expect(res.inputCompleteness).toBe('partial');
      expect(res.missingInputs).toContain('codeSubdivision');
      expect(res.nearbyCandidates.length).toBeGreaterThan(0);
    });

    it('marks a code with only a matching 6-digit prefix as category-level, with nearby declarable lines', async () => {
      const res = await verifyHtsCode({ hsCode: '6912.00.9999', productDescription: 'Ceramic mug' });
      expect(res.verified).toBe(false);
      expect(res.matchLevel).toBe('6-digit-category');
      expect(res.nearbyCandidates.every((c) => c.code.startsWith('6912.00'))).toBe(true);
    });

    it('reports a code that is not in the tariff', async () => {
      const res = await verifyHtsCode({ hsCode: '1234.56.7890', productDescription: 'Imaginary thing' });
      expect(res.matchLevel).toBe('unmatched');
      expect(res.missingInputs).toContain('validCode');
    });
  });

  describe('verifyHsCode', () => {
    /** EU の小包の表の代わり（prefix の下の行。無ければ空の答え）。6912.00.23 は 10 桁が 2 行、6912.00.29 は 1 行 */
    const EU_ROWS: Record<string, string> = {
      '6912002310': 'CERAMIC PRODUCTS > Ceramic tableware > Other > Stoneware > Mugs',
      '6912002390': 'CERAMIC PRODUCTS > Ceramic tableware > Other > Stoneware > Other',
      '6912002990': 'CERAMIC PRODUCTS > Ceramic tableware > Other > Other',
    };
    const euRows = (req: HtsModelRequest): HtsModelResponse => {
      const codes = Object.keys(EU_ROWS).filter((c) => c.startsWith(req.prefix ?? ''));
      if (codes.length === 0) return { codes: [], scores: [], htsRelease: 'XI-20261216', tariff: 'eu' };
      const answer = modelAnswer(codes, { tariff: 'eu' });
      answer.hsCode = { code: codes[0], description: EU_ROWS[codes[0]] };
      answer.alternates = answer.alternates.map((a) => ({ ...a, description: EU_ROWS[a.code] }));
      return answer;
    };
    let pack: FakeHtsModel;
    beforeEach(() => {
      pack = fakeHtsModel([[/./, euRows]]);
      setHtsModelForTest(pack);
    });

    it('an EU TARIC code that the pack has is exact, with the description, the table version and the source of the pack', async () => {
      const res = await verifyHsCode({ hsCode: '6912 00 29 90', productDescription: 'Stoneware coffee mug', tariff: 'eu' });
      expect(res).toMatchObject({
        tariff: 'eu',
        hsCode: '6912 00 29 90',
        verified: true,
        matchLevel: 'exact',
        sixDigit: '6912.00',
        description: EU_ROWS['6912002990'],
        tableVersion: 'XI-20261216',
        source: 'zeiban-eu-pack',
        inputCompleteness: 'complete',
        nearbyCandidates: [],
      });
      // 税率と公式の階層は米国だけ
      for (const key of ['generalRate', 'otherRate', 'specialRate', 'path']) expect(key in res, key).toBe(false);
      expect(res.disclaimer).toContain('Open Government Licence v3.0');
      expect(pack.calls).toEqual([{ name: 'Stoneware coffee mug', tariff: 'eu', prefix: '6912002990' }]);
    });

    it('an EU CN code with finer TARIC lines is exact, lists them, and asks for the ten digits', async () => {
      const res = await verifyHsCode({ hsCode: '6912.00.23', productDescription: 'Stoneware coffee mug', tariff: 'eu' });
      expect(res).toMatchObject({ verified: true, matchLevel: 'exact', inputCompleteness: 'partial', missingInputs: ['codeSubdivision'] });
      // 8 桁の説明は、下の行に共通の道筋
      expect(res.description).toBe('CERAMIC PRODUCTS > Ceramic tableware > Other > Stoneware');
      expect(res.nearbyCandidates).toEqual([
        { code: '6912002310', description: EU_ROWS['6912002310'] },
        { code: '6912002390', description: EU_ROWS['6912002390'] },
      ]);
      expect(res.clarifyingQuestions?.[0]).toContain('TARIC');
      // 下の 10 桁が 1 行だけなら、確定している
      const one = await verifyHsCode({ hsCode: '69120029', productDescription: 'Stoneware coffee mug', tariff: 'eu' });
      expect(one).toMatchObject({ matchLevel: 'exact', inputCompleteness: 'complete', description: EU_ROWS['6912002990'] });
    });

    it('an unknown EU code falls back to its six digits, and is unmatched when those are unknown too', async () => {
      const six = await verifyHsCode({ hsCode: '6912009999', productDescription: 'Stoneware coffee mug', tariff: 'eu' });
      expect(six).toMatchObject({ verified: false, matchLevel: '6-digit-category', sixDigit: '6912.00', tableVersion: 'XI-20261216', missingInputs: ['codeSubdivision'] });
      expect(six.nearbyCandidates.map((c) => c.code)).toEqual(['6912002310', '6912002390', '6912002990']);
      expect(pack.calls.map((c) => c.prefix)).toEqual(['6912009999', '691200']);
      const none = await verifyHsCode({ hsCode: '9999999999', productDescription: 'Imaginary thing', tariff: 'eu' });
      expect(none).toMatchObject({ verified: false, matchLevel: 'unmatched', missingInputs: ['validCode'], nearbyCandidates: [] });
      expect(none.clarifyingQuestions?.[0]).toContain('tariff: "eu"');
    });

    it('a US verification answers in the new field names (hsCode, sixDigit, description, path, nearbyCandidates[].code)', async () => {
      const res = await verifyHsCode({ hsCode: '6912.00.35.10', productDescription: 'Ceramic mug' });
      expect(res).toMatchObject({ tariff: 'us', hsCode: '6912.00.35.10', sixDigit: '6912.00', source: 'usitc-hts', generalRate: '9.8%', verified: true });
      expect(res.description).toBeTruthy();
      expect(res.path?.[0]).toContain('Ceramic tableware');
      for (const old of ['htsCode', 'officialDescription', 'officialPath', 'tableVersion']) expect(old in res, old).toBe(false);
      const sub = await verifyHsCode({ hsCode: '6912.00.48', productDescription: 'Ceramic mug', tariff: 'us' });
      expect(sub.nearbyCandidates[0].code).toStartWith('6912.00.48');
      expect(sub.missingInputs).toContain('codeSubdivision');
      expect(pack.calls).toHaveLength(0); // 米国の照合は、モデルを使わない
    });

    it('an EU verification whose pack cannot be prepared fails, instead of reporting the code as unknown', async () => {
      setHtsModelForTest(() => {
        throw new Error('関税分類モデル（EU の小包）を用意できませんでした（HTTP 503）');
      });
      const err = await verifyHsCode({ hsCode: '6912002990', productDescription: 'mug', tariff: 'eu' }).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(TradeInputError);
      expect(err.message).toContain('EU の小包');
    });

    it('an EU verification reports a code as unknown only on an empty answer: another error of the model fails instead', async () => {
      setHtsModelForTest(() => {
        throw new HtsModelInputError('不明な属性値: material=gold');
      });
      const err = await verifyHsCode({ hsCode: '6912002990', productDescription: 'mug', tariff: 'eu' }).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toContain('不明な属性値: material=gold');
    });

    it('verification with tariff both, or an EU code of 7 digits, is an input error', async () => {
      const both = await verifyHsCode({ hsCode: '6912002990', productDescription: 'mug', tariff: 'both' as 'eu' }).catch((e) => e);
      expect(both).toBeInstanceOf(TradeInputError);
      const seven = await verifyHsCode({ hsCode: '6912002', productDescription: 'mug', tariff: 'eu' }).catch((e) => e);
      expect(seven).toBeInstanceOf(TradeInputError);
      expect(seven.message).toContain('6・8・10 桁');
      expect(pack.calls).toHaveLength(0);
    });
  });

  describe('checkProductCompliance', () => {
    it('classifies a toy from its name when no HTS code is given, and requires CPSC CCC and eFiling', async () => {
      const res = await checkProductCompliance({
        productName: 'Wooden Building Blocks for Toddlers',
        description: 'Educational wooden puzzle block toy for children aged 3+. Non-toxic paint.',
        targetAge: 'child',
        material: 'wood',
      });
      expect(res.product.htsCode).toBe('9503.00.00.73');
      expect(res.product.detectedCategory).toContain('Tricycles, scooters');
      expect(res.htsPrediction?.bestMatch.confidence).toBe('high');
      expect(res.htsVerification?.verified).toBe(true);
      expect(res.overallStatus).toBe('action_required');
      expect(res.cpsc?.certificateType).toBe('CCC');
      expect(res.cpsc?.eFilingRequired).toBe(true);
      expect(res.cpsc?.applicableRegulations.some((r) => r.cfr.includes('16 CFR 1501'))).toBe(true);
      expect(res.actionPlan.some((a) => a.includes('CCC'))).toBe(true);
      expect(res.fda?.fdaRegulatedLikely).toBe(false);
    });

    it('does not infer the target age or material from the text (the caller passes what it knows)', async () => {
      const res = await checkProductCompliance({
        productName: 'Wooden Building Blocks for Toddlers',
        description: 'Educational wooden puzzle block toy for children aged 3+.',
      });
      expect(res.product.targetAge).toBe('unknown');
      expect(res.product.material).toBeUndefined();
      expect(res.missingInputs).toContain('targetAge');
    });

    it('re-runs the classification under the hsPrefix the caller chose, as the decision point question tells it to', async () => {
      const input = { productName: 'Quantum Widget Model X', description: 'A completely novel gadget with no established classification.' };
      const first = await checkProductCompliance(input);
      expect(first.clarifyingQuestions?.some((q) => q.includes('next を引数に重ねて再実行'))).toBe(true);
      await checkProductCompliance({ ...input, hsPrefix: '9405', attrs: { material: 'metal_base_other' }, skip: ['9403'] });
      expect(model.calls.at(-1)?.prefix).toBe('9405');
      expect(model.calls.at(-1)?.attrs).toEqual({ material: 'metal_base_other' });
      expect(model.calls.at(-1)?.skip).toEqual(['9403']);
    });

    it('classifies a mug as tableware (not as food) and carries the FDA food-contact question', async () => {
      const res = await checkProductCompliance({ productName: 'Ceramic Coffee Mug', description: 'Stoneware coffee mug for kitchen use', targetAge: 'adult', material: 'ceramic' });
      expect(res.product.htsCode).toStartWith('6912');
      expect(res.fda?.fdFlag).toBe('FD1');
      expect(res.missingInputs).toEqual(['foodContact']); // CPSC の対象リストに無いので、カテゴリは聞かない
      expect(res.overallStatus).not.toBe('needs_more_info');
    });

    it('reports complete input when the caller gave everything the CPSC and FDA checks need', async () => {
      const res = await checkProductCompliance({ productName: 'Ceramic Coffee Mug', description: 'Stoneware coffee mug for kitchen use', targetAge: 'adult', material: 'ceramic', foodContact: true });
      expect(res.inputCompleteness).toBe('complete');
      expect(res.missingInputs).toBeUndefined();
      expect(res.clarifyingQuestions).toBeUndefined();
    });

    it('uses the explicit HTS code and evaluates it, and does not warn when it agrees with the predicted chapter', async () => {
      const res = await checkProductCompliance({
        htsCode: '6506103045',
        productName: 'Aerodynamic Bicycle Helmet',
        description: 'Protective adult cycling helmet with adjustable chin strap.',
        targetAge: 'adult',
      });
      expect(res.product.htsCode).toBe('6506103045');
      expect(res.cpsc?.certificateType).toBe('GCC');
      expect(res.cpsc?.eFilingRequired).toBe(true);
      expect(res.overallStatus).toBe('action_required');
      expect(res.actionPlan.some((a) => a.includes('GCC'))).toBe(true);
      expect(res.actionPlan.some((a) => a.includes('【HTSコード乖離注意】'))).toBe(false);
    });

    it('warns when the given HTS code is in a different chapter from the one predicted for the product', async () => {
      const res = await checkProductCompliance({
        productName: 'Wooden Building Blocks for Toddlers',
        description: 'Solid natural wood building blocks for 3-year-olds',
        material: 'wood',
        targetAge: 'child',
        htsCode: '8504.40.9580', // Chapter 85 (power supplies) is unrelated to a toy
      });
      expect(res.actionPlan[0]).toContain('【HTSコード乖離注意】');
      expect(res.impactExplanation).toContain('8504.40.9580');
      expect(res.impactExplanation).toContain('Chapter 85');
      expect(res.impactExplanation).toContain('Chapter 95');
    });

    it('flags FDA regulation for cosmetics and food', async () => {
      const cream = await checkProductCompliance({ productName: 'Moisturizing Face Cream and Serum', description: 'Organic skincare lotion and beauty cosmetic cream.' });
      expect(cream.fda?.fdaRegulatedLikely).toBe(true);
      expect(cream.fda?.possiblePrograms).toContain('COS');
      expect(cream.actionPlan.some((a) => a.includes('MoCRA'))).toBe(true);
      const tea = await checkProductCompliance({ productName: 'Japanese Green Tea', description: 'Sencha loose leaf green tea', htsCode: '0902.10.10.50' });
      expect(tea.fda?.fdFlag).toBe('FD4');
      expect(tea.fda?.priorNoticeMayApply).toBe(true);
      expect(tea.actionPlan.some((a) => a.includes('Prior Notice'))).toBe(true);
    });

    it('does not require a CPSC certificate for general adult furniture', async () => {
      const res = await checkProductCompliance({ productName: 'Solid Oak Dining Table', description: 'Modern minimalist wooden dining table for home furniture.', targetAge: 'adult', material: 'wood' });
      expect(res.product.htsCode).toStartWith('9403.60');
      expect(res.cpsc?.certificateRequired).not.toBe(true);
      expect(res.cpsc?.eFilingRequired).toBe(false);
      expect(res.fda?.fdaRegulatedLikely).toBe(false);
    });

    it('adds the hazmat note for lithium-ion batteries and the Reese’s Law note for button cells', async () => {
      const lithium = await checkProductCompliance({
        productName: 'Rechargeable Power Bank',
        description: 'Portable lithium-ion battery pack with USB cable.',
        targetAge: 'adult',
        hasBattery: true,
        batteryType: 'other',
      });
      expect(lithium.product.htsCode).toBe('8507.60.00.10');
      expect(lithium.actionPlan.some((a) => a.includes('UN3480') || a.includes('PHMSA'))).toBe(true);
      const button = await checkProductCompliance({
        productName: 'Rechargeable Power Bank',
        description: 'Portable lithium-ion battery pack with USB cable.',
        targetAge: 'adult',
        hasBattery: true,
        batteryType: 'button_coin',
      });
      expect(button.actionPlan.some((a) => a.includes('16 CFR 1263'))).toBe(true);
      expect(button.actionPlan.some((a) => a.includes('UN3480'))).toBe(false);
    });

    it('adds the Reese’s Law note for button_coin without hasBattery, and rejects hasBattery: false with button_coin before any scrape or prediction', async () => {
      const alone = await checkProductCompliance({
        productName: 'Rechargeable Power Bank',
        description: 'Portable lithium-ion battery pack with USB cable.',
        targetAge: 'adult',
        batteryType: 'button_coin',
      });
      expect(alone.actionPlan.some((a) => a.includes('16 CFR 1263'))).toBe(true);
      // url だけなら、読めなくても「情報不足」の答えが返るだけ。矛盾は先に止まる
      await expect(checkProductCompliance({ url: 'http://127.0.0.1:1/product', hasBattery: false, batteryType: 'button_coin' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    });

    it('does not proceed with a default code when the classification is not settled: it returns the candidates and the question instead', async () => {
      const res = await checkProductCompliance({ productName: 'Quantum Widget Model X', description: 'A completely novel gadget with no established classification.' });
      expect(res.overallStatus).toBe('needs_more_info');
      expect(res.htsVerification).toBeUndefined();
      expect(res.product.htsCode).toBeUndefined();
      expect(res.htsPrediction?.bestMatch.confidence).toBe('low');
      expect(res.clarifyingQuestions?.length).toBeGreaterThan(0);
    });

    it('classifies a Japanese product text without asking for a translation', async () => {
      const res = await checkProductCompliance({ productName: '陶器のマグカップ', description: '食器として使う陶器のマグカップ', foodContact: true });
      expect(res.overallStatus).not.toBe('needs_more_info');
      expect(res.product.htsCode).toBe('6912.00.44.00');
      expect(res.fda?.fdFlag).toBe('FD1');
    });

    it('fails with the reason when the model cannot be used, instead of asking the user for product details (audit fork B #4)', async () => {
      setHtsModelForTest(() => {
        throw new Error('関税分類モデルを用意できませんでした（HTTP 503）');
      });
      // サーバー側の失敗なので、利用者に商品の情報を聞く needs_more_info にしない（既定のコードでも進めない）
      await expect(within(checkProductCompliance({ productName: 'PU Leather Coaster', description: 'Round coaster of PU leather, 8.8 cm' }), 3000)).rejects.toThrow('関税分類モデルを用意できませんでした');
      // htsCode を渡していれば、推測は章の食い違いを調べるためだけなので、判定を続ける
      const given = await checkProductCompliance({ productName: 'Ceramic Coffee Mug', htsCode: '6912.00.44.00', foodContact: true });
      expect(given.overallStatus).not.toBe('needs_more_info');
      expect(given.htsPrediction).toBeUndefined();
    });

    it('treats a whitespace-only htsCode as absent and keeps the prediction questions (audit fork B #3)', async () => {
      // 確度 medium の推測は、素材を聞く
      setHtsModelForTest(fakeHtsModel([[/mug/i, modelAnswer(['6912004400', '6912004500'], { six: 0.7 })]]));
      const omitted = await checkProductCompliance({ productName: 'Coffee mug', targetAge: 'adult', foodContact: true });
      const blank = await checkProductCompliance({ productName: 'Coffee mug', targetAge: 'adult', foodContact: true, htsCode: ' ' });
      expect(omitted.missingInputs).toContain('material');
      expect(blank.missingInputs).toEqual(omitted.missingInputs);
      expect(blank.clarifyingQuestions).toEqual(omitted.clarifyingQuestions);
    });

    it('asks for the product name when there is nothing to classify', async () => {
      const res = await checkProductCompliance({});
      expect(res.overallStatus).toBe('needs_more_info');
      expect(res.clarifyingQuestions).toEqual(['商品名または商品説明を教えてください。']);
    });

    it('still runs the checks on an explicit HTS code when the product text is not English', async () => {
      const res = await checkProductCompliance({ productName: '陶器のマグカップ', htsCode: '6912.00.44.00', foodContact: true });
      expect(res.overallStatus).not.toBe('needs_more_info');
      expect(res.htsVerification?.verified).toBe(true);
      expect(res.fda?.fdFlag).toBe('FD1');
    });

    it('ignores GCC arguments: no gcc field and no sku or brand on product', async () => {
      const res = await checkProductCompliance({
        productName: 'Adult Bicycle Helmet', htsCode: '6506.10.60.45', targetAge: 'adult',
        generateGcc: true, sku: 'HLM-001', certifier: { name: 'Acme Imports LLC' },
      } as never);
      expect(res).not.toHaveProperty('gcc');
      expect(res.product).not.toHaveProperty('sku');
      expect(res.product).not.toHaveProperty('brand');
    });

    it('reports the predicted category as detectedCategory even when the given code is another heading (as in v4.1)', async () => {
      const res = await checkProductCompliance({ productName: 'Ceramic Coffee Mug', description: 'Stoneware coffee mug for kitchen use', htsCode: '9503.00.00.73' });
      expect(res.product.detectedCategory).toBe(res.htsPrediction?.category);
      expect(res.product.detectedCategory).toContain('Ceramic');
    });

    describe('tariff: eu・both（EU の番号の推測と、EUDR の対象か）', () => {
      const BOARD = { productName: 'Wooden Cutting Board', description: 'Acacia wood cutting board', material: 'wood' };
      const useEu = (eu: ReturnType<typeof euAnswer>, us = modelAnswer(['6912004400'])) => {
        const fake = fakeHtsModel([[/./, byTariff(us, eu)]]);
        setHtsModelForTest(fake);
        return fake;
      };

      it('既定（us）は EU を推測せず、EU の欄も出さない', async () => {
        const fake = useEu(euAnswer(['4419119000']));
        for (const tariff of [undefined, 'us'] as const) {
          const res = await checkProductCompliance({ ...BOARD, tariff });
          expect(res).not.toHaveProperty('eudr');
          expect(res.product).not.toHaveProperty('cnCode');
          expect(res.fda).toBeDefined();
        }
        expect(fake.calls.map((c) => c.tariff)).toEqual(['us', 'us']);
      });

      it('eu: 米国の判定をせず、CN と EUDR の答えと質問を返す', async () => {
        const fake = useEu(euAnswer(['4419119000', '4419900000']));
        const res = await checkProductCompliance({ ...BOARD, tariff: 'eu' });
        expect(fake.calls.map((c) => c.tariff)).toEqual(['eu']);
        expect(res.product).toMatchObject({ cnCode: '44191190' });
        expect(res.product).not.toHaveProperty('htsCode');
        for (const key of ['htsVerification', 'fda', 'cpsc']) expect(res).not.toHaveProperty(key);
        expect(res.htsPrediction?.eu?.taricCode).toBe('4419119000');
        expect(res.eudr).toMatchObject({ status: 'needs_confirmation', cnCode: '44191190', missingInputs: ['usesCommodity', 'exclusion'] });
        expect(res.overallStatus).toBe('potential_action_required');
        expect(res.missingInputs).toEqual(['usesCommodity', 'exclusion']);
        expect(res.clarifyingQuestions).toEqual(res.eudr!.clarifyingQuestions);
        // 答えの渡し方（常時載るこのツールには引数を足していない）
        expect(res.actionPlan.join('')).toContain('check_regulations（agencies: ["eudr"]、cnCode: "44191190"）');
        expect(res.summary).toContain('EUDR');
        // 米国の案内を混ぜない
        expect(JSON.stringify([res.summary, res.actionPlan, res.impactExplanation, res.disclaimer])).not.toMatch(/CPSC|FDA|USITC|米国/);
      });

      it('eu: 対象なら action_required、附属書 I に無ければ likely_exempt', async () => {
        useEu(euAnswer(['0901210000']));
        const coffee = await checkProductCompliance({ productName: 'Roasted coffee beans', tariff: 'eu' });
        expect(coffee).toMatchObject({ overallStatus: 'action_required', eudr: { status: 'in_scope' } });
        expect(coffee.actionPlan.join('')).toContain('デューデリジェンス申告書');
        useEu(euAnswer(['6912002990', '6912002390']));
        const mug = await checkProductCompliance({ productName: 'Ceramic Coffee Mug', material: 'ceramic', tariff: 'eu' });
        expect(mug).toMatchObject({ overallStatus: 'likely_exempt', eudr: { status: 'not_listed' } });
        expect(mug.actionPlan.length).toBeGreaterThan(0);
      });

      it('推測が確かでなく、1 位は附属書 I に無いが候補は載っているとき、対象外と言い切らない', async () => {
        useEu(euAnswer(['3924100019', '4419119000', '4419900000'], { six: 0.6 }));
        const res = await checkProductCompliance({ ...BOARD, tariff: 'eu' });
        // 欄だけを読む人にも、対象外と読ませない
        expect(res.eudr).toMatchObject({ status: 'needs_confirmation', missingInputs: ['cnCode'] });
        expect(res.overallStatus).toBe('potential_action_required');
        expect(res.missingInputs).toContain('classificationDetail');
        expect(res.clarifyingQuestions!.join('')).toContain('4419 11 90');
        expect(res.impactExplanation).not.toContain('対象ではありません');
        expect(res.eudr!.impactExplanation).not.toContain('対象ではありません');
        // 確度が high なら、下の候補では迷わない
        useEu(euAnswer(['3924100019', '4419119000'], { six: 0.97 }));
        expect((await checkProductCompliance({ ...BOARD, tariff: 'eu' })).overallStatus).toBe('likely_exempt');
      });

      it('8 桁で対象が分かれる 6 桁（9401 91・4012 90・2916 19）では、確度が high でも、対象外と言い切らない', async () => {
        // 確度は 6 桁までのもので、8 桁がどちらかは表さない。候補に対象の行が無くても同じ（2916 19）
        for (const [codes, row] of [[['9401911000', '9401919000'], '9401 91 90'], [['4012902000'], '4012 90 30'], [['2916199500'], '2916 19 10']] as const) {
          useEu(euAnswer([...codes], { six: 0.97 }));
          for (const tariff of ['eu', 'both'] as const) {
            const res = await checkProductCompliance({ ...BOARD, targetAge: 'adult', tariff });
            expect(res.eudr?.status, row).toBe('needs_confirmation');
            expect(res.clarifyingQuestions!.join(''), row).toContain(row);
            expect(res.overallStatus, row).not.toBe('likely_exempt');
          }
        }
      });

      it('eu: 確度が low なら、判定せずに質問で止める', async () => {
        useEu(euAnswer(['4419119000', '3924100019'], { six: 0.3 }));
        const res = await checkProductCompliance({ ...BOARD, tariff: 'eu' });
        expect(res.overallStatus).toBe('needs_more_info');
        expect(res).not.toHaveProperty('eudr');
        expect(res.htsPrediction?.eu?.confidence).toBe('low');
        expect(res.clarifyingQuestions!.length).toBeGreaterThan(0);
        expect(res.impactExplanation).not.toMatch(/CPSC|FDA/);
      });

      it('eu に htsCode（米国のコード）を渡すと、推測の前に断り、番号を渡す先を言う', async () => {
        const fake = useEu(euAnswer(['4419119000']));
        await expect(checkProductCompliance({ ...BOARD, tariff: 'eu', htsCode: '4419.11.0000' })).rejects.toThrow(/htsCode は米国のコード.*check_regulations.*cnCode/);
        expect(fake.calls).toEqual([]);
      });

      it('both: 米国の答えは us のときと同じで、EUDR を足す', async () => {
        useEu(euAnswer(['4419119000']), modelAnswer(['9503000073']));
        const toy = { productName: 'Wooden Building Blocks', material: 'wood', targetAge: 'child' as const };
        const us = await checkProductCompliance(toy);
        const both = await checkProductCompliance({ ...toy, tariff: 'both' });
        for (const key of ['htsVerification', 'fda', 'cpsc'] as const) expect(both[key], key).toEqual(us[key]);
        expect(both.product).toEqual({ ...us.product, cnCode: '44191190' });
        expect(both.overallStatus).toBe('action_required');
        expect(both.actionPlan.slice(0, us.actionPlan.length)).toEqual(us.actionPlan);
        expect(both.eudr?.status).toBe('needs_confirmation');
        expect(both.summary).toStartWith(us.summary);
        expect(both.summary).toContain('EUDR');
        expect(both.missingInputs).toContain('usesCommodity');
      });

      it('both: 米国は手続きなしでも、EUDR の答えで全体の状態が上がる', async () => {
        const shirt = { productName: 'Adult Polyester T-Shirt', targetAge: 'adult' as const, material: '100% polyester', htsCode: '6109.90.10.07' };
        useEu(euAnswer(['6109902000']), modelAnswer(['6109901007']));
        expect((await checkProductCompliance({ ...shirt, tariff: 'both' })).overallStatus).toBe('likely_exempt');
        useEu(euAnswer(['4419119000']), modelAnswer(['6109901007']));
        expect((await checkProductCompliance({ ...shirt, tariff: 'both' })).overallStatus).toBe('potential_action_required');
        // EU の番号の確度が low なら、対象と出ても言い切らない
        useEu(euAnswer(['0901210000'], { six: 0.3 }), modelAnswer(['6109901007']));
        const unsure = await checkProductCompliance({ ...shirt, htsCode: undefined, tariff: 'both' });
        expect(unsure.eudr?.status).toBe('needs_confirmation');
        expect(unsure.overallStatus).toBe('potential_action_required');
        expect(unsure.missingInputs).toContain('classificationDetail');
      });

      it('both: 渡された htsCode があれば、推測でなく、その共通の 6 桁で EUDR を判定する', async () => {
        useEu(euAnswer(['6912002990']), modelAnswer(['4419909140']));
        const board = await checkProductCompliance({ ...BOARD, targetAge: 'adult', htsCode: '4419.90.9140', tariff: 'both' });
        expect(board.eudr).toMatchObject({ status: 'needs_confirmation', cnCode: '441990', missingInputs: ['usesCommodity', 'exclusion'] });
        expect(board.product.cnCode).toBe('441990');
        // 渡されたコードは対象の行に無いのに、説明からの推測は当たるとき: どちらかを確かめさせる
        useEu(euAnswer(['4419119000']), modelAnswer(['6912004400']));
        const mug = await checkProductCompliance({ ...BOARD, targetAge: 'adult', htsCode: '6912.00.44.00', tariff: 'both' });
        expect(mug.eudr?.status).toBe('needs_confirmation');
        expect(mug.clarifyingQuestions!.join('')).toContain('4419 11 90');
      });

      it('both: 推測できなくても、htsCode の 6 桁で判定する。桁が足りなければ、EUDR を判定していないと知らせる', async () => {
        setHtsModelForTest(() => {
          throw new Error('model down');
        });
        const mug = { productName: 'Ceramic Coffee Mug', targetAge: 'adult' as const, tariff: 'both' as const };
        const six = await checkProductCompliance({ ...mug, htsCode: '6912.00.44.00' });
        expect(six.eudr).toMatchObject({ status: 'not_listed', cnCode: '691200' });
        expect(six.warnings).toBeUndefined();
        const res = await checkProductCompliance({ ...mug, htsCode: '69' });
        expect(res).not.toHaveProperty('eudr');
        expect(res.fda).toBeDefined();
        expect(res.warnings?.join('')).toContain('EUDR は判定していません');
        expect(res.overallStatus).not.toBe('likely_exempt');
      });
    });
  });

  describe('Practical CPSC & FDA regulatory rules (2016 Enforcement Discretion, Reese’s Law, Disclaim A/B, FCS)', () => {
    it('exempts adult apparel made solely of 16 CFR 1610.1(d)(2) fibers from GCC & eFiling (ACE Disclaim B / IUC 130.006)', async () => {
      const poly = await checkCpscCertificate({
        htsCode: '6109.90.10.07',
        targetAge: 'adult',
        material: '100% polyester',
      });
      expect(poly.certificateRequired).toBe(false);
      expect(poly.certificateType).toBe('none');
      expect(poly.eFilingRequired).toBe(false);
      expect(poly.disclaimerCodeHint).toContain('B');
      expect(poly.disclaimerCodeHint).toContain('130.006');
      expect(poly.testingExemption?.exempt).toBe(true);
      expect(poly.testingExemption?.citation).toBe('16 CFR 1610.1(d)(2)');
      expect(poly.testingExemption?.enforcementDiscretion).toBe(true);
    });

    it('exempts adult plain-surface apparel >= 2.6 oz/sq yd under 16 CFR 1610.1(d)(1) & Enforcement Discretion', async () => {
      const heavyCottonTee = await checkCpscCertificate({
        htsCode: '6109.10.00.12',
        targetAge: 'adult',
        material: '100% cotton',
        fabricSurface: 'plain',
        fabricWeightOzPerSqYd: 5.3,
      });
      expect(heavyCottonTee.certificateRequired).toBe(false);
      expect(heavyCottonTee.certificateType).toBe('none');
      expect(heavyCottonTee.eFilingRequired).toBe(false);
      expect(heavyCottonTee.disclaimerCodeHint).toContain('B');
      expect(heavyCottonTee.disclaimerCodeHint).toContain('130.006');
      expect(heavyCottonTee.testingExemption?.exempt).toBe(true);
      expect(heavyCottonTee.testingExemption?.citation).toBe('16 CFR 1610.1(d)(1)');
      expect(heavyCottonTee.testingExemption?.enforcementDiscretion).toBe(true);
    });

    it('requires GCC and eFiling for non-exempt adult apparel (cotton-blend raised-fiber fleece or lightweight plain fabric < 2.6 oz/sq yd)', async () => {
      const raisedHoodie = await checkCpscCertificate({
        htsCode: '6110.20.20.79',
        targetAge: 'adult',
        material: '80% cotton 20% polyester',
        fabricSurface: 'raised',
        fabricWeightOzPerSqYd: 9.4,
      });
      expect(raisedHoodie.certificateRequired).toBe(true);
      expect(raisedHoodie.certificateType).toBe('GCC');
      expect(raisedHoodie.eFilingRequired).toBe(true);
      expect(raisedHoodie.testingExemption?.exempt).toBe(false);

      const sheerCotton = await checkCpscCertificate({
        htsCode: '6109.10.00.12',
        targetAge: 'adult',
        material: '95% polyester 5% spandex', // spandex disqualifies (d)(2), < 2.6 oz disqualifies (d)(1)
        fabricSurface: 'plain',
        fabricWeightOzPerSqYd: 2.1,
      });
      expect(sheerCotton.certificateRequired).toBe(true);
      expect(sheerCotton.certificateType).toBe('GCC');
      expect(sheerCotton.eFilingRequired).toBe(true);
      expect(sheerCotton.testingExemption?.exempt).toBe(false);
    });

    it('still requires CPC (CCC) and eFiling for children’s apparel even when fabric meets 16 CFR 1610.1(d)', async () => {
      const kidsPolyTee = await checkCpscCertificate({
        htsCode: '6109.90.10.47',
        targetAge: 'child',
        material: '100% polyester',
      });
      expect(kidsPolyTee.certificateRequired).toBe(true);
      expect(kidsPolyTee.certificateType).toBe('CCC');
      expect(kidsPolyTee.eFilingRequired).toBe(true);
      expect(kidsPolyTee.testingExemption?.exempt).toBe(true);
      expect(kidsPolyTee.testingExemption?.enforcementDiscretion).toBe(false);
    });

    describe('CPSC list categories and button cells (no age table)', () => {
      it('requires a GCC for adult items on children’s and mattress codes instead of Disclaim A (review probes for C3 and M13)', async () => {
        for (const [htsCode, material] of [['9403.50.90.80', 'wood'], ['9503.00.00.90', 'plastic'], ['9404.29.90.95', 'polyurethane foam']] as const) {
          const res = await checkCpscCertificate({ htsCode, targetAge: 'adult', material });
          expect(res.certificateRequired, htsCode).toBe(true);
          expect(res.certificateType, htsCode).toBe('GCC');
          expect(res.disclaimerCodeHint, htsCode).toBeUndefined();
        }
        const unknownAge = await checkCpscCertificate({ htsCode: '9503.00.00.90', targetAge: 'unknown', material: 'plastic' });
        expect(unknownAge.impactExplanation).not.toContain('Disclaim');
      });

      it('does not cite 16 CFR 1460 for drywall or a partial list for children’s furniture (C4, I7)', async () => {
        const drywall = await checkCpscCertificate({ htsCode: '6809.11.00.10', targetAge: 'adult', material: 'gypsum' });
        expect(JSON.stringify(drywall)).not.toContain('1460');
        expect(drywall.applicableRegulations.map((r) => r.cfr)).toContain('個別規格要確認');
        const crib = await checkCpscCertificate({ htsCode: '9403.50.90.41', targetAge: 'child', material: 'wood' });
        expect(crib.applicableRegulations.map((r) => r.cfr)).toContain('個別規格要確認');
      });

      it('cites infant sleep products as 16 CFR 1236 / 1218 / 1241', async () => {
        const res = await checkCpscCertificate({ htsCode: '9404.90.96.22', targetAge: 'child', material: 'polyester' });
        expect(res.applicableRegulations.map((r) => r.cfr)).toContain('16 CFR 1236 / 1218 / 1241');
      });

      it('cites the lighter standards 16 CFR 1210 / 1212 and does not ask an adult lighter’s material for lead or phthalates', async () => {
        const adult = await checkCpscCertificate({ htsCode: '9613.10.00.00', targetAge: 'adult' });
        expect(adult.certificateType).toBe('GCC');
        expect(adult.eFilingRequired).toBe(true);
        expect(adult.applicableRegulations.map((r) => r.cfr)).toContain('16 CFR 1210 / 16 CFR 1212');
        expect(adult.missingInputs).toBeUndefined();
        expect(adult.clarifyingQuestions).toBeUndefined();
        // 年齢が分からないときは、子供向けなら要る素材を聞く
        const unknownAge = await checkCpscCertificate({ htsCode: '9613.10.00.00', targetAge: 'unknown' });
        expect(unknownAge.missingInputs).toEqual(['targetAge', 'material']);
      });

      it('carries the five codes the January 2026 list wraps onto a second line (M13)', () => {
        expect(findCpscListCategory('6402.91.40.63')).toBe('Shoes');
        expect(findCpscListCategory('8506.80.00.10')).toBe('Button Cell & Coin Batteries');
        expect(findCpscListCategory('9401.80.20.01')).toBe('Child Chairs');
        expect(findCpscListCategory('9404.29.90.95')).toBe('Mattresses');
        expect(findCpscListCategory('9503.00.00.11')).toBe('Toys');
        expect(CPSC_HTS_LIST.reduce((n, c) => n + c.htsCodes.length, 0)).toBe(591);
      });

      it('does not offer Disclaim B for a near match (B is only for enforcement discretion)', async () => {
        for (const targetAge of ['adult', 'unknown'] as const) {
          const res = await checkCpscCertificate({ htsCode: '9403.60.80.40', targetAge, material: 'wood' });
          expect(res.certificateRequired, targetAge).toBe('unknown');
          expect(res.disclaimerCodeHint, targetAge).toBeUndefined();
          expect(res.nextActions.join(''), targetAge).not.toContain('A または B');
          expect(res.nextActions.join(''), targetAge).toContain('Disclaim A。Disclaimer には Intended Use Code も要ります');
        }
      });

      it('answers a child on a near code like a child on an unlisted code (CPC), keeping the near-code hint', async () => {
        const res = await checkCpscCertificate({ htsCode: '9403.60.80.40', targetAge: 'child', material: 'wood' });
        expect(res.certificateRequired).toBe(true);
        expect(res.certificateType).toBe('CCC');
        expect(res.eFilingRequired).toBe(true);
        expect(res.disclaimerCodeHint).toBeUndefined();
        expect(res.nextActions.join('')).toContain('"Other Children’s Furniture"');
        expect(res.nextActions.join('')).toContain('"9403608010"');
        expect(res.nextActions.join('')).not.toContain('Disclaim');
      });

      it('keeps 16 CFR 1263 for a child on a code that only shares six digits with a Toys code, and shows the § 1263.1(c) note', async () => {
        const res = await checkCpscCertificate({ htsCode: '8543.70.99.99', targetAge: 'child', hasBattery: true, batteryType: 'button_coin' });
        expect(res.certificateRequired).toBe(true);
        expect(res.certificateType).toBe('CCC');
        expect(res.applicableRegulations.some((r) => r.cfr.startsWith('16 CFR 1263'))).toBe(true);
        expect(res.nextActions.join('')).toContain('16 CFR 1263.1(c)');
        expect(res.disclaimerCodeHint).toBeUndefined();
      });

      const ADULT_TOY_NOTE = 'CPSC の一覧の玩具のコードです。ASTM F963（16 CFR 1250）は 14 歳未満の遊び道具、16 CFR 1501 は 3 歳未満向けの品の規則です。対象の年齢に合わせて、当たる規則を確かめてください。';

      it('does not list the toy rules as applying to an adult on a Toys code, and keeps them for a child or an unknown age', async () => {
        const adult = await checkCpscCertificate({ htsCode: '9503.00.00.90', targetAge: 'adult', material: 'plastic' });
        expect(adult.certificateRequired).toBe(true);
        expect(adult.certificateType).toBe('GCC');
        expect(adult.eFilingRequired).toBe(true);
        expect(adult.applicableRegulations.map((r) => r.cfr)).toContain('個別規格要確認');
        expect(adult.applicableRegulations.map((r) => r.cfr)).not.toContain('ASTM F963 / 16 CFR 1501');
        expect(adult.nextActions).toContain(ADULT_TOY_NOTE);
        const button = await checkCpscCertificate({ htsCode: '9503.00.00.90', targetAge: 'adult', material: 'plastic', hasBattery: true, batteryType: 'button_coin' });
        expect(button.applicableRegulations.map((r) => r.cfr)).not.toContain('ASTM F963 / 16 CFR 1501');
        expect(button.applicableRegulations.map((r) => r.cfr)).toContain('個別規格要確認');
        expect(button.nextActions).toContain(ADULT_TOY_NOTE);
        for (const targetAge of ['child', 'unknown'] as const) {
          const res = await checkCpscCertificate({ htsCode: '9503.00.00.90', targetAge, material: 'plastic' });
          expect(res.applicableRegulations.map((r) => r.cfr), targetAge).toContain('ASTM F963 / 16 CFR 1501');
          expect(res.nextActions, targetAge).not.toContain(ADULT_TOY_NOTE);
        }
      });

      it('applies 16 CFR 1263 to button cells, notes the § 1263.1(c) toy exemption for children under 14, and leaves other batteries out (M5)', async () => {
        const penlight = await checkCpscCertificate({ htsCode: '8513.10.20.00', targetAge: 'adult', hasBattery: true, batteryType: 'button_coin' });
        expect(penlight.certificateRequired).toBe(true);
        expect(penlight.applicableRegulations.some((r) => r.cfr.startsWith('16 CFR 1263'))).toBe(true);
        const teenToy = await checkCpscCertificate({ htsCode: '9503.00.00.90', targetAge: 'adult', material: 'plastic', hasBattery: true, batteryType: 'button_coin' });
        expect(teenToy.nextActions.join('')).toContain('16 CFR 1263.1(c)');
        expect(teenToy.nextActions.join('')).toContain('14 歳未満');
        const childToy = await checkCpscCertificate({ htsCode: '9503.00.00.73', targetAge: 'child', material: 'plastic', hasBattery: true, batteryType: 'button_coin' });
        expect(childToy.certificateType).toBe('CCC');
        expect(childToy.applicableRegulations.some((r) => r.cfr.startsWith('16 CFR 1263'))).toBe(false);
        const zincAir = await checkCpscCertificate({ htsCode: '8513.10.20.00', targetAge: 'adult', hasBattery: true, batteryType: 'other' });
        expect(zincAir.applicableRegulations.some((r) => r.cfr.startsWith('16 CFR 1263'))).toBe(false);
      });

      it('shows the § 1263.1(c) note for a button cell on a Toys code at an unknown age too', async () => {
        const res = await checkCpscCertificate({ htsCode: '9503.00.00.90', targetAge: 'unknown', hasBattery: true, batteryType: 'button_coin' });
        expect(res.applicableRegulations.some((r) => r.cfr.startsWith('16 CFR 1263'))).toBe(true);
        expect(res.nextActions.join('')).toContain('16 CFR 1263.1(c)');
        expect(res.nextActions.join('')).toContain('14 歳未満');
        const other = await checkCpscCertificate({ htsCode: '8513.10.20.00', targetAge: 'unknown', hasBattery: true, batteryType: 'button_coin' });
        expect(other.nextActions.join('')).not.toContain('16 CFR 1263.1(c)');
      });

      it('counts an explicit button_coin as a battery without hasBattery, and rejects it with hasBattery: false', async () => {
        const alone = await checkCpscCertificate({ htsCode: '8513.10.20.00', targetAge: 'adult', batteryType: 'button_coin' });
        expect(alone.applicableRegulations.some((r) => r.cfr.startsWith('16 CFR 1263'))).toBe(true);
        const other = await checkCpscCertificate({ htsCode: '8513.10.20.00', targetAge: 'adult', batteryType: 'other' });
        expect(other.applicableRegulations.some((r) => r.cfr.startsWith('16 CFR 1263'))).toBe(false);
        await expect(checkCpscCertificate({ htsCode: '8513.10.20.00', targetAge: 'adult', hasBattery: false, batteryType: 'button_coin' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      });
    });

    it('applies cross-cutting 16 CFR Part 1263 (Reese’s Law / ANSI UL 4200A) GCC + eFiling to button/coin-cell consumer products without overwriting HTS to 8506', async () => {
      const penlight = await checkProductCompliance({
        htsCode: '9405.42.84.40', // portable LED lamp / light stick in fixture chapter 9405
        productName: 'Official Concert LED Penlight',
        description: 'Handheld LED concert light stick powered by 3x LR44 button cell batteries',
        targetAge: 'adult',
        material: 'ABS plastic',
        hasBattery: true,
        batteryType: 'button_coin',
      });
      expect(penlight.product.htsCode).toBe('9405.42.84.40');
      expect(penlight.cpsc?.certificateRequired).toBe(true);
      expect(penlight.cpsc?.certificateType).toBe('GCC');
      expect(penlight.cpsc?.eFilingRequired).toBe(true);
      expect(penlight.cpsc?.applicableRegulations.some((r) => r.cfr.includes('16 CFR 1263'))).toBe(true);

      // Children's toy (9503, child) with button cell remains CCC under ASTM F963 (16 CFR 1263.1(c))
      const childToy = await checkCpscCertificate({
        htsCode: '9503.00.00.73',
        targetAge: 'child',
        material: 'plastic',
        hasBattery: true,
        batteryType: 'button_coin',
      });
      expect(childToy.certificateType).toBe('CCC');
      expect(childToy.eFilingRequired).toBe(true);
    });

    it('clarifies FDA FCS tableware is exempt from Prior Notice under 21 CFR 1.276(b)(5)(i)(A) while flagging dual FDA + CPSC CCC for children’s mugs', async () => {
      const adultMugFda = checkFdaRegulated({
        htsCode: '6912.00.44.00',
        foodContact: true,
      });
      expect(adultMugFda.fdFlag).toBe('FD1');
      expect(adultMugFda.priorNoticeMayApply).toBe(false);
      expect(adultMugFda.requiredActions?.[0]).toContain('21 CFR');
      expect(adultMugFda.requiredActions?.[0]).toContain('Prior Notice');
      // 条文の番号は (b)(5)(i)(A)（food contact substances は food に入らない）。(b)(5) だけでは (i)(B) の農薬も指す
      expect(adultMugFda.requiredActions?.[0]).toContain('21 CFR § 1.276(b)(5)(i)(A)');
      const mugPlan = await checkProductCompliance({ htsCode: '6912.00.44.00', productName: 'Stoneware Coffee Mug', targetAge: 'adult', material: 'ceramic', foodContact: true });
      expect(mugPlan.actionPlan.join('')).toContain('21 CFR § 1.276(b)(5)(i)(A)');

      const childMug = await checkProductCompliance({
        htsCode: '6912.00.44.00',
        productName: 'Kids Cartoon Ceramic Mug',
        description: 'Small stoneware drinking mug designed for children aged 4+',
        targetAge: 'child',
        material: 'ceramic',
        foodContact: true,
      });
      expect(childMug.fda?.fdaRegulatedLikely).toBe(true);
      expect(childMug.fda?.fdFlag).toBe('FD1');
      expect(childMug.cpsc?.certificateRequired).toBe(true);
      expect(childMug.cpsc?.certificateType).toBe('CCC');
      expect(childMug.cpsc?.eFilingRequired).toBe(true);
    });
  });

  describe('16 CFR 1610 for apparel (official text and HTS headings, no word lists)', () => {
    it('reads fiber content only in the "N% fiber" form', () => {
      expect(parseFiberContent('100% polyester')).toEqual([{ percent: 100, fiber: 'polyester' }]);
      expect(parseFiberContent('60% Wool, 40% Nylon')).toEqual([{ percent: 60, fiber: 'wool' }, { percent: 40, fiber: 'nylon' }]);
      expect(parseFiberContent('80% cotton 20% polyester')).toHaveLength(2);
      expect(parseFiberContent('60% wool / 40% nylon')).toHaveLength(2);
      for (const s of ['100% recycled polyester', 'polyester', 'ポリエステル100%', '50% cotton 40% polyester', '100% polyester (lining 100% cotton)', '']) {
        expect(parseFiberContent(s), s).toBeUndefined();
      }
    });

    it('does not exclude a cap sleeve blouse (review probe for I1): 1610.1(c) comes from the HTS heading, not from words', async () => {
      const blouse = await checkCpscCertificate({ htsCode: '6106.10.00.10', targetAge: 'adult', material: '100% cotton', fabricSurface: 'plain', fabricWeightOzPerSqYd: 2.0 });
      expect(blouse.certificateRequired).toBe(true);
      expect(blouse.certificateType).toBe('GCC');
      const withWords = await checkCpscCertificate({ htsCode: '6106.10.00.10', targetAge: 'adult', material: '100% cotton', fabricSurface: 'plain', fabricWeightOzPerSqYd: 2.0, description: "Women's cap sleeve knit blouse", productCategory: 'gloves' } as never);
      expect(withWords).toEqual(blouse);
    });

    it('explains the 16 CFR 1610.1(c) condition for hat, glove and footwear headings instead of deciding', async () => {
      for (const [htsCode, citation] of [['6505.00.80.90', '16 CFR 1610.1(c)(1)'], ['6116.10.17.40', '16 CFR 1610.1(c)(2)'], ['6402.99.31.65', '16 CFR 1610.1(c)(3)']] as const) {
        const res = await checkCpscCertificate({ htsCode, targetAge: 'adult' });
        expect(res.certificateRequired, htsCode).toBe('unknown');
        expect(res.missingInfo.join(''), htsCode).toContain(citation);
        expect(res.disclaimerCodeHint, htsCode).toBeUndefined();
      }
      expect(section1610cExclusionFor('6406.10.05.00')).toBeUndefined(); // 履物の部分品・ゲートル
      expect(section1610cExclusionFor('6506.10.60.45')?.citation).toBe('16 CFR 1610.1(c)(1)');
    });

    it('keeps bicycle helmets (CPSC list: Bicycle Helmets) on the GCC path although 6506 is a hat heading', async () => {
      const res = await checkCpscCertificate({ htsCode: '6506.10.60.45', targetAge: 'adult' });
      expect(res.certificateRequired).toBe(true);
      expect(res.certificateType).toBe('GCC');
    });

    it('asks for the age on a babies’ garment heading (6111, 6209) with targetAge: adult, with no Disclaim B and no exemption (N3)', async () => {
      for (const htsCode of ['6111.30.50.50', '6209.30.30.40', '6111.20.10.00']) {
        for (const extra of [{}, { hasBattery: true, batteryType: 'button_coin' as const }]) {
          const res = await checkCpscCertificate({ htsCode, targetAge: 'adult', material: '100% polyester', ...extra });
          expect(res.certificateRequired, htsCode).toBe('unknown');
          expect(res.certificateType, htsCode).toBe('unknown');
          expect(res.missingInputs, htsCode).toEqual(['targetAge']);
          expect(res.clarifyingQuestions?.join(''), htsCode).toContain(`見出し ${htsCode.slice(0, 4)}`);
          expect(res.testingExemption, htsCode).toBeUndefined();
          expect(res.disclaimerCodeHint, htsCode).toBeUndefined();
          expect(JSON.stringify(res), htsCode).not.toContain('Disclaim B');
        }
      }
      expect((await checkCpscCertificate({ htsCode: '6111.30.50.50', targetAge: 'child', material: '100% polyester' })).certificateType).toBe('CCC');
      expect((await checkCpscCertificate({ htsCode: '6111.30.50.50', targetAge: 'unknown', material: '100% polyester' })).certificateRequired).toBe('unknown');
      expect((await checkCpscCertificate({ htsCode: '6109.90.10.07', targetAge: 'adult', material: '100% polyester' })).certificateRequired).toBe(false);
    });

    it('exempts adult apparel under 16 CFR 1610.1(d)(2) and (d)(1) at exactly 2.6 oz/sq yd and points to Disclaim B / IUC 130.006', async () => {
      const poly = await checkCpscCertificate({ htsCode: '6109.90.10.07', targetAge: 'adult', material: '100% polyester' });
      expect(poly.certificateRequired).toBe(false);
      expect(poly.testingExemption).toMatchObject({ exempt: true, citation: '16 CFR 1610.1(d)(2)', enforcementDiscretion: true });
      expect(poly.disclaimerCodeHint).toContain('130.006');
      expect(poly.nextActions.join('')).toContain('81 FR 12587');
      const plain = await checkCpscCertificate({ htsCode: '6109.10.00.12', targetAge: 'adult', material: '100% cotton', fabricSurface: 'plain', fabricWeightOzPerSqYd: 2.6 });
      expect(plain.testingExemption).toMatchObject({ exempt: true, citation: '16 CFR 1610.1(d)(1)' });
      const light = await checkCpscCertificate({ htsCode: '6109.10.00.12', targetAge: 'adult', material: '100% cotton', fabricSurface: 'plain', fabricWeightOzPerSqYd: 2.59 });
      expect(light.certificateRequired).toBe(true);
    });

    it('requires a GCC for raised or light fabrics that are not made only of the six fibers', async () => {
      const fleece = await checkCpscCertificate({ htsCode: '6110.20.20.41', targetAge: 'adult', material: '80% cotton 20% polyester', fabricSurface: 'raised' });
      expect(fleece.certificateRequired).toBe(true);
      expect(fleece.testingExemption?.exempt).toBe(false);
      const stretch = await checkCpscCertificate({ htsCode: '6109.10.00.12', targetAge: 'adult', material: '95% polyester 5% spandex', fabricSurface: 'plain', fabricWeightOzPerSqYd: 2.1 });
      expect(stretch.certificateRequired).toBe(true);
    });

    it('asks for the fiber content in the "N% fiber" form when it cannot read it', async () => {
      const res = await checkCpscCertificate({ htsCode: '6109.90.10.07', targetAge: 'adult', material: '100% recycled polyester', fabricSurface: 'raised' });
      expect(res.certificateRequired).toBe('unknown');
      expect(res.missingInputs).toEqual(['material']);
      expect(res.clarifyingQuestions?.[0]).toContain('100% polyester');
    });

    it('cites the CPSC list only for codes on it (M7)', async () => {
      const unlisted = await checkCpscCertificate({ htsCode: '6106.10.00.10', targetAge: 'adult', material: '100% cotton', fabricSurface: 'raised' });
      expect(unlisted.applicableRegulations.map((r) => r.cfr).join('|')).not.toContain('CPSC HTS Guidance List');
      const listed = await checkCpscCertificate({ htsCode: '6109.90.10.09', targetAge: 'child', material: '100% polyester' });
      expect(listed.applicableRegulations[0].cfr).toContain('CPSC HTS Guidance List');
    });

    it('does not ask fabric questions from the HTS prediction (lookup_hs without hsCode), which has no fabric arguments', async () => {
      const res = await predictHtsCode({ productName: "Men's Thermal Undershirt", description: 'cotton knit thermal undershirt', material: 'cotton', targetAge: 'adult' });
      for (const k of ['fabricSurface', 'fabricWeightOzPerSqYd', 'material']) expect(res.missingInputs ?? [], k).not.toContain(k);
    });

    it('asks check_product_compliance callers for the fabric facts it now takes', async () => {
      const base = { productName: "Men's Cotton T-Shirt", description: 'Short sleeve knitted crew neck tee', htsCode: '6109.10.00.12', targetAge: 'adult' as const, material: '100% cotton' };
      const asked = await checkProductCompliance(base);
      expect(asked.missingInputs).toContain('fabricSurface');
      const done = await checkProductCompliance({ ...base, fabricSurface: 'plain', fabricWeightOzPerSqYd: 5.3 });
      expect(done.cpsc?.certificateRequired).toBe(false);
      expect(done.actionPlan.join('')).toContain('130.006');
    });

    // 以下は task review（2307e18）の指摘の固定
    const NAME_NOTE =
      '16 CFR 1610.1(d)(2) の 6 つの繊維の名前（acrylic・modacrylic・nylon・olefin・polyester・wool）と同じ名前のときだけ免除と判定しています。別の名前（例: polyamide は nylon、polypropylene は olefin）なら、その名前に書き直して確かめてください。';

    it('reads one fiber only at exactly 100% (made entirely) and "and" only between spaces', () => {
      expect(parseFiberContent('99.6% polyester')).toBeUndefined();
      expect(parseFiberContent('60% wooland40% nylon')).toBeUndefined();
      expect(parseFiberContent('60% wool and 40% nylon')).toEqual([{ percent: 60, fiber: 'wool' }, { percent: 40, fiber: 'nylon' }]);
      expect(parseFiberContent('50.3% wool 49.9% nylon')).toHaveLength(2); // 2 つ以上は丸めの ±0.5 まで
    });

    it('says it matches only the six (d)(2) names when a fiber name differs, without claiming the fabric is not of the six', async () => {
      for (const material of ['100% polyamide', '100% poly']) {
        const res = await checkCpscCertificate({ htsCode: '6109.90.10.07', targetAge: 'adult', material, fabricSurface: 'raised' });
        expect(res.certificateRequired, material).toBe(true);
        expect(res.nextActions, material).toContain(NAME_NOTE);
        expect(res.testingExemption?.reason, material).not.toContain('免除6繊維100%ではない');
      }
      const nylon = await checkCpscCertificate({ htsCode: '6109.90.10.07', targetAge: 'adult', material: '100% nylon', fabricSurface: 'raised' });
      expect(nylon.certificateRequired).toBe(false);
      expect(nylon.disclaimerCodeHint).toBe('B (Intended Use Code 130.006)');
      expect(nylon.nextActions).not.toContain(NAME_NOTE);
    });

    it('applies the 16 CFR 1610.1(c) condition to children too: CPC without 16 CFR 1610, the condition in missingInfo and nextActions', async () => {
      for (const htsCode of ['6402.99.31.73', '6404.11.90.20']) {
        const res = await checkCpscCertificate({ htsCode, targetAge: 'child', material: 'rubber sole, textile upper' });
        expect(res.certificateType, htsCode).toBe('CCC');
        expect(res.applicableRegulations.map((r) => r.cfr), htsCode).not.toContain('16 CFR 1610');
        expect(res.missingInfo.join(''), htsCode).toContain('16 CFR 1610.1(c)(3) の条件');
        expect(res.nextActions.join(''), htsCode).toContain('条件に当たれば CPC に 16 CFR 1610 は要りません');
        expect(res.nextActions.join(''), htsCode).not.toContain('1610.1(d)');
        expect(res.testingExemption, htsCode).toBeUndefined();
      }
    });

    it('asks only the age on a 16 CFR 1610.1(c) heading and names the (c) condition instead of the (d) / Disclaim B text', async () => {
      const res = await checkCpscCertificate({ htsCode: '6505.00.80.90', targetAge: 'unknown', material: '100% polyester' });
      expect(res.missingInputs).toEqual(['targetAge']);
      expect(res.clarifyingQuestions).toHaveLength(1);
      for (const text of [res.clarifyingQuestions?.[0], res.impactExplanation]) {
        expect(text).toContain('16 CFR 1610.1(c)(1)');
        expect(text).not.toContain('Disclaim B');
      }
      expect(res.testingExemption).toBeUndefined();
    });

    it('keeps the CPSC list item for a listed code when the age is unknown', async () => {
      const res = await checkCpscCertificate({ htsCode: '6109.90.10.09', targetAge: 'unknown' });
      expect(res.applicableRegulations[0].cfr).toContain('CPSC HTS Guidance List');
    });

    it('also gives the 16 CFR 1610.1(d) answer for an adult hat, glove or shoe that fails the (c) condition', async () => {
      const acrylic = await checkCpscCertificate({ htsCode: '6116.10.17.40', targetAge: 'adult', material: '100% acrylic' });
      expect(acrylic.certificateRequired).toBe('unknown');
      expect(acrylic.nextActions.join('')).toContain('条件に当たらないときは、繊維の組成（100% acrylic）が 16 CFR 1610.1(d)(2)');
      expect(acrylic.nextActions.join('')).toContain('Disclaim B');
      const cotton = await checkCpscCertificate({ htsCode: '6116.10.17.40', targetAge: 'adult', material: '100% cotton', fabricSurface: 'raised' });
      expect(cotton.nextActions.join('')).toContain('16 CFR 1610 の試験と GCC・eFiling が要ります');
      expect(cotton.nextActions).toContain(NAME_NOTE);
      const plain = await checkCpscCertificate({ htsCode: '6116.10.17.40', targetAge: 'adult', material: '100% cotton', fabricSurface: 'plain' });
      expect(plain.nextActions.join('')).toContain('生地の重さは何 oz/sq yd ですか');
      expect(plain.nextActions.join('')).not.toContain('生地の表面は平ら');
      expect(plain.missingInputs).toBeUndefined();
      expect(plain.inputCompleteness).toBe('complete');
    });

    it('keeps the near-code category hint (Bicycle Helmets) with the (c)(1) text on unlisted 6506.10 headgear at every age', async () => {
      for (const targetAge of ['adult', 'child', 'unknown'] as const) {
        const res = await checkCpscCertificate({ htsCode: '6506.10.60.30', targetAge });
        expect(`${res.missingInfo.join('')}${res.impactExplanation ?? ''}`, targetAge).toContain('16 CFR 1610.1(c)(1)');
        expect(res.nextActions.join(''), targetAge).toContain('"Bicycle Helmets"');
        expect(res.nextActions.join(''), targetAge).toContain('"6506103045"');
      }
    });

    it('asks and names only the missing fabric facts', async () => {
      const plain = await checkCpscCertificate({ htsCode: '6109.10.00.12', targetAge: 'adult', material: '100% cotton', fabricSurface: 'plain' });
      expect(plain.missingInputs).toEqual(['fabricWeightOzPerSqYd']);
      expect(`${plain.missingInfo.join('')}${plain.nextActions.join('')}`).not.toMatch(/繊維の?組成|生地の?表面/);
      expect(plain.nextActions.join('')).toContain('生地の重さ');
      expect(plain.nextActions).not.toContain(NAME_NOTE); // 決まる前（重さ次第で (d)(1) の免除）には出さない
      // 2.6 未満なら (d)(1) は当たらないと決まっているので、表面は聞かない
      const light = await checkCpscCertificate({ htsCode: '6109.10.00.12', targetAge: 'adult', material: 'cotton', fabricWeightOzPerSqYd: 2.0 });
      expect(light.missingInputs).toEqual(['material']);
    });

    it('decides the 16 CFR 1610.1(c) headings at the heading edges', () => {
      for (const [code, citation] of [['6216.00.08.00', '16 CFR 1610.1(c)(2)'], ['6401.10.00.00', '16 CFR 1610.1(c)(3)'], ['6405.90.90.00', '16 CFR 1610.1(c)(3)'], ['6504.00.90.15', '16 CFR 1610.1(c)(1)']] as const) {
        expect(section1610cExclusionFor(code)?.citation, code).toBe(citation);
      }
      for (const code of ['6406.10.05.00', '6507.00.00.00']) expect(section1610cExclusionFor(code), code).toBeUndefined();
    });

    it('summarises an adult (c) result as needing the 16 CFR 1610.1(c) condition', async () => {
      const res = await checkProductCompliance({ productName: 'Adult Safety Helmet', description: 'Protective headgear for adults', htsCode: '6506.10.60.30', targetAge: 'adult', material: 'polycarbonate shell' });
      expect(res.cpsc?.certificateRequired).toBe('unknown');
      expect(res.summary).toContain('16 CFR 1610.1(c)(1) の条件');
      expect(res.summary).not.toContain('類似コード');
    });

    it('summarises an unknown-age (c) result as needing only the age, the one thing it asks', async () => {
      const res = await checkProductCompliance({ productName: 'Safety Helmet', description: 'Protective headgear', htsCode: '6506.10.60.30', targetAge: 'unknown', material: 'polycarbonate shell' });
      expect(res.cpsc?.missingInputs).toEqual(['targetAge']);
      expect(res.summary).toContain('対象年齢の確定が必要');
      expect(res.summary).not.toContain('生地仕様');
      expect(res.summary).not.toContain('類似コード');
    });
  });
});

describe('checkCpscCertificate on a code the CPSC list does not carry', () => {
  it('keeps 16 CFR 1610 next to 16 CFR 1263 on an unlisted garment code, but not on a 16 CFR 1610.1(c) heading (review F1)', async () => {
    const cfrs = async (htsCode: string) =>
      (await checkCpscCertificate({ htsCode, targetAge: 'adult', hasBattery: true, batteryType: 'button_coin' })).applicableRegulations.map((r) => r.cfr);
    expect(await cfrs('6109.10.00.12')).toEqual(['16 CFR 1263 (ANSI/UL 4200A-2023)', '16 CFR 1610']);
    expect(await cfrs('6116.10.05.00')).toEqual(['16 CFR 1263 (ANSI/UL 4200A-2023)']);
  });

  it('does not ask for a productCategory, which no input could use', async () => {
    const res = await checkCpscCertificate({ htsCode: '7318.15.0000', targetAge: 'adult' });
    expect(res.certificateRequired).toBe('unknown');
    expect(res.missingInputs).toBeUndefined();
    expect(res.clarifyingQuestions).toBeUndefined();
    expect(JSON.stringify(res)).not.toContain('productCategory');
    // 案内は CPSC への個別確認と免責コードの申告に向かう
    expect(res.nextActions.join('')).toContain('CPSC公式に個別確認');
    expect(res.disclaimerCodeHint).toBe('A (only if confirmed that no CPSC rule applies; Intended Use Code required)');
  });

  it('says "CPSC公式に個別確認" once, in nextActions, and keeps the other fields to their own point', async () => {
    const res = await checkCpscCertificate({ htsCode: '7318.15.0000', targetAge: 'adult' });
    expect(JSON.stringify(res).split('個別確認').length - 1).toBe(1);
    expect(res.nextActions.join('')).toContain('CPSC公式に個別確認');
    expect(res.missingInfo.join('')).toContain('証明書不要を意味しません');
    expect(res.impactExplanation).toContain('12歳以下');
  });

  it('gives the same answer when the removed productCategory and description are sent anyway', async () => {
    const plain = await checkCpscCertificate({ htsCode: '7318.15.0000', targetAge: 'adult' });
    const extra = await checkCpscCertificate({ htsCode: '7318.15.0000', targetAge: 'adult', productCategory: 'toy', description: 'a toy' } as never);
    expect(extra).toEqual(plain);
  });

  it('asks for the age on an unlisted code when it is unknown, since a child product needs a CPC and eFiling (audit fork B #5)', async () => {
    const unknown = await checkCpscCertificate({ htsCode: '4202.92.30.31', targetAge: 'unknown', material: 'polyester' });
    const child = await checkCpscCertificate({ htsCode: '4202.92.30.31', targetAge: 'child', material: 'polyester' });
    expect(child.certificateType).toBe('CCC');
    expect(unknown.inputCompleteness).toBe('partial');
    expect(unknown.missingInputs).toEqual(['targetAge']);
    expect(unknown.clarifyingQuestions?.[0]).toContain('12歳以下');
    // 大人と分かっていれば聞かない
    expect((await checkCpscCertificate({ htsCode: '4202.92.30.31', targetAge: 'adult' })).missingInputs).toBeUndefined();
  });

  it('keeps asking for targetAge and material on a listed code', async () => {
    const res = await checkCpscCertificate({ htsCode: '9503.00.0073', targetAge: 'unknown' });
    expect(res.missingInputs).toEqual(['targetAge', 'material']);
  });
});

describe('HTS codes written with spaces or hyphens (audit B1)', () => {
  let restore: (() => void) | undefined;
  beforeAll(() => {
    restore = installExternalApiFixtures();
  });
  afterAll(() => restore?.());
  beforeEach(() => {
    clearCache();
    resetHtsDataForTest();
  });

  it('gives CPSC, FDA and the HTS check the same answer as the dotted form', async () => {
    const strip = <T extends { hsCode?: string }>(r: T) => ({ ...r, hsCode: undefined });
    for (const [dotted, ...others] of [
      ['6506.10.30.45', '6506 10 30 45', '6506-10-30-45'],
      ['8506.10.00.10', '8506 10 00 10', '8506-10-00-10'],
      ['6912.00.35.10', '6912 00 35 10', '6912-00-35-10'],
    ]) {
      const cpsc = await checkCpscCertificate({ htsCode: dotted, targetAge: 'adult' });
      const fda = checkFdaRegulated({ htsCode: dotted, foodContact: true });
      const verify = await verifyHtsCode({ hsCode: dotted, productDescription: 'x' });
      for (const code of others) {
        expect(JSON.stringify(await checkCpscCertificate({ htsCode: code, targetAge: 'adult' })).replaceAll(code, dotted)).toBe(JSON.stringify(cpsc));
        expect(checkFdaRegulated({ htsCode: code, foodContact: true })).toEqual(fda);
        expect(strip(await verifyHtsCode({ hsCode: code, productDescription: 'x' }))).toEqual(strip(verify));
      }
    }
    // CPSC の一覧のヘルメットは、空白で書いても eFiling が要る
    expect((await checkCpscCertificate({ htsCode: '6506 10 30 45', targetAge: 'adult' })).eFilingRequired).toBe(true);
  });
});
