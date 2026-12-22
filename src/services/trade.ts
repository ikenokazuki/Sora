import { CPSC_HTS_LIST } from './cpsc_hts_data.js';
import { errorMessage, ResourceBusyError } from '../errors.js';
import { PUBLIC_TENANT_ID } from '../security/tenant_context.js';
import { type CrossLookup, type CrossRuling, type CrossStatus, lookupCrossRulings } from './cbp_cross.js';
import { CROSS_INDEX_ATTRIBUTION } from './cross_index.js';
import { type CheckEudrResult, checkEudr } from './eudr.js';
import {
  classifyHts,
  HTS_MODEL_HOMEPAGE,
  HTS_MODEL_NAME,
  HTS_MODEL_VERSION,
  type HtsAttrValue,
  HtsModelInputError,
  HtsModelNoRowsError,
  type HtsModelOption,
  type HtsModelAnswer,
  type HtsModelQuestion,
  type HtsModelTariffAnswer,
  type HtsTariff,
} from './hts_model.js';
import {
  type HtsLine,
  getHtsLine,
  hasEnglishWords,
  htsDataInfo,
  htsLinesUnder,
  queryTerms,
} from './hts_data.js';

export interface CpscApplicableRegulation {
  cfr: string;
  summary: string;
  excerpt: string;
  sourceUrl: string;
}

export interface CpscTestingExemption {
  exempt: boolean;
  citation?: string;
  reason: string;
  /** 2016年CPSC執行裁量ポリシー（大人用衣料品の16 CFR 1610.1(d)試験免除品に対するGCC発行・eFiling免除）の対象か */
  enforcementDiscretion?: boolean;
}

export interface CpscCertificateCheckOptions {
  htsCode: string;
  targetAge: 'adult' | 'child' | 'unknown';
  material?: string;
  hasBattery?: boolean;
  batteryType?: 'button_coin' | 'other';
  fabricSurface?: 'plain' | 'raised';
  fabricWeightOzPerSqYd?: number;
  /** 内部用。生地の引数を持たない HTS の推測（lookup_hs の hsCode なし）は false（衣料の 1610 の質問を出さない） */
  askFabricSpec?: boolean;
}
/** 81 FR 12587 の題・掲載・効力の日（Federal Register の本文から写した） */
export const ADULT_APPAREL_GCC_POLICY = {
  title: 'Statement of Policy on Enforcement Discretion Regarding General Conformity Certificates for Adult Wearing Apparel Exempt From Testing',
  citation: '81 FR 12587 (Mar. 10, 2016)',
  effective: 'March 25, 2016',
} as const;
/** 16 CFR 1610.1(c)(1)〜(3) の本文（eCFR、2026-11-05 時点）。(c)(4) の芯地は HTS の見出しで分からないので扱わない */
export const SECTION_1610_1_C = {
  '16 CFR 1610.1(c)(1)': 'Hats, provided they do not constitute or form part of a covering for the neck, face, or shoulders when worn by individuals',
  '16 CFR 1610.1(c)(2)': 'Gloves, provided they are not more than 14 inches in length and are not affixed to or do not form an integral part of another garment',
  '16 CFR 1610.1(c)(3)': 'Footwear, provided it does not consist of hosiery in whole or part and is not affixed to or does not form an integral part of another garment',
} as const;
/** 16 CFR 1610.1(d)(1)・(2) の本文 */
export const SECTION_1610_1_D = {
  '16 CFR 1610.1(d)(1)': 'Plain surface fabrics, regardless of fiber content, weighing 2.6 ounces per square yard or more',
  '16 CFR 1610.1(d)(2)': 'All fabrics, both plain surface and raised-fiber surface textiles, regardless of weight, made entirely from any of the following fibers or entirely from combination of the following fibers: acrylic, modacrylic, nylon, olefin, polyester, wool',
} as const;

export interface CpscCertificateCheckResult {
  certificateRequired: boolean | 'unknown';
  certificateType: 'GCC' | 'CCC' | 'none' | 'unknown';
  eFilingRequired: boolean;
  applicableRegulations: CpscApplicableRegulation[];
  disclaimerCodeHint?: string;
  testingExemption?: CpscTestingExemption;
  missingInfo: string[];
  nextActions: string[];
  disclaimer: string;
  inputCompleteness?: 'complete' | 'partial';
  missingInputs?: string[];
  clarifyingQuestions?: string[];
  impactExplanation?: string;
}

const DISCLAIMER =
  '本ツールは参考情報を提供するものであり、法的助言ではありません。正式な判断は米国CPSC公式情報または専門家にご確認ください。';

const CPSC_PDF_SOURCE_URL =
  'https://www.cpsc.gov/s3fs-public/CPSC-Guidance-and-HTS-List-for-Filing-of-Electronic-Certificates-6B-Cleared.pdf';
const CPSC_PDF_EXCERPT =
  'CPSC believes this HTS code is likely to include a product subject to a mandatory standard or is otherwise deemed high-risk. (2026年7月8日よりCBP ACEでの電子申告eFilingが完全義務化。非対象品はACE Disclaimerが必要。)';

/**
 * CPSC_HTS_LIST の category 名をキーとした、CFR上の具体的な安全規格の対応表。
 * 実在確認済みの4カテゴリのみ収録（eCFR の原文で範囲を確かめたもの）。それ以外はCPSC_CATEGORY_FALLBACK_EXCERPTの
 * 汎用フォールバックを使用する（存在しない規格を捏造しないため）。
 */
const CPSC_CATEGORY_REGULATIONS: Record<string, CpscApplicableRegulation> = {
  Clothing: {
    cfr: '16 CFR 1610',
    summary:
      '衣料品の可燃性基準（16 CFR 1610）。大人の衣料で 16 CFR 1610.1(d) の試験の免除に当たるものは、81 FR 12587（2016年3月25日から）の執行裁量で GCC・eFiling が要らない（ACE Disclaim B / Intended Use Code 130.006）。子供用寝間着は 16 CFR 1615/1616 も当たる。',
    excerpt:
      "Standard for the Flammability of Clothing Textiles (16 CFR Part 1610). Adult apparel exempt under § 1610.1(d) is subject to CPSC's 2016 Statement of Policy on Enforcement Discretion (no GCC required). Children's sleepwear may additionally be subject to 16 CFR 1615/1616.",
    sourceUrl: 'https://www.ecfr.gov/current/title-16/chapter-II/subchapter-D/part-1610',
  },
  'Infant Sleep Products': {
    cfr: '16 CFR 1236 / 1218 / 1241',
    summary: '乳幼児用睡眠製品（16 CFR 1236）・バシネット（16 CFR 1218）・ベビーベッド用マットレス（16 CFR 1241）の安全基準。',
    excerpt: 'Safety Standard for Infant Sleep Products (16 CFR Part 1236), Bassinets and Cradles (16 CFR Part 1218), and Crib Mattresses (16 CFR Part 1241).',
    sourceUrl: 'https://www.ecfr.gov/current/title-16/chapter-II/subchapter-B/part-1236',
  },
  'Cigarette & Multipurpose Lighters': {
    cfr: '16 CFR 1210 / 16 CFR 1212',
    summary:
      'ライターのチャイルドレジスタンス基準（5歳未満の子供が点火できない構造）。16 CFR 1210 は使い捨てのライター（詰め替えできないもの、またはブタン等の燃料で関税評価額か工場出荷価格が 2.75 ドル未満のもの。2026年11月の eCFR の額）とノベルティのライター、16 CFR 1212 は多目的ライター（点火棒など）が対象。詰め替え式で 2.75 ドル以上の、ノベルティでないたばこ用ライターは 16 CFR 1210 の対象外。',
    excerpt:
      '16 CFR 1210.1: "This standard applies to all disposable and novelty lighters, as defined in § 1210.2, that are manufactured or imported after July 12, 1994." 16 CFR 1212.1: "This standard applies to all multi-purpose lighters, as defined in § 1212.2, that are manufactured in the United States, or imported, on or after December 22, 2000."',
    sourceUrl: 'https://www.ecfr.gov/current/title-16/chapter-II/subchapter-B/part-1210',
  },
  Toys: {
    cfr: 'ASTM F963 / 16 CFR 1501',
    summary: '玩具安全規格 ASTM F963（CPSIAにより強制規格化）および小部品誤飲防止基準（16 CFR 1501）。',
    excerpt: 'Consumer product safety standard for toys (ASTM F963, incorporated by reference under CPSIA) and 16 CFR Part 1501 (small parts choking hazard).',
    sourceUrl: 'https://www.cpsc.gov/Regulations-Laws--Standards/Statutes/ASTM-F963',
  },
};

const REESES_LAW_REGULATION: CpscApplicableRegulation = {
  cfr: '16 CFR 1263 (ANSI/UL 4200A-2023)',
  summary:
    'ボタン電池・コイン電池を内蔵・使用する消費者製品の誤飲防止基準（Reese’s Law: 工具または二重独立動作による電池室ロック構造・耐久性試験・本体/外装の警告ラベル表示）。製品本来のHTSコードを維持したままGCC（子供用はCPC）とACE eFilingが必須。',
  excerpt:
    'Safety Standard for Button Cell or Coin Batteries and Consumer Products Containing Such Batteries (16 CFR Part 1263, incorporating ANSI/UL 4200A-2023). Mandatory GCC/CPC and CBP ACE eFiling.',
  sourceUrl: 'https://www.ecfr.gov/current/title-16/chapter-II/subchapter-B/part-1263',
};

const CPSIA_CHILDREN_GENERAL_REGULATION: CpscApplicableRegulation = {
  cfr: '15 U.S.C. 1278a / 16 CFR 1303 / 16 CFR 1107',
  summary:
    '12歳以下の子供向け製品（Children’s Product）に対するCPSIA総鉛含有量（100ppm以下）・表面塗装鉛（16 CFR 1303: 90ppm以下）・トラッキングラベル（CPSIA Sec. 103）規制。CPSC認定第三者試験機関での試験とCPC（CCC）のACE eFilingが必須。',
  excerpt:
    'CPSIA Total Lead Content (15 U.S.C. § 1278a), Lead in Paint/Surface Coatings (16 CFR Part 1303), and Third-Party Testing & Children’s Product Certification (16 CFR Part 1107).',
  sourceUrl: 'https://www.cpsc.gov/Business--Manufacturing/Testing-Certification/Childrens-Product-Certificate',
};

const CPSC_GUIDANCE_SOURCE_URL = 'https://www.cpsc.gov/Regulations-Laws--Standards';
const CPSC_CATEGORY_FALLBACK_EXCERPT =
  'This CPSC HTS category has no product-specific CFR citation curated in this tool yet. Confirm applicable mandatory standards (flammability, small parts, magnets, lead/phthalates, etc.) against official CPSC guidance.';

/** 16 CFR § 1610.1(d)(2) で可燃性試験が無条件免除される6種の法定繊維 */
const EXEMPT_1610_D2_FIBERS = new Set(['acrylic', 'modacrylic', 'nylon', 'olefin', 'polyester', 'wool']);
/** 16 CFR § 1610.1(d)(1) の重さ。oz/sq yd のまま丸めずに比べる */
const MIN_EXEMPT_OZ_PER_SQ_YD = 2.6;
const FIBER_ITEM_RE = /(\d{1,3}(?:\.\d+)?)\s*%\s*([a-z]+)/g;
/** 「N% fiber」を区切り（前後に空白があってよい , / + &、前後に空白のある and、空白）でつないだだけの文 */
const FIBER_LIST_RE = /^\d{1,3}(?:\.\d+)?\s*%\s*[a-z]+(?:(?:\s*[,/+&]\s*|\s+and\s+|\s+)\d{1,3}(?:\.\d+)?\s*%\s*[a-z]+)*$/;

/**
 * 繊維の組成を「N% fiber」の形でだけ読む。読み切れない・空のとき、繊維が 1 つで 100 ちょうどでないとき（made entirely）、
 * 2 つ以上で合計が 100 から 0.5 より離れるとき（丸め）は undefined
 */
export function parseFiberContent(material?: string): Array<{ percent: number; fiber: string }> | undefined {
  const text = material?.toLowerCase().trim() ?? '';
  if (!FIBER_LIST_RE.test(text)) return undefined;
  const parts = [...text.matchAll(FIBER_ITEM_RE)].map((m) => ({ percent: Number(m[1]), fiber: m[2] }));
  const total = parts.reduce((sum, p) => sum + p.percent, 0);
  return (parts.length === 1 ? total === 100 : Math.abs(total - 100) <= 0.5) ? parts : undefined;
}

/** HTS の見出し（先頭 4 桁）が 16 CFR 1610.1(c) の帽子（6504〜6506）・手袋（6116・6216）・履物（6401〜6405。6406 は部分品・ゲートル）なら、その条文 */
export function section1610cExclusionFor(htsCode: string): { citation: keyof typeof SECTION_1610_1_C; text: string } | undefined {
  const heading = Number(htsDigits(htsCode).slice(0, 4));
  const citation =
    heading >= 6504 && heading <= 6506
      ? '16 CFR 1610.1(c)(1)'
      : heading === 6116 || heading === 6216
        ? '16 CFR 1610.1(c)(2)'
        : heading >= 6401 && heading <= 6405
          ? '16 CFR 1610.1(c)(3)'
          : undefined;
  return citation ? { citation, text: SECTION_1610_1_C[citation] } : undefined;
}

/**
 * 16 CFR 1610.1(d) の試験の免除。(d)(2) か (d)(1) が当たれば免除、両方とも当たらなければ免除に当たらない。
 * ほかは不明で、決めるのに足りない事実だけを質問にする。
 */
function evaluate1610d(options: CpscCertificateCheckOptions): {
  exemption?: CpscTestingExemption;
  missingInputs: string[];
  clarifyingQuestions: string[];
  /** 足りない生地の事実の名前（missingInputs と同じ順） */
  missingFacts: string[];
  /** 免除に当たらないとき（(d)(2) が no）: 6 つの名前と同じ名前のときだけ免除と判定している旨（語の表は持たない） */
  nameNote?: string;
} {
  const material = options.material?.trim();
  const fibers = parseFiberContent(material);
  const d2 = fibers?.every((f) => EXEMPT_1610_D2_FIBERS.has(f.fiber));
  const oz = options.fabricWeightOzPerSqYd;
  const d1 =
    options.fabricSurface === 'raised' || (oz !== undefined && oz < MIN_EXEMPT_OZ_PER_SQ_YD)
      ? false
      : options.fabricSurface === 'plain' && oz !== undefined
        ? true
        : undefined;
  const decided = (exemption: CpscTestingExemption, nameNote?: string) => ({
    exemption,
    missingInputs: [],
    clarifyingQuestions: [],
    missingFacts: [],
    nameNote,
  });
  if (d2) {
    return decided({
      exempt: true,
      citation: '16 CFR 1610.1(d)(2)',
      reason: `繊維の組成（${material}）が 16 CFR 1610.1(d)(2) の 6 つの繊維だけなので燃焼性の試験は要りません。`,
    });
  }
  if (d1) {
    return decided({
      exempt: true,
      citation: '16 CFR 1610.1(d)(1)',
      reason: `平らな生地で ${oz} oz/sq yd（2.6 以上）なので 16 CFR 1610.1(d)(1) により燃焼性の試験は要りません。`,
    });
  }
  if (d2 === false && d1 === false) {
    const fabric = options.fabricSurface === 'raised' ? '起毛の生地' : `${oz} oz/sq yd（2.6 未満）の生地`;
    return decided(
      {
        exempt: false,
        citation: '16 CFR 1610',
        reason: `繊維の組成（${material}）に 16 CFR 1610.1(d)(2) の 6 つの名前と違う繊維があり、${fabric}なので、16 CFR § 1610.1(d) の試験免除対象外です。16 CFR Part 1610 可燃性試験（Class 1 Normal Flammability 確認）の実施と適合証明書（大人用はGCC / 子供用はCCC）の発行・ACE eFilingが必須です。`,
      },
      '16 CFR 1610.1(d)(2) の 6 つの繊維の名前（acrylic・modacrylic・nylon・olefin・polyester・wool）と同じ名前のときだけ免除と判定しています。別の名前（例: polyamide は nylon、polypropylene は olefin）なら、その名前に書き直して確かめてください。',
    );
  }
  const missingInputs: string[] = [];
  const clarifyingQuestions: string[] = [];
  const missingFacts: string[] = [];
  if (d2 === undefined) {
    missingInputs.push('material');
    missingFacts.push('繊維の組成（6 つの繊維だけか）');
    clarifyingQuestions.push(
      '衣料の繊維の組成を「100% polyester」「60% wool 40% nylon」の形で material に入れてください（16 CFR 1610.1(d)(2) の 6 つの繊維 acrylic・modacrylic・nylon・olefin・polyester・wool だけなら試験は要りません。繊維は一般名で書きます。例: polyamide は nylon、polypropylene は olefin）。',
    );
  }
  // (d)(1) がまだ決まらないときだけ、生地の表面と重さを聞く（2.6 未満・起毛なら (d)(1) は当たらないと決まっている）
  if (d1 === undefined && !options.fabricSurface) {
    missingInputs.push('fabricSurface');
    missingFacts.push('生地の表面（plain / raised）');
    clarifyingQuestions.push('生地の表面は平ら（plain）ですか、起毛（raised: フリース・パイル・裏起毛など）ですか？');
  }
  if (d1 === undefined && oz === undefined) {
    missingInputs.push('fabricWeightOzPerSqYd');
    missingFacts.push('生地の重さ（2.6 oz/sq yd 以上か）');
    clarifyingQuestions.push(
      '生地の重さは何 oz/sq yd ですか（g/m² なら 33.906 で割ります。平らな生地で 2.6 以上なら 16 CFR 1610.1(d)(1) により試験は要りません）？',
    );
  }
  return { missingInputs, clarifyingQuestions, missingFacts };
}

/** 数字だけにする（"6506.10.30.45"・"6506 10 30 45"・"6506-10-30-45"・全角の "６５０６．１０．３０．４５" は同じ） */
function htsDigits(htsCode: string): string {
  return htsCode.normalize('NFKC').replace(/\D/g, '');
}

/** 判定に使う数字。章（2 桁）も残らないコード（"abc"・"---"）と、10 桁を超えるコード（2 つのコードなど）は、判定せず入力の誤り */
function normalizeHtsCode(htsCode: string): string {
  const digits = htsDigits(htsCode);
  if (digits.length < 2 || digits.length > 10) {
    throw new TradeInputError(`htsCode "${htsCode.slice(0, 40)}" は、2〜10 桁の HTS コード 1 つにしてください（例: "6506.10.30.45"）`);
  }
  return digits;
}

/** 完全一致(10桁)で該当カテゴリを検索 */
function findExactMatch(normalized: string): string | undefined {
  for (const entry of CPSC_HTS_LIST) {
    if (entry.htsCodes.includes(normalized)) return entry.category;
  }
  return undefined;
}

/** CPSC の一覧の区分（数字だけにして 10 桁の完全一致で引く） */
export function findCpscListCategory(htsCode: string): string | undefined {
  return findExactMatch(htsDigits(htsCode));
}

/** 先頭6桁(HS Subheadingレベル)一致で近似カテゴリ・類似コードを検索 */
function findNearMatch(normalized: string): { category: string; similarCode: string } | undefined {
  const prefix6 = normalized.slice(0, 6);
  for (const entry of CPSC_HTS_LIST) {
    const similar = entry.htsCodes.find((code) => code.slice(0, 6) === prefix6);
    if (similar) return { category: entry.category, similarCode: similar };
  }
  return undefined;
}

/** 衣料品章（Chapter 61 編物衣類・Chapter 62 織物衣類）か（手袋 6116/6216 は section1610cExclusionFor の 16 CFR 1610.1(c)(2)） */
function isWearingApparelChapter(normalized: string): boolean {
  const ch = normalized.slice(0, 2);
  return ch === '61' || ch === '62';
}

/** CPSC の一覧の項目。一覧に載っているコード（完全一致）にだけ付ける */
function cpscListRegulation(htsCode: string, category: string): CpscApplicableRegulation {
  return {
    cfr: 'CPSC HTS Guidance List (2026年完全義務化施行)',
    summary: `HTSコード "${htsCode}" は "${category}" カテゴリとしてCPSC eFiling対象HTSリストに掲載（2026年7月8日よりCBP ACEでの電子申告が完全義務化）`,
    excerpt: CPSC_PDF_EXCERPT,
    sourceUrl: CPSC_PDF_SOURCE_URL,
  };
}

/** ASTM F963 は 14 歳未満、16 CFR 1501 は 3 歳未満の規則なので、大人の Toys には「当たる」と書かず、この案内を添える */
const ADULT_TOY_REGULATION_NOTE =
  'CPSC の一覧の玩具のコードです。ASTM F963（16 CFR 1250）は 14 歳未満の遊び道具、16 CFR 1501 は 3 歳未満向けの品の規則です。対象の年齢に合わせて、当たる規則を確かめてください。';

/** 区分の規則の行。表に無い区分と大人の Toys は「個別規格要確認」 */
function cpscCategoryRegulation(category: string, targetAge: CpscCertificateCheckOptions['targetAge']): CpscApplicableRegulation {
  const curated = category === 'Toys' && targetAge === 'adult' ? undefined : CPSC_CATEGORY_REGULATIONS[category];
  return (
    curated ?? {
      cfr: '個別規格要確認',
      summary: `"${category}" カテゴリに適用される具体的な安全規格（可燃性・小部品・磁石・鉛/フタル酸エステル等）はCPSC公式ガイダンスで個別に確認してください。`,
      excerpt: CPSC_CATEGORY_FALLBACK_EXCERPT,
      sourceUrl: CPSC_GUIDANCE_SOURCE_URL,
    }
  );
}

/** hasBattery: false と batteryType: button_coin は両立しない（check_regulations の cpsc・check_product_compliance・GCC で同じ文） */
export const BATTERY_CONTRADICTION = 'batteryType が button_coin なのに hasBattery が false です。どちらかを直してください';

/** HTSコードおよび横断製品属性（電池・年齢・生地仕様）からCPSC適合証明書(GCC/CCC)の要否とeFiling義務を判定 */
export async function checkCpscCertificate(
  options: CpscCertificateCheckOptions,
): Promise<CpscCertificateCheckResult> {
  const htsCode = options.htsCode?.trim();
  if (!htsCode) {
    throw new Error('htsCode is required for CPSC certificate check');
  }
  if (options.hasBattery === false && options.batteryType === 'button_coin') {
    throw new TradeInputError(BATTERY_CONTRADICTION, 'INVALID_INPUT');
  }
  const normalized = normalizeHtsCode(htsCode);
  const exactCategory = findExactMatch(normalized);
  const nearMatch = exactCategory ? undefined : findNearMatch(normalized);
  // 一覧に無いコードの、同じ 6 桁の区分の案内（例: 6506.10 の Bicycle Helmets）
  const nearCategoryHint = nearMatch
    ? [`同じ6桁分類 (${normalized.slice(0, 6)}) の "${nearMatch.category}" カテゴリに CPSC の一覧のコード "${nearMatch.similarCode}" があります。この区分に当たるかも確かめてください。`]
    : [];
  const isAdultToy = exactCategory === 'Toys' && options.targetAge === 'adult';

  // 見出し 6111・6209 は USITC の HTS で "Babies' garments and clothing accessories"。adult と合わないので、81 FR 12587 の大人の免除も GCC も答えず年齢を聞く（電池の道より先）
  const heading = normalized.slice(0, 4);
  if (options.targetAge === 'adult' && (heading === '6111' || heading === '6209')) {
    const question = `HTS の見出し ${heading} は乳児の衣類（Babies' garments and clothing accessories）ですが、targetAge が adult です。対象年齢は 12 歳以下ですか？それとも HTS コードが違いますか？（確かめて targetAge か htsCode を直してください）`;
    return {
      certificateRequired: 'unknown',
      certificateType: 'unknown',
      eFilingRequired: false,
      applicableRegulations: exactCategory ? [cpscListRegulation(htsCode, exactCategory)] : [],
      missingInfo: [question],
      nextActions: ['対象年齢か HTS コードを確かめて、再判定してください。'],
      disclaimer: DISCLAIMER,
      inputCompleteness: 'partial',
      missingInputs: ['targetAge'],
      clarifyingQuestions: [question],
      impactExplanation: '乳児の衣類の見出しなので、81 FR 12587 の大人の衣料の免除は判定しません。12歳以下向けなら CPC（CCC）が要ります。',
    };
  }

  // 1. 横断規制: ボタン電池・コイン電池内蔵または使用製品 (Reese's Law, 16 CFR Part 1263 / ANSI UL 4200A)
  //    ※ 16 CFR § 1263.1(c) により、ASTM F963 (16 CFR 1250) 適合の子供向け玩具 (Toys + child) は Part 1263 適用除外（CPC/ASTM F963側で電池室規制）
  //    （Toys と同じ 6 桁なだけのコードは玩具と決まらないので、ここで除かない）
  const isChildToy = exactCategory === 'Toys' && options.targetAge === 'child';
  if (options.batteryType === 'button_coin' && !isChildToy) {
    const missingInfo: string[] = [];
    const missingInputs: string[] = [];
    const clarifyingQuestions: string[] = [];
    if (options.targetAge === 'unknown') {
      missingInfo.push('targetAge（対象年齢層）が不明です。大人・一般向けならGCC、12歳以下の子供向けならCPC（CCC）が必要です。');
      missingInputs.push('targetAge');
      clarifyingQuestions.push('この製品の対象年齢層は12歳以下の子供向けですか？それとも大人・一般向けですか？');
    }
    const certType: CpscCertificateCheckResult['certificateType'] =
      options.targetAge === 'unknown' ? 'unknown' : options.targetAge === 'child' ? 'CCC' : 'GCC';
    const regs: CpscApplicableRegulation[] = [REESES_LAW_REGULATION];
    if (exactCategory && CPSC_CATEGORY_REGULATIONS[exactCategory]) regs.push(cpscCategoryRegulation(exactCategory, options.targetAge));
    // 一覧に無い第61・62類の衣料にも 16 CFR 1610 が当たる（16 CFR 1610.1(c) の見出しは条件で決まるので足さない）
    else if (!exactCategory && isWearingApparelChapter(normalized) && !section1610cExclusionFor(normalized)) regs.push(CPSC_CATEGORY_REGULATIONS.Clothing);
    return {
      certificateRequired: true,
      certificateType: certType,
      eFilingRequired: true,
      applicableRegulations: regs,
      missingInfo,
      nextActions: [
        `Reese’s Law（16 CFR Part 1263 / ANSI/UL 4200A-2023）への適合試験結果に基づき、製品本来のHTSコード（"${htsCode}"）のまま ${certType === 'unknown' ? 'GCC（大人用）またはCCC（子供用）' : certType} を発行し、CBP ACEシステムへeFilingしてください（※単体電池コード 8506 への書き換えは関税分類違反となるため不要です）。`,
        ...(isAdultToy ? [ADULT_TOY_REGULATION_NOTE] : []),
        ...(exactCategory === 'Toys' || nearMatch?.category === 'Toys'
          ? ['14 歳未満の子供の遊び道具で 16 CFR 1250 の電池の要件に合うものは、16 CFR 1263.1(c) により part 1263 の対象外です（その場合は 16 CFR 1250 を当てます）。']
          : []),
      ],
      disclaimer: DISCLAIMER,
      inputCompleteness: missingInputs.length > 0 ? 'partial' : 'complete',
      missingInputs: missingInputs.length > 0 ? missingInputs : undefined,
      clarifyingQuestions: clarifyingQuestions.length > 0 ? clarifyingQuestions : undefined,
      impactExplanation:
        missingInputs.length > 0
          ? 'ボタン電池・コイン電池使用製品のため 16 CFR Part 1263 適合証明と ACE eFiling が必須ですが、対象年齢により証明書種別（GCC vs CCC）が分かれます。'
          : undefined,
    };
  }

  // 2. 衣料（16 CFR 1610）: 一覧の完全一致の区分が Clothing・Shoes、または一覧に無く第61・62類か 16 CFR 1610.1(c) の見出し。
  //    ほかの区分（例: 6506.10 の Bicycle Helmets）は区分の判定のまま
  const section1610c = section1610cExclusionFor(normalized);
  const isApparel = exactCategory
    ? exactCategory === 'Clothing' || exactCategory === 'Shoes'
    : isWearingApparelChapter(normalized) || section1610c !== undefined;
  if (isApparel) {
    const clothingReg = CPSC_CATEGORY_REGULATIONS.Clothing;
    // CPSC の一覧は、一覧に載っているコードにだけ出典として付ける
    const listedRegs = exactCategory ? [cpscListRegulation(htsCode, exactCategory)] : [];
    const d = evaluate1610d(options);
    const askFabric = options.askFabricSpec !== false;
    const nameNotes = d.nameNote ? [d.nameNote] : [];
    // 16 CFR 1610.1(c) は年齢によらない。(c) の見出しの (d) の答えは条件に当たらないときだけのものなので、testingExemption には載せない
    const testingExemption = section1610c
      ? undefined
      : d.exemption && { ...d.exemption, enforcementDiscretion: options.targetAge === 'adult' && d.exemption.exempt };
    const cCondition = section1610c && `${section1610c.citation} の条件（${section1610c.text}）`;
    // 衣料・履物の区分の案内は 16 CFR 1610 の答えそのものなので出さない
    const nearHint = nearMatch?.category === 'Clothing' || nearMatch?.category === 'Shoes' ? [] : nearCategoryHint;

    if (options.targetAge === 'unknown') {
      // (c) の見出しは、大人なら (c) の条件、子供なら CPC で決まり、生地では答えが変わらない
      const fabric = askFabric && !section1610c ? d : undefined;
      const facts = fabric?.missingFacts.length ? `および${fabric.missingFacts.join('・')}` : '';
      return {
        certificateRequired: 'unknown',
        certificateType: 'unknown',
        eFilingRequired: false,
        applicableRegulations: [...listedRegs, clothingReg],
        testingExemption,
        missingInfo: [`対象年齢（大人用か12歳以下子供用か）${facts}の確認が必要です。`],
        nextActions: [`対象年齢層${facts}を確認して再判定してください。`, ...(section1610c ? [] : nameNotes), ...nearHint],
        disclaimer: DISCLAIMER,
        inputCompleteness: 'partial',
        missingInputs: ['targetAge', ...(fabric?.missingInputs ?? [])],
        clarifyingQuestions: [
          section1610c
            ? `この製品の対象年齢層は12歳以下の子供向けですか？それとも大人・一般向けですか？（子供用はCPC＆eFiling必須、大人用は ${section1610c.citation} の条件に当たるかで決まります）`
            : 'この衣料品の対象年齢層は12歳以下の子供向けですか？それとも大人・一般向けですか？（子供服はCPC＆eFiling必須、大人服は 16 CFR 1610.1(d) 免除該当ならGCC不要・ACE Disclaim Bとなります）',
          ...(fabric?.clarifyingQuestions ?? []),
        ],
        impactExplanation: cCondition
          ? `12歳以下向けならCPC（CCC）・eFilingが必須です。大人向けなら ${cCondition}に当たるかで決まります（当たれば 16 CFR 1610 の対象外）。`
          : '衣料品（16 CFR 1610）は、12歳以下向けなら第三者試験とCPC（CCC）・eFilingが必須ですが、大人向けで 16 CFR § 1610.1(d)（平織り2.6 oz/sq yd 以上、またはポリエステル等指定6繊維100%）に該当する場合は2016年CPSC執行裁量によりGCC発行・eFilingが免除されます。',
      };
    }

    // 2a. 子供服（12歳以下）: 1610.1(d) 試験免除の有無に関わらず、2016年執行裁量は不適用 -> CPC (CCC) & eFiling 必須。
    //     (c) の見出しでは 16 CFR 1610 が要るかが (c) の条件で決まるので、16 CFR 1610 の項目を載せず条件を書く
    if (options.targetAge === 'child') {
      const missingInputs = options.material ? [] : ['material'];
      const clarifyingQuestions = options.material
        ? []
        : ['製品の主要素材・繊維組成は何ですか？（鉛・フタル酸エステル・子供用寝間着 16 CFR 1615/1616 等の確認に必要です）'];
      return {
        certificateRequired: true,
        certificateType: 'CCC',
        eFilingRequired: true,
        applicableRegulations: [...listedRegs, ...(section1610c ? [] : [clothingReg]), CPSIA_CHILDREN_GENERAL_REGULATION],
        testingExemption,
        missingInfo: cCondition ? [`${cCondition}に当たるかで、16 CFR 1610 が要るかが決まります。`] : [],
        nextActions: section1610c
          ? [
              '12歳以下の子供向け製品として、CPSC認定第三者試験機関での試験（CPSIAの鉛・小部品等）に基づき CPC（CCC）を発行し、CBP ACEへeFilingしてください。',
              '条件に当たれば CPC に 16 CFR 1610 は要りません。当たらなければ 16 CFR 1610 も要ります。',
              ...nearHint,
            ]
          : [
              '12歳以下の子供用衣料品として、CPSC認定第三者試験機関での試験（16 CFR 1610.1(d) 免除該当生地でもCPSIA鉛・小部品等、寝間着なら 16 CFR 1615/1616）に基づき CPC（CCC）を発行し、CBP ACEへeFilingしてください。',
              ...nameNotes,
            ],
        disclaimer: DISCLAIMER,
        inputCompleteness: missingInputs.length > 0 ? 'partial' : 'complete',
        missingInputs: missingInputs.length > 0 ? missingInputs : undefined,
        clarifyingQuestions: clarifyingQuestions.length > 0 ? clarifyingQuestions : undefined,
        impactExplanation:
          missingInputs.length > 0
            ? '繊維組成および付属品（ボタン・ファスナー・プリント塗装等）により適用されるCPSIA試験項目が追加されます。'
            : undefined,
      };
    }

    // 2b. 大人の帽子・手袋・履物の見出し: 16 CFR 1610.1(c) の条件に当たるかは HTS でもこの道具の引数でも分からないので、条件と、
    //     条件に当たらないときの (d) の答えを返す
    if (section1610c) {
      const ifNot = d.exemption?.exempt
        ? `条件に当たらないときは、${d.exemption.reason}81 FR 12587 の執行裁量で GCC と eFiling は要りません（ACE Disclaim B / Intended Use Code 130.006）。`
        : d.exemption
          ? '条件に当たらないときは、16 CFR 1610.1(d) の試験の免除に当たらないので、16 CFR 1610 の試験と GCC・eFiling が要ります。'
          : `条件に当たらないときは、16 CFR 1610.1(d) の試験の免除に当たるかで決まります。${
              askFabric ? d.clarifyingQuestions.join('') : 'check_regulations に繊維の組成・生地の表面・重さを渡すと決まります。'
            }`;
      return {
        certificateRequired: 'unknown',
        certificateType: 'unknown',
        eFilingRequired: false,
        applicableRegulations: [...listedRegs, clothingReg],
        missingInfo: [`${cCondition}に当たるかで決まります。`],
        nextActions: [
          '条件に当たれば 16 CFR 1610 の対象外です。ほかに当てはまる規則が無ければ GCC は要りません（CPSC の一覧のコードなら ACE で Disclaim A を送れます。Intended Use Code も要ります）。当たらなければ 16 CFR 1610 の対象です。',
          ifNot,
          ...nameNotes,
          ...nearHint,
        ],
        disclaimer: DISCLAIMER,
        inputCompleteness: 'complete',
      };
    }

    // 2c. 大人服で 16 CFR 1610.1(d)(1) または (d)(2) の試験の免除 -> 81 FR 12587 の執行裁量で GCC & eFiling 不要 (ACE Disclaim B / IUC 130.006)
    if (testingExemption?.exempt) {
      return {
        certificateRequired: false,
        certificateType: 'none',
        eFilingRequired: false,
        applicableRegulations: [clothingReg],
        disclaimerCodeHint: 'B (Intended Use Code 130.006)',
        testingExemption,
        missingInfo: [],
        nextActions: [
          '16 CFR 1610.1(d) の試験の免除に当たる大人の衣料なので、81 FR 12587（2016年3月25日から）の執行裁量で GCC と eFiling は要りません。ACE では Disclaim B を送れます（任意。送るときは Intended Use Code 130.006 が要ります）。燃焼性の基準（16 CFR 1610）には引き続き合っている必要があります。',
        ],
        disclaimer: DISCLAIMER,
        inputCompleteness: 'complete',
      };
    }

    // 2d. 大人服で免除対象外が確定（綿混の裏起毛パーカー / 2.6 oz/sq yd 未満の薄手生地等）-> 試験 + GCC + ACE eFiling 必須
    if (testingExemption) {
      return {
        certificateRequired: true,
        certificateType: 'GCC',
        eFilingRequired: true,
        applicableRegulations: [...listedRegs, clothingReg],
        testingExemption,
        missingInfo: [],
        nextActions: [
          '16 CFR § 1610.1(d) の試験免除対象外（起毛表面生地または 2.6 oz/sq yd 未満）のため、16 CFR Part 1610 可燃性試験（Class 1 適合確認）を実施し、実試験データに基づく GCC を発行して CBP ACE へ eFiling してください。',
          ...nameNotes,
        ],
        disclaimer: DISCLAIMER,
        inputCompleteness: 'complete',
      };
    }

    // 2e. 大人服だが繊維組成・表面種別・重量が足りず免除可否が未確定（足りないものだけを挙げる）
    const facts = d.missingFacts.join('・');
    return {
      certificateRequired: 'unknown',
      certificateType: 'unknown',
      eFilingRequired: false,
      applicableRegulations: [clothingReg],
      disclaimerCodeHint:
        'B (16 CFR 1610.1(d) 免除該当時は Intended Use Code 130.006 / 免除対象外時は GCC & eFiling 必須)',
      missingInfo: [
        `大人用衣料品（16 CFR 1610）の試験・GCC免除（16 CFR § 1610.1(d) / 2016年CPSC執行裁量）に該当するか判定するため、${facts}の確認が必要です。`,
      ],
      nextActions: [`${facts}を確認して再判定してください。`],
      disclaimer: DISCLAIMER,
      inputCompleteness: 'partial',
      missingInputs: askFabric ? d.missingInputs : undefined,
      clarifyingQuestions: askFabric ? d.clarifyingQuestions : undefined,
      impactExplanation: askFabric
        ? '16 CFR 1610.1(d) の免除に当たるかで、GCC が要るか（Disclaim B か）が変わります。'
        : '16 CFR 1610.1(d) の免除に当たるかで、GCC が要るか（Disclaim B か）が変わります。check_regulations に繊維の組成・生地の表面・重さを渡すと決まります。',
    };
  }

  if (exactCategory) {
    const missingInfo: string[] = [];
    const missingInputs: string[] = [];
    const clarifyingQuestions: string[] = [];

    if (options.targetAge === 'unknown') {
      missingInfo.push('targetAge（対象年齢層）が不明です。子供向け製品か否かで適用される安全基準・証明書種別が変わります。');
      missingInputs.push('targetAge');
      clarifyingQuestions.push('この製品の対象年齢層は12歳以下の子供向けですか？それとも大人・一般向けですか？');
    }
    // 鉛・フタル酸エステルの規則は子供向けの品のものなので、大人向けでは素材を聞かない
    if (!options.material && options.targetAge !== 'adult') {
      missingInputs.push('material');
      clarifyingQuestions.push('製品の主要素材は何ですか？（例: プラスチック、金属、木材、布地など。子供向けなら鉛・フタル酸エステル等の安全基準適用確認に必要です）');
    }

    const isChild = options.targetAge === 'child';
    const certificateType: CpscCertificateCheckResult['certificateType'] =
      options.targetAge === 'unknown' ? 'unknown' : isChild ? 'CCC' : 'GCC';

    const inputCompleteness: 'complete' | 'partial' = missingInputs.length > 0 ? 'partial' : 'complete';
    const impactExplanation =
      options.targetAge === 'unknown'
        ? '対象年齢が未確定のため証明書種別を確定できません。12歳以下の子供向け製品の場合はCPSC認定第三者試験機関による適合性試験とCPC（Children’s Product Certificate）作成、および2026年7月完全義務化のeFilingが必要です。大人向けの場合は一般適合証明書(GCC)となります。'
        : missingInputs.length > 0
          ? '主要素材が未指定のため、鉛・フタル酸エステル含有量規制や可燃性試験などの個別安全規格への該当性を精緻に特定できていません。'
          : undefined;

    return {
      certificateRequired: options.targetAge === 'unknown' ? 'unknown' : true,
      certificateType,
      eFilingRequired: options.targetAge !== 'unknown',
      applicableRegulations: [
        cpscListRegulation(htsCode, exactCategory),
        cpscCategoryRegulation(exactCategory, options.targetAge),
      ],
      missingInfo,
      nextActions:
        options.targetAge === 'unknown'
          ? ['不足情報（対象年齢など）を補って再判定してください。']
          : [
              `${certificateType}を発行し、CBP ACEシステムへeFilingしてください（申告方式: フルPGAメッセージセット送信、またはCPSC Product Registry事前登録による参照送信）。`,
              ...(isAdultToy ? [ADULT_TOY_REGULATION_NOTE] : []),
            ],
      disclaimer: DISCLAIMER,
      inputCompleteness,
      missingInputs: missingInputs.length > 0 ? missingInputs : undefined,
      clarifyingQuestions: clarifyingQuestions.length > 0 ? clarifyingQuestions : undefined,
      impactExplanation,
    };
  }

  // 子供の近いコードは、一覧に無いコードの子供の答え（下の CPC）に近いコードの案内を添える
  if (nearMatch && options.targetAge !== 'child') {
    const missingInputs: string[] = [];
    const clarifyingQuestions: string[] = [];
    if (options.targetAge === 'unknown') {
      missingInputs.push('targetAge');
      clarifyingQuestions.push('この製品の対象年齢層は12歳以下の子供向けですか？それとも大人・一般向けですか？');
    }
    if (!options.material) {
      missingInputs.push('material');
      clarifyingQuestions.push('製品の主要素材は何ですか？（例: プラスチック、金属、木材、布地など）');
    }

    return {
      certificateRequired: 'unknown',
      certificateType: 'unknown',
      eFilingRequired: false,
      applicableRegulations: [
        {
          cfr: 'CPSC HTS Guidance List (2026年完全義務化施行)',
          summary: `HTSコード "${htsCode}" は完全一致しないが、同じ6桁分類 (${normalized.slice(0, 6)}) の "${nearMatch.category}" カテゴリに類似コード "${nearMatch.similarCode}" がCPSC eFiling対象HTSリストに掲載`,
          excerpt: CPSC_PDF_EXCERPT,
          sourceUrl: CPSC_PDF_SOURCE_URL,
        },
      ],
      missingInfo: [
        `HTSコード "${htsCode}" は完全一致しないが、同じ6桁分類 (${normalized.slice(0, 6)}) の "${nearMatch.category}" カテゴリにCPSC対象コード "${nearMatch.similarCode}" が存在する。個別確認を推奨。`,
      ],
      nextActions: [
        `類似カテゴリ "${nearMatch.category}" の証明書要否をCPSC公式または専門家に個別確認してください。規制対象外であることが確認できた場合は、通関ブローカーへACE免責申告（Disclaim A。Disclaimer には Intended Use Code も要ります）を指示してください。`,
      ],
      disclaimer: DISCLAIMER,
      inputCompleteness: 'partial',
      missingInputs: missingInputs.length > 0 ? missingInputs : ['exactHtsClassification'],
      clarifyingQuestions: clarifyingQuestions.length > 0 ? clarifyingQuestions : [
        `HTSコード "${htsCode}" は類似コードが見つかりました。製品の具体的な用途や仕様を教えていただけますか？`,
      ],
      impactExplanation:
        'HTSコードが完全一致せず類似カテゴリに位置しているため、CPSC規制対象か免責(Disclaimer)申告可能かの切り分けが必要です。非対象品であればACEでの免責コード申告を通関業者に指示してください。',
    };
  }

  // 4. 横断規制: CPSC重点HTSリスト外の一般品目（子供用食器 6912・子供用バッグ 4202・子供用文具等）でも 12歳以下の子供向け製品なら CPSIA (鉛・塗装等) の CPC (CCC) & eFiling 必須
  if (options.targetAge === 'child' && !/^0+$/.test(normalized)) {
    const missingInputs = options.material ? [] : ['material'];
    const clarifyingQuestions = options.material
      ? []
      : ['製品の主要素材・表面塗装の有無を教えてください（CPSIA総鉛・塗装鉛・フタル酸エステル規制の試験項目特定に必要です）。'];
    return {
      certificateRequired: true,
      certificateType: 'CCC',
      eFilingRequired: true,
      applicableRegulations: [CPSIA_CHILDREN_GENERAL_REGULATION],
      missingInfo: [],
      nextActions: [
        `HTSコード "${htsCode}" はCPSC重点HTSリスト外ですが、12歳以下の子供向け製品（Children’s Product）であるため CPSIA（総鉛含有量 15 U.S.C. § 1278a・表面塗装鉛 16 CFR 1303・トラッキングラベル等）が適用されます。CPSC認定第三者試験機関での試験に基づき CPC（CCC）を発行し、CBP ACE へ eFiling してください。`,
        ...nearCategoryHint,
      ],
      disclaimer: DISCLAIMER,
      inputCompleteness: missingInputs.length > 0 ? 'partial' : 'complete',
      missingInputs: missingInputs.length > 0 ? missingInputs : undefined,
      clarifyingQuestions: clarifyingQuestions.length > 0 ? clarifyingQuestions : undefined,
      impactExplanation:
        missingInputs.length > 0
          ? '素材・塗装仕様により追加のCPSIA試験項目（フタル酸エステル 16 CFR 1307 等）が適用される場合があります。'
          : undefined,
    };
  }

  // 年齢が分からないと、12 歳以下向けなら上の CPC（CCC）と eFiling になるので、年齢を聞く
  const askAge = options.targetAge === 'unknown' && !/^0+$/.test(normalized);
  return {
    certificateRequired: 'unknown',
    certificateType: 'unknown',
    eFilingRequired: false,
    applicableRegulations: [],
    disclaimerCodeHint: 'A (only if confirmed that no CPSC rule applies; Intended Use Code required)',
    missingInfo: [
      `HTSコード "${htsCode}" はCPSC公式HTSリストに掲載がありません。ただしこのリストは非網羅的であり、掲載が無いことは証明書不要を意味しません。`,
    ],
    nextActions: [
      'CPSC公式に個別確認してください。非規制品目であれば、ACE通関エラー防止のため免責コード（Disclaimer）での申告を通関業者へ指示してください。',
    ],
    disclaimer: DISCLAIMER,
    inputCompleteness: askAge ? 'partial' : 'complete',
    ...(askAge
      ? { missingInputs: ['targetAge'], clarifyingQuestions: ['この製品の対象年齢層は12歳以下の子供向けですか？それとも大人・一般向けですか？（子供向けなら CPSIA により CPC（CCC）と eFiling が要ります）'] }
      : {}),
    impactExplanation:
      'CPSCのeFiling重点リストには掲載がありませんが、12歳以下の子供向け製品全般や特定安全基準品目はCPSC証明書が必要です。このリストだけでは判定できません。',
  };
}

export interface CheckFdaRegulatedResult {
  fdaRegulatedLikely: boolean | 'unknown';
  fdFlag: 'FD1' | 'FD2' | 'FD3' | 'FD4' | 'none';
  possiblePrograms: string[]; // FDAプログラムコード (FOO=食品, DRU=医薬品, COS=化粧品, DEV=医療機器, TOB=タバコ, VME=動物用医薬品, FCS=食品接触物質等)
  priorNoticeMayApply: boolean;
  priorNoticeRequired?: boolean;
  matchedSubheading?: string;
  matchedChapter: string;
  confidence: 'hts-flag-match' | 'chapter-level-estimate';
  requiredActions?: string[];
  missingInfo: string[];
  nextActions: string[];
  disclaimer: string;
  inputCompleteness?: 'complete' | 'partial';
  missingInputs?: string[];
  clarifyingQuestions?: string[];
  impactExplanation?: string;
}

const DISCLAIMER_FDA =
  '本ツールは参考情報を提供するものであり、法的助言ではありません。米国CBP ACEにおけるFDA規制フラグ(FD1〜FD4)に基づく通関要件の目安です。正式な判断は米国FDA公式情報または通関士・専門家にご確認ください。';

interface FdaSubheadingRule {
  subheadings: string[]; // 4桁または6桁のプレフィックス
  programs: string[];
  fdFlag: 'FD1' | 'FD2' | 'FD3' | 'FD4';
  priorNotice: boolean;
  actionNote: string;
}

const FDA_SUBHEADING_RULES: FdaSubheadingRule[] = [
  // 医薬品
  {
    subheadings: ['3001', '3002', '3003', '3004', '3005', '3006'],
    programs: ['DRU'],
    fdFlag: 'FD2',
    priorNotice: false,
    actionNote: '【FDA医薬品 (DRU)】NDCコード取得、FDA施設登録(Facility Registration)、新薬/OTCモノグラフ適合性の確認が必須です。',
  },
  // 化粧品
  {
    subheadings: ['3303', '3304', '3305', '3307'],
    programs: ['COS'],
    fdFlag: 'FD2',
    priorNotice: false,
    actionNote: '【FDA化粧品規制 (MoCRA)】FDA施設登録および製品リスティング(Cosmetics Direct)、安全実証義務を確認してください。',
  },
  // 医療機器
  {
    subheadings: ['9018', '9019', '9020', '9021', '9022', '9025'],
    programs: ['DEV'],
    fdFlag: 'FD2',
    priorNotice: false,
    actionNote: '【FDA医療機器 (DEV)】FDA製造所登録(Device Registration)、製品リスティング(Listing)、510(k)届出または市販前承認要否を確認してください。',
  },
  // タバコ製品
  {
    subheadings: ['2401', '2402', '2403', '2404'],
    programs: ['TOB'],
    fdFlag: 'FD2',
    priorNotice: false,
    actionNote: '【FDAタバコ (TOB)】CTP（タバコ製品センター）のPMTA（市販前タバコ製品申請）適合性を確認してください。',
  },
  // 食品接触物質 (FCS) / テーブルウェア
  {
    subheadings: ['3924', '4419', '6911', '6912', '7013', '7323'],
    programs: ['FCS'],
    fdFlag: 'FD1',
    priorNotice: false,
    actionNote:
      '【FDA食品接触物質 (FCS / FD1)】完成品の食器・飲料用容器等は 21 CFR § 1.276(b)(5)(i)(A) により FDA Prior Notice（事前通知）は不要です。FDA食品接触安全基準（溶出試験・鉛・カドミウム CPG Sec. 545.400/545.450・21 CFR 175-177・BPA等）への適合確認と、ACE通関時の製造工場名・住所（FDA MID用）の提示が必要です。非食品接触用途の場合はACE Disclaimerを申告してください。',
  },
  // 香料・食品添加物原料
  {
    subheadings: ['3301', '3302'],
    programs: ['FOO'],
    fdFlag: 'FD3',
    priorNotice: true,
    actionNote: '【FDA食品用途原料 (FOO)】食品用香料・添加物として輸入する場合はPrior Notice提出が必須です。工業用・化粧品用の場合はACE Disclaimerを申告してください。',
  },
];

interface FdaChapterEntry {
  chapters: string[]; // HTS Chapter番号 (2桁、ゼロ埋め)
  programs: string[]; // FDAプログラムコード
  fdFlag: 'FD1' | 'FD2' | 'FD3' | 'FD4';
  priorNoticeMayApply: boolean;
  note?: string;
}

const FDA_CHAPTER_MAP: FdaChapterEntry[] = [
  { chapters: ['03', '04', '05'], programs: ['FOO'], fdFlag: 'FD4', priorNoticeMayApply: true },
  { chapters: ['06', '07', '08', '09', '10', '11', '12', '13', '14'], programs: ['FOO'], fdFlag: 'FD4', priorNoticeMayApply: true },
  { chapters: ['15'], programs: ['FOO'], fdFlag: 'FD4', priorNoticeMayApply: true },
  {
    chapters: ['16'],
    programs: ['FOO'],
    fdFlag: 'FD4',
    priorNoticeMayApply: true,
    note: '食肉を含む調製品はUSDA/FSISとの管轄重複あり。',
  },
  { chapters: ['17', '18', '19', '20', '21'], programs: ['FOO'], fdFlag: 'FD4', priorNoticeMayApply: true },
  {
    chapters: ['22'],
    programs: ['FOO'],
    fdFlag: 'FD4',
    priorNoticeMayApply: true,
    note: 'アルコール飲料はTTB（アルコール・タバコ税貿易管理局）との管轄重複あり。',
  },
  {
    chapters: ['23'],
    programs: ['FOO', 'VME'],
    fdFlag: 'FD4',
    priorNoticeMayApply: true,
    note: '動物飼料はFDA（動物用医薬品センター/CVM）管轄。',
  },
  { chapters: ['24'], programs: ['TOB'], fdFlag: 'FD2', priorNoticeMayApply: false },
  { chapters: ['30'], programs: ['DRU'], fdFlag: 'FD2', priorNoticeMayApply: false },
  { chapters: ['33'], programs: ['COS'], fdFlag: 'FD2', priorNoticeMayApply: false },
  {
    chapters: ['90'],
    programs: ['DEV'],
    fdFlag: 'FD2',
    priorNoticeMayApply: false,
    note: '光学・医療用機器の章。同章内でもFDA対象外品目（一般光学機器等）が混在するため個別確認が必要。',
  },
];

// HTS Chapter 2 (食肉および食用くず肉) は原則USDA/FSIS管轄でFDA対象外
const USDA_JURISDICTION_CHAPTERS = ['02'];

/** HTSコードからFDA規制対象の可能性およびCBP ACE FDフラグ(FD1〜FD4)を判定 */
export function checkFdaRegulated(options: {
  htsCode: string;
  foodContact?: boolean;
}): CheckFdaRegulatedResult {
  const htsCode = options.htsCode?.trim();
  if (!htsCode) {
    throw new Error('htsCode is required for FDA regulation check');
  }
  const normalized = normalizeHtsCode(htsCode);
  const chapter = normalized.slice(0, 2);
  const prefix4 = normalized.slice(0, 4);

  if (USDA_JURISDICTION_CHAPTERS.includes(chapter)) {
    return {
      fdaRegulatedLikely: false,
      fdFlag: 'none',
      possiblePrograms: [],
      priorNoticeMayApply: false,
      matchedChapter: chapter,
      confidence: 'chapter-level-estimate',
      missingInfo: [
        `HTS Chapter ${chapter}（食肉・食用くず肉）は原則USDA/FSIS管轄でありFDAではありません。ただし個別製品によってはFDA関与の余地もあるため確定判断は専門家へ確認してください。`,
      ],
      nextActions: ['USDA/FSISの輸入要件を確認してください。'],
      disclaimer: DISCLAIMER_FDA,
      inputCompleteness: 'complete',
    };
  }

  // 1. サブヘディング（4桁/6桁）レベルの精緻判定
  const subMatch = FDA_SUBHEADING_RULES.find((r) => r.subheadings.includes(prefix4));
  if (subMatch) {
    // 食器等の食品接触品目で、明示的に食品非接触（装飾用等）と指定されている場合はFDA対象外
    if (subMatch.programs.includes('FCS') && options.foodContact === false) {
      return {
        fdaRegulatedLikely: false,
        fdFlag: 'FD1',
        possiblePrograms: ['FCS'],
        priorNoticeMayApply: false,
        matchedSubheading: prefix4,
        matchedChapter: chapter,
        confidence: 'hts-flag-match',
        missingInfo: ['食品非接触（装飾用途等）として申告するため、ACE通関時にDisclaimer（免責申告）を提出してください。'],
        nextActions: ['通関ブローカーへACE Disclaimer（食品非接触）コードの申告を指示してください。'],
        disclaimer: DISCLAIMER_FDA,
        inputCompleteness: 'complete',
        impactExplanation:
          '食品非接触用途（装飾・ディスプレイ用等）であることが確認されたため、FDA食品安全基準は適用されません。ACE通関時のDisclaimer（免責申告：コードA）によりスムーズに通関可能です。',
      };
    }

    const isFcs = subMatch.programs.includes('FCS');
    const isFoodRaw = subMatch.fdFlag === 'FD3';
    const missingInputs: string[] = [];
    const clarifyingQuestions: string[] = [];

    if (isFcs && options.foodContact === undefined) {
      missingInputs.push('foodContact');
      clarifyingQuestions.push('この製品は飲食物に直接接触する用途（飲食・調理・保存等）ですか？それとも装飾・観賞用等の非食品用途ですか？');
    } else if (isFoodRaw && options.foodContact === undefined) {
      missingInputs.push('foodUsage');
      clarifyingQuestions.push('この製品は食品原料・調製品として使用されますか？それとも工業・化粧品用途等の非食品用途ですか？');
    }

    const inputCompleteness: 'complete' | 'partial' = missingInputs.length > 0 ? 'partial' : 'complete';
    const impactExplanation =
      isFcs && options.foodContact === undefined
        ? '本品目（FD1）は食品接触用途（飲食・調理用）である場合のみFDA食品接触物質安全基準（溶出試験等）が適用されます。装飾・工業用等の非接触用途であればACE通関時にDisclaimer（免責申告：コードA）が可能です。'
        : isFoodRaw && options.foodContact === undefined
          ? '本品目（FD3）は食品用途の場合にPrior Notice提出が必須となります。非食品用途（工業原料・化粧品等）であればACE Disclaimerが可能です。'
          : undefined;

    return {
      fdaRegulatedLikely: true,
      fdFlag: subMatch.fdFlag,
      possiblePrograms: subMatch.programs,
      priorNoticeMayApply: subMatch.priorNotice,
      priorNoticeRequired: subMatch.fdFlag === 'FD4',
      matchedSubheading: prefix4,
      matchedChapter: chapter,
      confidence: 'hts-flag-match',
      requiredActions: [subMatch.actionNote],
      missingInfo: isFcs && options.foodContact === undefined ? ['食品接触用途か否かでFDA基準適用とACE Disclaimer申告が分岐します。'] : [],
      nextActions: [
        subMatch.actionNote,
        subMatch.fdFlag === 'FD4'
          ? '【FDA Prior Notice】貨物の米国到着前にFDAへの事前通知（Prior Notice）提出および確認番号(PNC)の取得が絶対必須です。'
          : '該当FDAプログラムの具体的な登録・提出要件をFDA公式（fda.gov）または通関士にご確認ください。',
      ],
      disclaimer: DISCLAIMER_FDA,
      inputCompleteness,
      missingInputs: missingInputs.length > 0 ? missingInputs : undefined,
      clarifyingQuestions: clarifyingQuestions.length > 0 ? clarifyingQuestions : undefined,
      impactExplanation,
    };
  }

  // 2. Chapterレベルのフォールバック判定
  const entry = FDA_CHAPTER_MAP.find((e) => e.chapters.includes(chapter));
  if (!entry) {
    return {
      fdaRegulatedLikely: false,
      fdFlag: 'none',
      possiblePrograms: [],
      priorNoticeMayApply: false,
      matchedChapter: chapter,
      confidence: 'chapter-level-estimate',
      missingInfo: [],
      nextActions: [],
      disclaimer: DISCLAIMER_FDA,
      inputCompleteness: 'complete',
    };
  }

  const missingInputs: string[] = [];
  const clarifyingQuestions: string[] = [];
  if ((entry.programs.includes('FCS') || entry.fdFlag === 'FD1') && options.foodContact === undefined) {
    missingInputs.push('foodContact');
    clarifyingQuestions.push('この製品は飲食物に直接接触する用途（飲食・調理用等）で使用されますか？');
  }

  return {
    fdaRegulatedLikely: true,
    fdFlag: entry.fdFlag,
    possiblePrograms: entry.programs,
    priorNoticeMayApply: entry.priorNoticeMayApply,
    priorNoticeRequired: entry.fdFlag === 'FD4',
    matchedChapter: chapter,
    confidence: 'chapter-level-estimate',
    missingInfo: entry.note ? [entry.note] : [],
    nextActions: [
      entry.fdFlag === 'FD4'
        ? '【FDA Prior Notice】食品・飲料品等の輸入にあたり、米国到着前にFDAへの事前通知(Prior Notice)の提出が必須です。'
        : 'FDA該当プログラムの具体的な登録・提出要件をFDA公式（fda.gov）または専門家に確認してください。',
    ],
    disclaimer: DISCLAIMER_FDA,
    inputCompleteness: missingInputs.length > 0 ? 'partial' : 'complete',
    missingInputs: missingInputs.length > 0 ? missingInputs : undefined,
    clarifyingQuestions: clarifyingQuestions.length > 0 ? clarifyingQuestions : undefined,
    impactExplanation:
      missingInputs.length > 0
        ? '章レベルでの推定判定です。用途や食品接触の有無によってFDA規制要件またはACE免責の適用が分岐します。'
        : undefined,
  };
}

export interface HsCandidate {
  code: string;
  description: string;
}

/** HS コードの照合の答え（米国は手元の USITC の表、EU はモデルの EU の小包の表）。 */
export interface VerifyHsCodeResult {
  tariff: 'us' | 'eu';
  /** 入力のコードの写し。 */
  hsCode: string;
  productDescription: string;
  verified: boolean;
  matchLevel: 'exact' | '6-digit-category' | 'unmatched';
  /** 6 桁（"6912.00" の形）。 */
  sixDigit?: string;
  /** 説明（米国は公式の説明、EU は小包の表の英語の道筋）。 */
  description?: string;
  /** 公式の階層での位置（最上位の見出しから親まで。米国だけ）。"Other" のような説明だけでは分からないときの手がかり。 */
  path?: string[];
  /** 税率（米国だけ）。 */
  generalRate?: string;
  otherRate?: string;
  specialRate?: string;
  /** 表の版（EU だけ。例: XI-20261216）。 */
  tableVersion?: string;
  nearbyCandidates: HsCandidate[];
  disclaimer: string;
  source: 'usitc-hts' | 'zeiban-eu-pack';
  inputCompleteness?: 'complete' | 'partial';
  missingInputs?: string[];
  clarifyingQuestions?: string[];
  impactExplanation?: string;
}

const DISCLAIMER_USITC =
  '本ツールは米国USITC公式データによる実在確認・関税率取得であり、法的な分類判断ではありません。' +
  '最終的な分類確定にはCBPのCROSS判定検索（rulings.cbp.gov）や通関士等の専門家への確認が必要です。' +
  'なお、HTS Revision 18等の大統領布告・通商法301条（中国原産品追加関税等）に基づくChapter 99の特別追加関税は別途個別確認が必要です。';

/** 文末の区切り（: ; ,）を取る。HTS の説明は中間行が "Other:" のように終わる。 */
function tidyHts(s: string): string {
  return s.replace(/[\s:;,]+$/, '').trim();
}

/** 候補の表示用の説明。"Other" のように説明だけでは分からない行には、親の説明を添える。 */
function describeCandidate(line: HtsLine): string {
  const own = tidyHts(line.description);
  const parent = tidyHts(line.path[line.path.length - 1] ?? '');
  return /^other\b/i.test(own) && parent ? `${parent} › ${own}` : own;
}

/**
 * LLM・利用者が推論したHTSコード候補を米国USITC公式データ（HTS全件のローカルコピー）で実在確認し、関税率を取得する。
 * 率は、その行に無ければ最も近い祖先の率を継承する（10桁の行の多くは率を持たない）。
 */
export async function verifyHtsCode(options: {
  hsCode: string;
  productDescription: string;
}): Promise<VerifyHsCodeResult> {
  const hsCode = options.hsCode?.trim();
  if (!hsCode) {
    throw new Error('hsCode is required for HS code verification');
  }
  const productDescription = options.productDescription?.trim();
  if (!productDescription) {
    throw new Error('productDescription is required for HTS code verification (推論根拠の明示が必須)');
  }

  const normalized = normalizeHtsCode(hsCode);
  const line = normalized.length >= 8 ? await getHtsLine(normalized) : undefined;
  const sixDigit = normalized.length >= 6 ? formatSubheading(normalized.slice(0, 6)) : undefined;

  if (line) {
    // 8桁の行にこれより細かい行（10桁の統計細分）がある場合は、10桁の確定を促す
    const finer = line.leaf ? [] : await htsLinesUnder(normalized, { leafOnly: true, limit: 30 });
    return {
      tariff: 'us',
      hsCode,
      productDescription,
      verified: true,
      matchLevel: 'exact',
      sixDigit,
      description: line.description,
      path: line.path.map(tidyHts),
      generalRate: line.general || undefined,
      otherRate: line.other || undefined,
      specialRate: line.special || undefined,
      nearbyCandidates: finer.map((l) => ({ code: l.code, description: describeCandidate(l) })),
      disclaimer: DISCLAIMER_USITC,
      source: 'usitc-hts',
      ...(finer.length > 0
        ? {
            inputCompleteness: 'partial' as const,
            missingInputs: ['codeSubdivision'],
            clarifyingQuestions: [
              '指定されたコードには、より細かい10桁の統計細分があります。製品の詳細な素材構成比率、寸法、または特定機能（手動/電動等）を教えていただけますか？',
            ],
            impactExplanation:
              '8桁の行は実在しますが、米国の10桁統計細分が未確定です。統計細分によって一般関税率や適用される追加関税が異なる場合があります。',
          }
        : {
            inputCompleteness: 'complete' as const,
            impactExplanation: '米国USITC公式関税率表にて10桁統計細分コードの実在および一般関税率が確認されました。',
          }),
    };
  }

  const categoryLines = normalized.length >= 4 ? await htsLinesUnder(normalized.slice(0, 6), { leafOnly: true, limit: 30 }) : [];
  if (categoryLines.length > 0) {
    return {
      tariff: 'us',
      hsCode,
      productDescription,
      verified: false,
      matchLevel: '6-digit-category',
      sixDigit,
      nearbyCandidates: categoryLines.map((l) => ({ code: l.code, description: describeCandidate(l) })),
      disclaimer: DISCLAIMER_USITC,
      source: 'usitc-hts',
      inputCompleteness: 'partial',
      missingInputs: ['codeSubdivision'],
      clarifyingQuestions: [
        '正確な10桁HTS統計細分および一般関税率を特定するため、製品の詳細な素材構成比率、寸法、または特定機能（手動/電動等）を教えていただけますか？',
      ],
      impactExplanation:
        '提示されたHTSコードは6桁国際共通サブヘディングのみ合致しており、米国の10桁統計細分が未確定です。統計細分によって一般関税率や適用される追加関税が異なるため、詳細仕様の確認が必要です。',
    };
  }

  return {
    tariff: 'us',
    hsCode,
    productDescription,
    verified: false,
    matchLevel: 'unmatched',
    nearbyCandidates: [],
    disclaimer: DISCLAIMER_USITC,
    source: 'usitc-hts',
    inputCompleteness: 'partial',
    missingInputs: ['validCode'],
    clarifyingQuestions: [
      '指定されたHTSコードはUSITC公式データに見つかりませんでした。商品の素材・用途・品名から推測（lookup_hs の hsCode を省く）を実行するか、最新のHTSコード番号をご確認いただけますか？',
    ],
    impactExplanation:
      '無効または未存在のHTSコードでは通関時にCBPシステム（ACE）でエラーとなり貨物が保留されるリスクがあります。',
  };
}

/** EU の答えの、コードごとの説明（1 位は hsCode、2 位からは alternates）。 */
function euDescriptions(eu: HtsModelTariffAnswer): Map<string, string> {
  const described = new Map(eu.alternates.map((x) => [x.code, x.description]));
  described.set(eu.codes[0], eu.hsCode.description);
  return described;
}

/** 道筋（" > " 区切り）の並びに共通の、祖先の部分。 */
function commonPath(paths: string[]): string {
  const split = paths.map((p) => p.split(' > '));
  const shared: string[] = [];
  for (let i = 0; split.every((s) => i < s.length - 1 && s[i] === split[0][i]); i++) shared.push(split[0][i]);
  return shared.join(' > ');
}

/**
 * EU の CN（8 桁）・TARIC（10 桁）を、モデルの EU の小包の表で確かめる（コードを prefix として渡すと、表にあればその下の行が、無ければ空の答えが返る）。
 * 無ければ 6 桁で引き直す。候補はモデルの上位 5 件まで（表の全部ではない）。EU の公式の表（TARIC）とは照合していない。
 */
export async function verifyEuCode(options: { hsCode: string; productDescription: string }): Promise<VerifyHsCodeResult> {
  const hsCode = options.hsCode?.trim();
  if (!hsCode) throw new Error('hsCode is required for HS code verification');
  const productDescription = options.productDescription?.trim();
  if (!productDescription) throw new Error('productDescription is required for HS code verification (推論根拠の明示が必須)');
  const code = htsDigits(hsCode);
  if (![6, 8, 10].includes(code.length)) {
    throw new TradeInputError(`EU の照合の hsCode "${hsCode.slice(0, 40)}" は、6・8・10 桁の数字にしてください（CN は 8 桁、TARIC は 10 桁）`);
  }
  // 空の答え（表に無い）だけを undefined にする。そのほかの失敗（EU の小包を用意できない・モデルの故障）は、そのまま投げる
  const look = (prefix: string) =>
    classifyHts({ name: productDescription, tariff: 'eu', prefix }).then(
      (answer) => answer.tariffs.eu!,
      (e: unknown) => {
        if (!(e instanceof HtsModelNoRowsError)) throw e;
        return undefined;
      },
    );
  const candidatesOf = (eu: HtsModelTariffAnswer) => {
    const described = euDescriptions(eu);
    return eu.codes.map((c) => ({ code: c, description: described.get(c) ?? '' }));
  };
  const common = { tariff: 'eu' as const, hsCode, productDescription, disclaimer: `${DISCLAIMER_EU}表の出どころ: ${EU_SOURCE}`, source: 'zeiban-eu-pack' as const };
  const sixDigit = formatSubheading(code.slice(0, 6));

  const hit = code.length >= 8 ? await look(code) : undefined;
  if (hit) {
    const candidates = candidatesOf(hit);
    const finer = candidates.length > 1;
    return {
      ...common,
      verified: true,
      matchLevel: 'exact',
      sixDigit,
      description: finer ? commonPath(candidates.map((c) => c.description)) : hit.hsCode.description,
      tableVersion: hit.htsRelease,
      nearbyCandidates: finer ? candidates : [],
      ...(finer
        ? {
            inputCompleteness: 'partial' as const,
            missingInputs: ['codeSubdivision'],
            clarifyingQuestions: ['指定された CN の 8 桁には、より細かい TARIC の 10 桁があります。候補（nearbyCandidates）から商品に合う行を選ぶか、素材・用途などを教えていただけますか？'],
            impactExplanation: 'CN の 8 桁は表にありますが、TARIC の 10 桁が未確定です。10 桁によって、EU の措置（追加の関税・規制）が変わることがあります。',
          }
        : {
            inputCompleteness: 'complete' as const,
            impactExplanation: 'モデルの EU の表にコードがありました（EU の公式の表〔TARIC〕とは照合していません）。',
          }),
    };
  }

  const six = await look(code.slice(0, 6));
  if (six) {
    return {
      ...common,
      verified: false,
      matchLevel: '6-digit-category',
      sixDigit,
      tableVersion: six.htsRelease,
      nearbyCandidates: candidatesOf(six),
      inputCompleteness: 'partial',
      missingInputs: ['codeSubdivision'],
      clarifyingQuestions: ['指定されたコードは 6 桁だけが表に合いました。候補（nearbyCandidates）から商品に合う CN・TARIC の行を選ぶか、素材・用途などを教えていただけますか？'],
      impactExplanation: '6 桁の国際共通の号だけが合っており、CN の 8 桁・TARIC の 10 桁が未確定です。',
    };
  }

  return {
    ...common,
    verified: false,
    matchLevel: 'unmatched',
    nearbyCandidates: [],
    inputCompleteness: 'partial',
    missingInputs: ['validCode'],
    clarifyingQuestions: ['指定されたコードはモデルの EU の表に見つかりませんでした。lookup_hs の hsCode を省いて tariff: "eu" で推測するか、番号をご確認いただけますか？'],
    impactExplanation: '表に無いコードは、EU の輸入申告で使えないおそれがあります。',
  };
}

/** HS コードを照合する。tariff: us（既定）は手元の USITC の表、eu はモデルの EU の小包の表。 */
export async function verifyHsCode(options: { hsCode: string; productDescription: string; tariff?: 'us' | 'eu' }): Promise<VerifyHsCodeResult> {
  const tariff = options.tariff ?? 'us';
  if (tariff !== 'us' && tariff !== 'eu') throw new TradeInputError('照合の tariff は "us" か "eu" です（照合するコードは、どちらか 1 つの国の表のもの）。');
  const target = { hsCode: options.hsCode, productDescription: options.productDescription };
  return tariff === 'eu' ? verifyEuCode(target) : verifyHtsCode(target);
}

// ==========================================
// 3.5. 商品情報からの HTS/HSコード推測エンジン (predictHtsCode)
// ==========================================
// 品目の規則表や辞書は持たない。10桁は関税分類モデル（hts_model.ts）が決め、説明文・税率は USITC 公式 HTS 全件（hts_data.ts）から引く。
// CBP の分類判例（CROSS）は根拠として添えるだけで、答えは変えない。判例が使えないとき（準備中・該当なし）は判例なしで答える。
// 足りない情報は分岐点の質問で補う。

/** 入力の誤り（品名が無い、頭の桁の形が違う、または仮置き・不確定データの混入）。REST では 400 にする。 */
export class TradeInputError extends Error {
  readonly code: string;
  constructor(message: string, code = 'INVALID_INPUT') {
    super(message);
    this.name = 'TradeInputError';
    this.code = code;
  }
}

export interface PredictHtsOptions {
  productName: string;
  description?: string;
  material?: string;
  productCategory?: string;
  targetAge?: 'adult' | 'child' | 'unknown';
  foodContact?: boolean;
  hasBattery?: boolean;
  /** もう分かっている頭の桁（2・4・6・8・10 桁。decisionPoints の選択肢の next の値）。その下の行だけから選び直す。 */
  hsPrefix?: string;
  /** 属性の質問の答え（next の値。null は「分からない（飛ばす）」）。 */
  attrs?: Record<string, HtsAttrValue>;
  /** 外す頭の桁（「どれでもない」の next の値）。 */
  skip?: string[];
  /** 国: us（既定。米国の HTS）、eu（EU の CN・TARIC だけ）、both（米国の答えに eu を足す）。 */
  tariff?: 'us' | 'eu' | 'both';
}

/** EU の CN・TARIC の答え（モデルの EU の小包の表から。EU の公式の表とは照合していない。税率は無い）。 */
export interface PredictHtsEu {
  /** CN の 8 桁（数字だけ）。 */
  cnCode: string;
  /** TARIC の 10 桁（数字だけ）。 */
  taricCode: string;
  /** 小包の表の英語の道筋。 */
  description: string;
  /** 6 桁までの公式の日本語。 */
  descriptionJa?: string;
  /** 6 桁（"6912.00" の形）。 */
  sixDigit: string;
  /** モデルの「この 10 桁が正しい確率」（0〜100）。 */
  score: number;
  /** 6 桁の確度から（米国と同じ線）。 */
  confidence: 'high' | 'medium' | 'low';
  /** 上位の候補（最大 5 件。score は候補の中での割合）。 */
  candidates: { taricCode: string; description: string; score: number }[];
  /** 表の版（例: XI-20261216）。 */
  tableVersion: string;
  source: string;
  model: { name: string; version: string; url: string };
  /** 米国と EU で 6 桁が違うときの注意（tariff: both）。 */
  note?: string;
}

/** 候補の出どころ。model は関税分類モデル、cbp-ruling は、照会した判例にも同じ6桁を挙げたものがあること。 */
export type PredictHtsSource = 'model' | 'cbp-ruling';

export interface PredictHtsCandidate {
  htsCode: string;
  description: string;
  generalRate: string;
  score: number;
  path?: string[];
  sources?: PredictHtsSource[];
}

/** 選択肢を選んだときに、次に呼ぶ引数に重ねる値（それまでの hsPrefix・attrs・skip を合わせたもの。空の欄は出さない）。 */
export interface HtsNextArgs {
  tariff: 'us' | 'eu' | 'both';
  hsPrefix?: string;
  attrs?: Record<string, HtsAttrValue>;
  skip?: string[];
}

export interface HtsDecisionOption {
  /** 日本語があれば日本語 / 公式の英語。 */
  text: string;
  /** その区分の代表コード（属性の質問には無い）。 */
  code?: string;
  /** 代表コードの一般関税率（米国だけ）。 */
  generalRate?: string;
  next: HtsNextArgs;
}

/** モデルの候補が最初に分かれる段の質問（属性・6 桁・8 桁・10 桁）。選んだ選択肢の next を引数に重ねて再実行すると、その答えで選び直す。 */
export interface HtsDecisionPoint {
  kind: HtsModelQuestion['kind'];
  /** 国ごとの質問の国。 */
  tariff?: HtsTariff;
  question: string;
  options: HtsDecisionOption[];
  /** 「どれでもない」（選択肢の区分を外して選び直す）。 */
  noneOfThese?: { text: string; next: HtsNextArgs };
}

export interface PredictHtsRuling {
  rulingNumber: string;
  date: string;
  subject: string;
  tariffs: string[];
  url: string;
}

export interface PredictHtsEvidence {
  dataFetchedAt: string;
  /** 推測に使った関税分類モデル。htsRelease はモデルが持つ関税率表の版。 */
  model: { name: string; version: string; htsRelease: string; url: string };
  crossStatus: CrossStatus;
  crossQuery?: string;
  crossNote?: string;
  /** 手元の判例の索引を使ったときの出典の表示。 */
  attribution?: string;
  /** 照会した判例のうち、最有力の6桁を挙げているもの（上位3件）。判例は推測には使わず、根拠として見せるだけ。 */
  rulings: PredictHtsRuling[];
  /** 照会した判例のうち、別の6桁を挙げているもの（上位3件）。商品がその判例の品と同じなら、判例の側を確かめる。 */
  otherRulings?: PredictHtsRuling[];
}

/** 米国の推測の答え（tariff: us・both）。both は eu を足す。 */
export interface PredictHtsUsResult {
  tariff: 'us' | 'both';
  detectedSubheading: string;
  category: string;
  bestMatch: {
    htsCode: string;
    description: string;
    parentDescription?: string;
    path?: string[];
    generalRate: string;
    /** 率を継承した祖先のコード。その行自身の率なら無い。 */
    rateFrom?: string;
    score: number;
    confidence: 'high' | 'medium' | 'low';
    reason: string;
    cpsc?: CpscCertificateCheckResult;
    fda?: CheckFdaRegulatedResult;
  };
  candidates: PredictHtsCandidate[];
  decisionPoints?: HtsDecisionPoint[];
  evidence: PredictHtsEvidence;
  eu?: PredictHtsEu;
  disclaimer: string;
  inputCompleteness?: 'complete' | 'partial';
  missingInputs?: string[];
  clarifyingQuestions?: string[];
  impactExplanation?: string;
}

/** EU だけの答え（tariff: eu）。米国にしか無い部分（関税率表・判例・CPSC・FDA）は無い。 */
export interface PredictHtsEuOnlyResult {
  tariff: 'eu';
  /** EU の 6 桁。 */
  detectedSubheading: string;
  decisionPoints?: HtsDecisionPoint[];
  eu: PredictHtsEu;
  disclaimer: string;
  inputCompleteness?: 'complete' | 'partial';
  missingInputs?: string[];
  clarifyingQuestions?: string[];
  impactExplanation?: string;
}

export type PredictHtsResult = PredictHtsUsResult | PredictHtsEuOnlyResult;

// 信頼度の境目: モデルの「6桁までが正しい確率」（調整用の行で合わせ込んだ値）が 0.9 以上なら high、0.5 以上なら medium、それ未満は low。
const HIGH_SIX_CONFIDENCE = 0.9;
const MEDIUM_SIX_CONFIDENCE = 0.5;
/** 素材を、モデルの属性の質問が聞いているか、attrs で答えた（null の「飛ばす」も）か。そのときは自由記述の素材の質問を重ねない。 */
const materialCovered = (attrs: PredictHtsOptions['attrs'], questions: (HtsModelQuestion | undefined)[]): boolean =>
  (attrs !== undefined && Object.hasOwn(attrs, 'material')) || questions.some((q) => q?.kind === 'attribute' && q.attr === 'material');

const MATERIAL_QUESTION =
  '素材は何ですか？ material に指定して再実行すると、素材を踏まえて推測し直します（例: plastic, textile, leather, wood, ceramic, glass, metal, paper など）。PU・ビニールなどの合成皮革は、織物の基布が主体なら textile、そうでなければ plastic で、leather は本革だけです。';
const MAX_DECISION_OPTIONS = 6;
const DECISION_TEXT_LIMIT = 160;
const confidenceOf = (six: number): 'high' | 'medium' | 'low' => (six >= HIGH_SIX_CONFIDENCE ? 'high' : six >= MEDIUM_SIX_CONFIDENCE ? 'medium' : 'low');

/** EU の表の出どころ（zeiban の README の出典の表示に合わせる）。 */
const EU_SOURCE =
  '英国歳入関税庁（HMRC）の Trade Tariff の北アイルランド版（https://www.trade-tariff.service.gov.uk/。EU の CN・TARIC を北アイルランドで使う形）の表を、関税分類モデルの EU の小包に収めたもの。' +
  'Contains public sector information licensed under the Open Government Licence v3.0. EU の公式の表（TARIC）とは照合しておらず、税率は返さない。';
const DISCLAIMER_EU =
  'EU の CN・TARIC の候補は、関税分類モデルの表から出した参考で、EU の公式の表（TARIC）とは照合していません。税率は返しません。' +
  '正式な分類は、加盟国の税関の拘束的関税情報（BTI）で確かめてください。';

/**
 * 否定された語（"not ceramic", "without battery"）は商品の特徴ではないので、検索から外す。
 * 呼び出し側の LLM が "Not textile, not tin foil, not ceramic" のように書き足すことがあり、そのままだと箔や陶器の行を引いてしまう。
 */
export function stripNegations(text: string): string {
  return text.replace(/\b(?:not|no|without|excluding|except|isn't|doesn't)\b(?:\s+[a-z][a-z-]*){1,3}/gi, ' ').replace(/\bnon-[a-z]+/gi, ' ');
}

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const formatSubheading = (d6: string) => `${d6.slice(0, 4)}.${d6.slice(4, 6)}`;

/**
 * CROSS に問い合わせる語。検索は AND 条件で、語が多いと 0 件になるため、絞りながら順に試す。
 *   1. 品名の全ての語  2. 前置詞・接続詞（for, with, and など）より前の名詞句  3. その名詞句の後ろ 4・3・2・1 語
 * 品名の末尾は名詞なので、後ろから絞る（"Wooden Building Blocks for Toddlers" は "wooden building blocks" が先に試される）。
 * HTS の語彙にない語（speaker、kettle など）こそ品名の肝なので、語彙での絞り込みはしない。
 */
export function crossQueriesFor(productName: string, material?: string): string[] {
  const head = productName.split(/\b(?:for|with|without|and|in|to|by|from)\b|[,;(|]/i)[0];
  const all = queryTerms(productName).slice(0, 8);
  const noun = queryTerms(head);
  // 呼び出し側が素材を明示したら、素材つきの照会を最も具体的なものとして先頭に置く（"plastic coaster" は "coaster" の上位10件に無い 3924.10 の判例に当たる）
  const materialTerms = queryTerms(material ?? '').slice(0, 2);
  const withMaterial = materialTerms.length > 0 && noun.length > 0 ? [2, 1].map((n) => [...materialTerms, ...noun.slice(-n)].join(' ')) : [];
  return [...new Set([...withMaterial, all.join(' '), noun.slice(0, 8).join(' '), ...[4, 3, 2, 1].map((n) => noun.slice(-n).join(' '))])].filter(Boolean);
}

// 判例が挙げた古い6桁（改訂で番号が変わったもの）を、現行の6桁に振り分けるときの上限。多いと曖昧なので使わない。
const MAX_HEADING_FANOUT = 6;

/**
 * 判例が挙げたコードを、現行の木にある6桁に直す。6桁が現行に無いとき（HTS の改訂で小見出しの番号が変わった）は、現行の6桁に振り分ける。
 * 分割（9405.20 → 9405.21・9405.29）では上位5桁が保たれるので、まず上位5桁が同じ6桁へ。統合（9503.30 → 9503.00）では保たれないので、次に見出し（4桁）の下の全部へ。
 */
async function currentSixDigits(digits: string): Promise<string[]> {
  const d6 = digits.slice(0, 6);
  if ((await htsLinesUnder(d6, { limit: 1 })).length > 0) return [d6];
  const heading = await htsLinesUnder(digits.slice(0, 4), { limit: 400 });
  const children = [...new Set(heading.filter((l) => l.digits.length >= 6).map((l) => l.digits.slice(0, 6)))];
  const split = children.filter((c) => c.startsWith(digits.slice(0, 5)));
  const target = split.length > 0 ? split : children;
  return target.length > 0 && target.length <= MAX_HEADING_FANOUT ? target : [];
}

/**
 * モデルのコード（10桁）を、手元の関税率表の行に直す。統計の細分（末尾2桁）を持たない行は、表では8桁で、モデルは 00 を付けた10桁で出すので、8桁の葉も見る。
 * 表に無ければ undefined（関税率表の改訂で行が変わった）。
 */
async function modelLine(code: string): Promise<HtsLine | undefined> {
  const line = await getHtsLine(code);
  if (line || !code.endsWith('00')) return line;
  const eight = await getHtsLine(code.slice(0, 8));
  return eight?.leaf ? eight : undefined;
}

function decisionPointText(dp: HtsDecisionPoint): string {
  const all: { text: string; code?: string; generalRate?: string }[] = [...dp.options, ...(dp.noneOfThese ? [dp.noneOfThese] : [])];
  const list = all.map((o, i) => `(${i + 1}) ${o.text}${o.code ? ` [${o.code}${o.generalRate ? `, ${o.generalRate}` : ''}]` : ''}`).join(' / ');
  return `${dp.question} 選択肢: ${list}`;
}

const SKIP_ATTRIBUTE_TEXT = '分からない（飛ばす）';
const NONE_OF_THESE_TEXT = 'どれでもない（None of these）';

/** 選択肢の文: 日本語があれば日本語を先に、公式の英語を添える（空の文字列は無いとみなす）。各部分を DECISION_TEXT_LIMIT 字で切る。 */
function optionText(o: HtsModelOption): string {
  return [o.diffLabelJa || o.labelJa, o.diffLabel || o.label]
    .filter((t): t is string => !!t)
    .map((t) => truncate(t, DECISION_TEXT_LIMIT))
    .join(' / ');
}

/**
 * モデルの質問を、分岐点の質問にする。next は、今の要求の引数（base。国も）に選択肢の答えを重ねたもの。tariff は国ごとの質問の国（2 か国をまとめた質問は無し）。
 * 属性の質問は、最後に「分からない（飛ばす）」を足す。米国の 6・8・10 桁の選択肢は手元の関税率表の行に直し、表に無い行は外す（EU とまとめた質問は、モデルのコードのまま）。
 * 選択肢が 2 つ未満なら出さない。
 */
async function decisionPointFor(question: HtsModelQuestion, tariff: HtsTariff | undefined, base: HtsNextArgs): Promise<HtsDecisionPoint | undefined> {
  let options: HtsDecisionOption[];
  if (question.kind === 'attribute') {
    const attr = question.attr;
    if (!attr) return undefined;
    options = question.options
      .filter((o): o is HtsModelOption & { value: string | string[] } => o.value !== undefined)
      .slice(0, MAX_DECISION_OPTIONS)
      .map((o) => ({ text: optionText(o), next: { ...base, attrs: { ...base.attrs, [attr]: o.value } } }));
  } else if (tariff === 'us') {
    const coded = question.options.filter((o): o is HtsModelOption & { code: string; prefix: string } => !!o.code && !!o.prefix);
    const lines = await Promise.all(coded.map((o) => modelLine(o.code)));
    options = coded
      .flatMap((o, i) => {
        const line = lines[i];
        return line ? [{ text: optionText(o), code: line.code, generalRate: line.general || undefined, next: { ...base, hsPrefix: o.prefix } }] : [];
      })
      .slice(0, MAX_DECISION_OPTIONS);
  } else {
    options = question.options
      .filter((o): o is HtsModelOption & { prefix: string } => !!o.prefix)
      .slice(0, MAX_DECISION_OPTIONS)
      .map((o) => ({ text: optionText(o), ...(o.code ? { code: o.code } : {}), next: { ...base, hsPrefix: o.prefix } }));
  }
  if (options.length < 2) return undefined;
  if (question.kind === 'attribute') options.push({ text: SKIP_ATTRIBUTE_TEXT, next: { ...base, attrs: { ...base.attrs, [question.attr as string]: null } } });
  const none = question.noneOfThese;
  return {
    kind: question.kind,
    ...(tariff ? { tariff } : {}),
    question: `${question.promptJa} 選んだ選択肢の next を引数に重ねて再実行すると、その答えで選び直します。`,
    options,
    ...(none ? { noneOfThese: { text: NONE_OF_THESE_TEXT, next: { ...base, skip: [...new Set([...(base.skip ?? []), ...none.skip])] } } } : {}),
  };
}

/** EU の答えを、応答の eu にする（候補の score は、米国と同じく候補の中での割合）。 */
function euPart(eu: HtsModelTariffAnswer): PredictHtsEu {
  const mass = new Map(eu.alternates.map((x) => [x.code, x.probabilityMass]));
  mass.set(eu.codes[0], Math.max(0, 1 - eu.alternates.reduce((sum, x) => sum + x.probabilityMass, 0)));
  const described = new Map(eu.alternates.map((x) => [x.code, x.description]));
  described.set(eu.codes[0], eu.hsCode.description);
  return {
    cnCode: eu.codes[0].slice(0, 8),
    taricCode: eu.codes[0],
    description: eu.hsCode.description,
    descriptionJa: eu.hsCode.descriptionJa,
    sixDigit: formatSubheading(eu.sixDigit),
    score: Math.round(eu.confidenceScore * 1000) / 10,
    confidence: confidenceOf(eu.sixDigitConfidence),
    candidates: eu.codes.slice(0, 5).map((code) => ({ taricCode: code, description: described.get(code) ?? '', score: Math.round((mass.get(code) ?? 0) * 1000) / 10 })),
    tableVersion: eu.htsRelease,
    source: EU_SOURCE,
    model: { name: HTS_MODEL_NAME, version: HTS_MODEL_VERSION, url: HTS_MODEL_HOMEPAGE },
  };
}

/** EU だけの答え（判例・CPSC・FDA・手元の関税率表は使わない。確かめるのは、分岐点の質問と素材だけ）。 */
async function predictEuOnly(options: PredictHtsOptions, answer: HtsModelAnswer, base: HtsNextArgs): Promise<PredictHtsEuOnlyResult> {
  const model = answer.tariffs.eu!;
  const eu = euPart(model);
  const question = model.questions[0];
  const decision = question ? await decisionPointFor(question, 'eu', base) : undefined;
  const missingInputs: string[] = [];
  const clarifyingQuestions: string[] = [];
  if (decision && (question?.ask || eu.confidence === 'low')) {
    missingInputs.push('classificationDetail');
    clarifyingQuestions.push(decisionPointText(decision));
  }
  if (eu.confidence !== 'high' && !options.material?.trim() && !materialCovered(options.attrs, [question])) {
    missingInputs.push('material');
    clarifyingQuestions.push(MATERIAL_QUESTION);
  }
  return {
    tariff: 'eu',
    detectedSubheading: eu.sixDigit,
    decisionPoints: decision ? [decision] : undefined,
    eu,
    disclaimer: DISCLAIMER_EU,
    inputCompleteness: missingInputs.length > 0 ? 'partial' : 'complete',
    missingInputs: missingInputs.length > 0 ? missingInputs : undefined,
    clarifyingQuestions: clarifyingQuestions.length > 0 ? clarifyingQuestions : undefined,
    impactExplanation:
      missingInputs.length > 0
        ? `一部の情報（${missingInputs.join('、')}）が未指定のため、暫定的な CN・TARIC の候補を示しています。区分と素材で、CN の 8 桁と TARIC の 10 桁が変わります。`
        : '商品の情報から、CN・TARIC の候補を特定しました。',
  };
}

/**
 * 商品情報（商品名・説明・素材など。英語でも日本語でもよい）から、米国の10桁HTSコード候補・関税率・規制要件を推測する（tariff で EU の CN・TARIC も）。
 * 10桁は関税分類モデル（hts_model.ts）が決める。説明文・税率は USITC 公式の関税率表（最新の版）から引き、CBP の分類判例は根拠として添える。
 */
export async function predictHtsCode(options: PredictHtsOptions & { tariff?: 'us' | 'both' }): Promise<PredictHtsUsResult>;
export async function predictHtsCode(options: PredictHtsOptions & { tariff: 'eu' }): Promise<PredictHtsEuOnlyResult>;
export async function predictHtsCode(options: PredictHtsOptions): Promise<PredictHtsResult>;
export async function predictHtsCode(options: PredictHtsOptions): Promise<PredictHtsResult> {
  const productName = options.productName?.trim();
  if (!productName) {
    throw new TradeInputError('productName is required for HTS code prediction');
  }
  const prefix = options.hsPrefix?.replace(/[.\s]/g, '') ?? '';
  if (!/^(\d{2}){0,5}$/.test(prefix)) {
    throw new TradeInputError('hsPrefix は 2・4・6・8・10 桁の数字で指定してください（decisionPoints の選択肢の next の値）。');
  }
  const tariff = options.tariff ?? 'us';
  if (tariff === 'both' && prefix.length >= 8) {
    throw new TradeInputError('hsPrefix の 8 桁から先は国ごとに違うので、tariff に国を 1 つ選んでください（us か eu）。');
  }
  // 否定された語（"not ceramic"）は商品の特徴ではないので、モデルに渡す文から外す。外したあとに残る句読点の並び（" , , ."）は 1 つにまとめる
  const clean = (v?: string) =>
    v
      ? stripNegations(v)
          // 後読みで、空白の並びの先頭からだけ試す（無いと、並びの途中の字ごとに最後まで読み、長い空白で二乗の時間になる。結果は同じ）
          .replace(/(?<!\s)\s+([,.;])/g, '$1')
          .replace(/([,.;])[,.;]+/g, '$1')
          .replace(/\s+/g, ' ')
          .trim() || undefined
      : undefined;

  const classify = (countries: HtsTariff | HtsTariff[]) =>
    classifyHts({
      name: clean(productName) ?? productName,
      material: clean(options.material),
      categories: clean(options.productCategory),
      description: clean(options.description),
      prefix: prefix || undefined,
      skip: options.skip,
      attrs: options.attrs,
      tariff: countries,
    }).catch((e: unknown) => {
      if (!(e instanceof HtsModelInputError)) throw e;
      // 頼みの誤り（知らない属性・値、hsPrefix と skip で行が残らない）は、利用者の入力の誤り
      throw new TradeInputError(e.message);
    });
  // next の土台: 今の要求の引数（空の欄は出さない）と、国
  const baseFor = (country: HtsNextArgs['tariff']): HtsNextArgs => ({
    tariff: country,
    ...(prefix ? { hsPrefix: prefix } : {}),
    ...(options.attrs && Object.keys(options.attrs).length ? { attrs: options.attrs } : {}),
    ...(options.skip?.length ? { skip: options.skip } : {}),
  });
  if (tariff === 'eu') return predictEuOnly(options, await classify('eu'), baseFor('eu'));

  // 1. モデルの答えと、根拠に添える判例を並行して取る（判例の索引は英語なので、英語の語が無い品名では引かない）
  const [answer, cross] = await Promise.all([
    classify(tariff === 'both' ? ['us', 'eu'] : 'us'),
    hasEnglishWords(productName)
      ? lookupCrossRulings(crossQueriesFor(productName, options.material))
      : Promise.resolve<CrossLookup>({ status: 'no_rulings', rulings: [] }),
  ]);
  // classifyHts は、頼んだ国の答えを必ず入れる（無ければ失敗する）
  const model = answer.tariffs.us!;

  // 2. モデルの候補（10桁）を、手元の関税率表（最新の版）の行に直す。表に無いコード（改訂で行が変わった）は飛ばす
  const mass = new Map(model.alternates.map((x) => [x.code, x.probabilityMass]));
  mass.set(model.codes[0], Math.max(0, 1 - model.alternates.reduce((sum, x) => sum + x.probabilityMass, 0)));
  const tableLines = await Promise.all(model.codes.map((code) => modelLine(code)));
  const ranked = model.codes.flatMap((code, i) => (tableLines[i] ? [{ code, line: tableLines[i] as HtsLine }] : []));
  const bestLine = ranked[0]?.line;
  if (!bestLine) {
    throw new Error(
      `関税分類モデルの候補が、手元の関税率表に1つもありません（モデルの版 ${model.htsRelease}。関税率表の改訂にモデルが追いついていない可能性があります）。`,
    );
  }
  const best6 = ranked[0].code.slice(0, 6);
  // モデルの1位が表に無く、次の候補に落としたときは、モデルの確度を当てにしない
  const fellBack = ranked[0].code !== model.codes[0];

  // 3. 信頼度: モデルの「6桁までが正しい確率」から。0.9 以上は high、0.5 以上は medium
  const sixConfidence = fellBack ? 0 : model.sixDigitConfidence;
  const confidence = confidenceOf(sixConfidence);

  // 4. 判例: 推測には使わない。最有力の6桁を挙げているものを根拠に、別の6桁を挙げているものを「別の判例」として見せる
  //    判例が挙げた古いコード（改訂で番号が変わったもの）は、現行の6桁に直してから比べる。判例番号の無い判例（URL が空）は出さない
  const citedSix = new Map<CrossRuling, Set<string>>();
  await Promise.all(
    cross.rulings.map(async (r) => {
      citedSix.set(r, new Set((await Promise.all(r.tariffs.map((t) => currentSixDigits(t)))).flat()));
    }),
  );
  const agrees = (r: CrossRuling, d6: string) => citedSix.get(r)?.has(d6) ?? false;
  const cited = cross.rulings.filter((r) => r.url);
  const supportingRulings = cited.filter((r) => agrees(r, best6)).slice(0, 3);
  const otherRulings = cited.filter((r) => !agrees(r, best6)).slice(0, 3);

  // 5. 候補: モデルの上位（10桁の行）。score は候補の中での割合
  const candidates: PredictHtsCandidate[] = ranked.slice(0, 5).map(({ code, line }) => ({
    htsCode: line.code,
    description: describeCandidate(line),
    generalRate: line.general || 'N/A',
    score: Math.round((mass.get(code) ?? 0) * 1000) / 10,
    path: line.path.map(tidyHts),
    sources: cross.rulings.some((r) => agrees(r, code.slice(0, 6))) ? ['model', 'cbp-ruling'] : ['model'],
  }));

  // 6. 分岐点: モデルの候補が最初に分かれる段の質問（属性・6 桁・8 桁・10 桁）。2 か国の答えに、まとめた 6 桁の質問があればそれだけ。
  //    無ければ、米国、EU の順に国ごとの最初の質問（米国の質問はモデルの1位を前提にしているので、1位を飛ばしたときは出さない）。
  //    利用者に確かめるよう促す（missingInputs・clarifyingQuestions に入れる）のは、モデルが「聞いたほうがよい」と印を付けたときと、確度が low のときだけ
  const asked: { question: HtsModelQuestion; tariff?: HtsTariff }[] = answer.questions.length
    ? [{ question: answer.questions[0] }]
    : [
        ...(fellBack || !model.questions[0] ? [] : [{ question: model.questions[0], tariff: 'us' as const }]),
        ...(answer.tariffs.eu?.questions[0] ? [{ question: answer.tariffs.eu.questions[0], tariff: 'eu' as const }] : []),
      ];
  const decisions = (await Promise.all(asked.map(async (a) => ({ ...a, point: await decisionPointFor(a.question, a.tariff, baseFor(a.tariff ?? 'both')) })))).filter(
    (d): d is typeof d & { point: HtsDecisionPoint } => !!d.point,
  );

  // 9. CPSC・FDA の判定（最有力のコードで）
  const category = tidyHts(bestLine.path[0] ?? bestLine.description);
  const [cpscRes, fdaRes] = await Promise.all([
    checkCpscCertificate({
      htsCode: bestLine.code,
      targetAge: options.targetAge || 'unknown',
      material: options.material,
      askFabricSpec: false,
    }),
    Promise.resolve(
      checkFdaRegulated({
        htsCode: bestLine.code,
        foodContact: options.foodContact,
      }),
    ),
  ]);

  // 10. 不足情報: 分岐点の質問と、CPSC・FDA の判定が実際に必要とした情報（キーワードでの推測はしない）
  const missingInputs: string[] = [];
  const clarifyingQuestions: string[] = [];
  const addMissing = (inputs?: string[], questions?: string[]) => {
    for (const m of inputs ?? []) if (m !== 'exactHtsClassification' && !missingInputs.includes(m)) missingInputs.push(m);
    for (const q of questions ?? []) if (!clarifyingQuestions.includes(q)) clarifyingQuestions.push(q);
  };
  for (const d of decisions) {
    if (!d.question.ask && confidence !== 'low') continue;
    if (!missingInputs.includes('classificationDetail')) missingInputs.push('classificationDetail');
    clarifyingQuestions.push(decisionPointText(d.point));
  }
  addMissing(cpscRes.missingInputs, cpscRes.clarifyingQuestions);
  addMissing(fdaRes.missingInputs, fdaRes.clarifyingQuestions);
  // 確度が高くなく、素材が未指定のとき: 素材を指定すると、素材を踏まえて推測し直せる（同じ品名でも素材で章が分かれる。例: plastic coaster は 3924.10、textile coaster は 6304.93）
  //   CPSC が同じ素材を尋ねているときは、質問を1つにまとめる（CPSC の理由は impactExplanation に残る）
  if (confidence !== 'high' && !options.material?.trim() && !materialCovered(options.attrs, decisions.map((d) => d.question))) {
    if (!missingInputs.includes('material')) missingInputs.push('material');
    for (let i = clarifyingQuestions.length - 1; i >= 0; i--) if (clarifyingQuestions[i].startsWith('製品の主要素材は何ですか')) clarifyingQuestions.splice(i, 1);
    clarifyingQuestions.push(MATERIAL_QUESTION);
  }

  let impactExplanation: string;
  if (missingInputs.length > 0) {
    const impacts: string[] = [];
    if (missingInputs.includes('classificationDetail')) {
      impacts.push('候補が公式の階層の途中で分かれており、どの区分に当たるかで10桁のコードと一般関税率が変わる');
    }
    if (missingInputs.includes('material')) {
      impacts.push('素材の違いによりHTSコードおよび一般関税率が大きく変動（例: 0%〜20%以上）');
    }
    if (missingInputs.includes('targetAge')) {
      impacts.push('12歳以下向けの場合はCPSC子供向け製品証明書(CPC)および2026年7月義務化eFilingが必須');
    }
    if (missingInputs.includes('foodContact')) {
      impacts.push('食品接触用途の場合はFDA食品安全基準適用、非接触の場合はACE免責(Disclaimer)申告が可能');
    }
    impactExplanation = `一部の情報（${missingInputs.join('、')}）が未指定のため、暫定的なHTSコード候補を提示しています。${
      impacts.length > 0 ? `実務上、【${impacts.join('、')}】という重大な分岐が生じるため、` : ''
    }正確な関税率算出および通関規制判定には追加情報の確認を強く推奨します。`;
  } else {
    impactExplanation = '製品情報（素材・対象年齢・用途等）が十分に提供されており、高確度なHTSコード候補および規制要件を特定しました。';
  }

  const reasonParts = [
    `関税分類モデル（${HTS_MODEL_NAME} ${HTS_MODEL_VERSION}）が商品名・説明から${formatSubheading(best6)}を最有力としました（6桁の確度 ${sixConfidence.toFixed(2)}）`,
    prefix ? `指定された頭の桁（${prefix}）の下から選びました` : undefined,
    fellBack
      ? `モデルの1位（${model.codes[0]}）は手元の関税率表に無いため（モデルの版 ${model.htsRelease}）、表にある次の候補を示しています。確度は当てになりません`
      : undefined,
    cross.status === 'ok'
      ? `CBP分類判例${cross.rulings.length}件のうち${cross.rulings.filter((r) => agrees(r, best6)).length}件が同じ6桁です`
      : cross.status === 'no_rulings'
        ? 'CBP分類判例には該当がありませんでした'
        : 'CBP分類判例は参照できませんでした',
  ].filter((p): p is string => !!p);
  const toRuling = (r: CrossRuling): PredictHtsRuling => ({ rulingNumber: r.rulingNumber, date: r.date, subject: r.subject, tariffs: r.tariffs, url: r.url });

  // EU（tariff: both）。米国と 6 桁が違えば、注意を添える
  let eu: PredictHtsEu | undefined;
  if (answer.tariffs.eu) {
    eu = euPart(answer.tariffs.eu);
    if (eu.sixDigit !== formatSubheading(best6)) eu.note = `米国と EU で 6 桁が違います（米国 ${formatSubheading(best6)}、EU ${eu.sixDigit}）。商品に合う方を確かめてください。`;
  }

  return {
    tariff: tariff === 'both' ? 'both' : 'us',
    detectedSubheading: formatSubheading(best6),
    category,
    bestMatch: {
      htsCode: bestLine.code,
      description: bestLine.description,
      parentDescription: bestLine.path.map(tidyHts).join(' › ') || undefined,
      path: bestLine.path.map(tidyHts),
      generalRate: bestLine.general || 'N/A',
      rateFrom: bestLine.rateFrom,
      score: fellBack ? 0 : Math.round(model.confidenceScore * 1000) / 10,
      confidence,
      reason: `${reasonParts.join('。')}。`,
      cpsc: cpscRes,
      fda: fdaRes,
    },
    candidates,
    decisionPoints: decisions.length > 0 ? decisions.map((d) => d.point) : undefined,
    evidence: {
      dataFetchedAt: (await htsDataInfo()).fetchedAt,
      model: { name: HTS_MODEL_NAME, version: HTS_MODEL_VERSION, htsRelease: model.htsRelease, url: HTS_MODEL_HOMEPAGE },
      crossStatus: cross.status,
      crossQuery: cross.query,
      crossNote: cross.error,
      attribution: cross.status === 'ok' ? CROSS_INDEX_ATTRIBUTION : undefined,
      rulings: supportingRulings.map(toRuling),
      otherRulings: otherRulings.length > 0 ? otherRulings.map(toRuling) : undefined,
    },
    eu,
    disclaimer: eu ? `${DISCLAIMER_USITC}${DISCLAIMER_EU}` : DISCLAIMER_USITC,
    inputCompleteness: missingInputs.length > 0 ? 'partial' : 'complete',
    missingInputs: missingInputs.length > 0 ? missingInputs : undefined,
    clarifyingQuestions: clarifyingQuestions.length > 0 ? clarifyingQuestions : undefined,
    impactExplanation,
  };
}

// ==========================================
// 4. 統合商品コンプライアンス判定 (checkProductCompliance)
// ==========================================

const DISCLAIMER_COMPLIANCE =
  '本判定結果は参考情報を提供するものであり、法的助言・通関確定情報ではありません。正式な判断は米国CBP、FDA、CPSC公式情報および通関士・弁護士等の専門家にご確認ください。' +
  '原産国に応じた追加関税（Section 301追加関税、アンチダンピング税/相殺関税等）は本ツールの対象外であり、別途個別に確認が必要です。';

export interface CheckProductComplianceOptions {
  url?: string;
  productName?: string;
  description?: string;
  htsCode?: string;
  targetAge?: 'adult' | 'child' | 'unknown';
  material?: string;
  productCategory?: string;
  foodContact?: boolean;
  hasBattery?: boolean;
  batteryType?: 'button_coin' | 'other';
  fabricSurface?: 'plain' | 'raised';
  fabricWeightOzPerSqYd?: number;
  /** 前の応答の decisionPoints の選択肢の next の値（hsPrefix・attrs・skip）。HTS の推測をその答えで選び直す */
  hsPrefix?: string;
  attrs?: Record<string, HtsAttrValue>;
  skip?: string[];
  /** 国: us（既定。HTS・CPSC・FDA）、eu（CN・TARIC の推測と、EUDR の対象か）、both（米国の答えに EU を足す） */
  tariff?: 'us' | 'eu' | 'both';
}

export interface CheckProductComplianceResult {
  product: {
    name?: string;
    description?: string;
    url?: string;
    detectedCategory?: string;
    targetAge: 'adult' | 'child' | 'unknown';
    material?: string;
    htsCode?: string;
    /** EUDR の判定に使った番号（推測した CN の 8 桁。htsCode があれば、その共通の 6 桁か 4 桁。tariff: eu・both） */
    cnCode?: string;
  };
  overallStatus: 'action_required' | 'potential_action_required' | 'likely_exempt' | 'needs_more_info';
  summary: string;
  inputCompleteness?: 'complete' | 'partial';
  missingInputs?: string[];
  /** 不足情報がある場合のみ設定。LLMがユーザーへ確認すべき質問リスト。 */
  clarifyingQuestions?: string[];
  impactExplanation?: string;
  htsVerification?: VerifyHsCodeResult;
  htsPrediction?: PredictHtsResult;
  fda?: CheckFdaRegulatedResult;
  cpsc?: CpscCertificateCheckResult;
  /** EU の森林破壊防止規則の対象か（tariff: eu・both） */
  eudr?: CheckEudrResult;
  actionPlan: string[];
  disclaimer: string;
  /** 商品ページ（url）を読めなかった・EUDR を判定できなかった（tariff: both）ときの知らせ */
  warnings?: string[];
}

/** 米国の答えだけか、米国の答えに EU を足したもの（tariff: us・both）。推測は米国の形 */
export type CheckProductComplianceUsResult = CheckProductComplianceResult & { htsPrediction?: PredictHtsUsResult };

const DISCLAIMER_COMPLIANCE_EU = 'EU について見ているのは、CN・TARIC の候補と、EUDR の対象かだけです。ほかの EU の規則・関税は見ていません。';

type OverallStatus = 'action_required' | 'potential_action_required' | 'likely_exempt';
const EUDR_OVERALL: Record<CheckEudrResult['status'], OverallStatus> = {
  in_scope: 'action_required',
  needs_confirmation: 'potential_action_required',
  out_of_scope: 'likely_exempt',
  not_listed: 'likely_exempt',
};

/**
 * EU の番号で EUDR を判定する。番号は、渡された HTS コードの共通の桁（given）があればそれ、無ければ推測の 1 位。
 * 番号が確かでなければ、対象・対象外と言い切らず、番号の確認を求める。
 */
function eudrOfProduct(eu: PredictHtsEu | undefined, given: string | undefined): {
  eudr: CheckEudrResult;
  overallStatus: OverallStatus;
  summary: string;
  missingInputs: string[];
  clarifyingQuestions: string[];
} {
  const found = checkEudr({ cnCode: given ?? eu!.cnCode });
  const spaced = (code: string) => code.replace(/^(\d{4})(\d{2})(\d{2})?$/, (_, a, b, c) => [a, b, c].filter(Boolean).join(' '));
  const touches = (code: string) => checkEudr({ cnCode: code }).status !== 'not_listed';
  const RECLASSIFY = '商品の素材・用途を教えてください（htsPrediction.decisionPoints の選択肢の next でも選び直せます）。';
  const unsettled = ((): string | undefined => {
    if (given) {
      return found.status === 'not_listed' && eu && eu.confidence !== 'low' && touches(eu.cnCode)
        ? `渡された HTS コードの ${spaced(given)} は EUDR の附属書 I にありませんが、商品の説明から推測した CN ${spaced(eu.cnCode)} は関わります。どちらの番号が商品に合いますか？`
        : undefined;
    }
    if (!eu) return undefined;
    if (eu.confidence === 'low') return `EU の番号（CN ${spaced(eu.cnCode)}）は確度が低いので、EUDR の答えも確かではありません。${RECLASSIFY}`;
    if (found.status !== 'not_listed') return undefined;
    // 確度は 6 桁までのもので、8 桁がどちらかは表さない。同じ 6 桁に対象の行があれば、確度に関わらず 8 桁を確かめる
    const sibling = checkEudr({ cnCode: eu.cnCode.slice(0, 6) }).narrowerRows;
    if (sibling) return `推測した CN ${spaced(eu.cnCode)} は EUDR の附属書 I にありませんが、同じ 6 桁の ${sibling.map((r) => `${r.code}（${r.description}）`).join('・')}は載っています。商品の CN の 8 桁はどちらですか？`;
    const listed = [...new Set(eu.candidates.map((c) => c.taricCode.slice(0, 8)))].filter(touches);
    return eu.confidence !== 'high' && listed.length > 0
      ? `EU の番号の 1 位（CN ${spaced(eu.cnCode)}）は EUDR の附属書 I にありませんが、候補の CN ${listed.map(spaced).join('・')} は関わります。${RECLASSIFY}`
      : undefined;
  })();
  // eudr の欄だけを読んでも、対象・対象外と読ませない
  const eudr: CheckEudrResult = unsettled
    ? {
        ...found,
        status: 'needs_confirmation',
        inputCompleteness: 'partial',
        missingInputs: [...new Set(['cnCode', ...(found.missingInputs ?? [])])],
        clarifyingQuestions: [unsettled, ...(found.clarifyingQuestions ?? [])],
        impactExplanation: unsettled,
        nextActions: ['EU の番号（CN の 8 桁）が分かったら、check_regulations（agencies: ["eudr"]）か POST /trade/eudr-check の cnCode に渡して判定してください。', ...found.nextActions],
      }
    : found;
  const rows = [...eudr.matches, ...(eudr.narrowerRows ?? [])];
  return {
    eudr,
    overallStatus: EUDR_OVERALL[eudr.status],
    summary: unsettled
      ? 'EU の森林破壊防止規則（EUDR）は、EU の番号の確認が必要'
      : eudr.status === 'in_scope'
        ? `EU の森林破壊防止規則（EUDR）の対象（産品は${rows[0].commodityJa}）`
        : eudr.status === 'needs_confirmation'
          ? `EU の森林破壊防止規則（EUDR）の対象かの確認が必要（附属書 I の ${rows.map((r) => r.code).join('・')}）`
          : 'EU の森林破壊防止規則（EUDR）の附属書 I に無い品',
    missingInputs: [...(unsettled ? ['classificationDetail'] : []), ...(eudr.missingInputs ?? [])],
    clarifyingQuestions: eudr.clarifyingQuestions ?? [],
  };
}

function buildIntegratedActionPlan(
  htsResult: VerifyHsCodeResult,
  fdaResult: CheckFdaRegulatedResult,
  cpscResult: CpscCertificateCheckResult,
): {
  overallStatus: 'action_required' | 'potential_action_required' | 'likely_exempt';
  summary: string;
  actionPlan: string[];
} {
  const actionPlan: string[] = [];
  const summaryParts: string[] = [];
  let isActionRequired = false;
  let isPotentialAction = false;

  // CPSCチェック
  if (cpscResult.eFilingRequired || cpscResult.certificateRequired === true) {
    isActionRequired = true;
    summaryParts.push(`CPSC規制対象 (${cpscResult.certificateType}証明書作成 & eFiling電子申告が完全義務化)`);
    if (cpscResult.certificateType === 'CCC') {
      actionPlan.push('【CPSC CCC】12歳以下の子供向け製品として、CPSC認定の第三者試験機関による適合性試験を実施してください（小部品誤飲・窒息ハザード試験 16 CFR 1501 を含む）。');
      actionPlan.push('【CPSC CCC】試験結果に基づき Children’s Product Certificate (CCC) を作成・発行してください。');
    } else if (cpscResult.certificateType === 'GCC') {
      actionPlan.push('【CPSC GCC】一般製品安全基準への適合性を確認し、General Certificate of Conformity (GCC) を作成・発行してください。');
    }
    if (cpscResult.eFilingRequired) {
      actionPlan.push('【CPSC eFiling（完全義務化）】米国税関(CBP) ACEシステムへの輸入通関申告時に証明書データを電子申告してください（申告方式: フルPGAメッセージセット送信、またはCPSC Product Registry事前登録による参照送信）。');
    }
    for (const reg of cpscResult.applicableRegulations) {
      actionPlan.push(`【適用規格】${reg.cfr}: ${reg.summary}`);
    }
  } else if (cpscResult.certificateRequired === false && cpscResult.testingExemption?.enforcementDiscretion) {
    summaryParts.push('CPSC大人服試験・GCC免除対象 (16 CFR 1610.1(d) / ACE Disclaim B: 130.006)');
    actionPlan.push(...cpscResult.nextActions);
  } else if (cpscResult.certificateRequired === 'unknown' && cpscResult.missingInfo.length > 0) {
    isPotentialAction = true;
    // 帽子・手袋・履物の見出しで確かめるのは、大人なら 16 CFR 1610.1(c) の条件（聞ける引数が無い）、年齢が不明なら年齢だけ
    const section1610c = section1610cExclusionFor(htsResult.hsCode);
    summaryParts.push(
      !section1610c
        ? 'CPSC個別確認推奨（類似コード・生地仕様または対象年齢の確定が必要）'
        : cpscResult.missingInputs?.length
          ? 'CPSC個別確認推奨（対象年齢の確定が必要）'
          : `CPSC個別確認推奨（${section1610c.citation} の条件の確認が必要）`,
    );
    actionPlan.push(...cpscResult.nextActions);
  }

  // FDAチェック (FD1〜FD4フラグ連動)
  if (fdaResult.fdaRegulatedLikely === true) {
    isActionRequired = true;
    const progs = fdaResult.possiblePrograms.join('/');
    summaryParts.push(`FDA規制対象 (${fdaResult.fdFlag || 'PGA'} - ${progs} プログラム管轄)`);

    if (fdaResult.fdFlag === 'FD4' || fdaResult.priorNoticeRequired) {
      actionPlan.push('【FDA Prior Notice (FD4)】食品・飲料品等の輸入にあたり、米国到着前にFDAへの事前通知(Prior Notice)の提出および確認番号(PNC)の取得が絶対必須です。');
    } else if (fdaResult.priorNoticeMayApply) {
      actionPlan.push('【FDA Prior Notice (FD3)】食品用途原料・調製品に該当する場合、米国到着前にFDAへの事前通知(Prior Notice)が必要です。');
    }

    if (fdaResult.possiblePrograms.includes('COS')) {
      actionPlan.push('【FDA 化粧品規制 (MoCRA)】FDA施設登録および製品リスト提出(Cosmetics Direct)要件を確認してください。');
    }
    if (fdaResult.possiblePrograms.includes('DEV')) {
      actionPlan.push('【FDA 医療機器】FDA施設登録(Device Registration)および製品リスティング(Listing)、510(k)等の要否を確認してください。');
    }
    if (fdaResult.possiblePrograms.includes('DRU')) {
      actionPlan.push('【FDA 医薬品】NDCコードの取得、製造所登録、新薬/OTCモノグラフ適合性を確認してください。');
    }
    if (fdaResult.possiblePrograms.includes('FCS') || fdaResult.fdFlag === 'FD1') {
      actionPlan.push(
        '【FDA 食品接触物質 (FCS)】完成品の食器・調理器具等は 21 CFR § 1.276(b)(5)(i)(A) により Prior Notice は不要ですが、FDA食品接触安全基準（溶出試験等）への適合確認と製造工場名・住所（FDA MID用）の提示が必要です。非食品接触用途の場合は通関業者へACE免責（Disclaimer）申告を指示してください。',
      );
    }

    actionPlan.push(...fdaResult.nextActions);
  } else if (fdaResult.fdFlag === 'FD1') {
    actionPlan.push(...fdaResult.nextActions);
  }

  // HTS実在確認 & 関税情報
  if (htsResult.verified) {
    if (htsResult.generalRate) {
      actionPlan.push(`【関税情報】USITC一般関税率: ${htsResult.generalRate} (品目: ${htsResult.description || ''})`);
    }
    actionPlan.push('【追加関税確認】HTS Revision 18等の大統領布告（PP 11059等）や通商法301条（中国原産品追加関税等）に基づくChapter 99の特別追加関税の適用有無を通関士にご確認ください。');
  } else {
    isPotentialAction = true;
    actionPlan.push(`【HTS確認】HTSコード "${htsResult.hsCode}" は完全一致していません。近傍コードを確認の上、通関士等へ分類確定を依頼してください。`);
  }

  const overallStatus: 'action_required' | 'potential_action_required' | 'likely_exempt' =
    isActionRequired ? 'action_required' : isPotentialAction ? 'potential_action_required' : 'likely_exempt';

  if (actionPlan.length === 0) {
    summaryParts.push('一般品目（現行のFDA/CPSC主要eFiling規制リスト外）');
    actionPlan.push('一般的な米国通関手続き（インボイス、パッキングリスト、原産地証明等）に従って輸出申告を行ってください。');
  }

  return {
    overallStatus,
    summary: summaryParts.join(' / ') || '一般品目',
    actionPlan,
  };
}

/**
 * 商品情報（URL または 商品名・説明・素材など）から、HTS実在検証・FDA規制判定・CPSC証明書/eFiling判定を一連のパイプラインとして一括実行。
 * HTSコードが未指定なら predictHtsCode で推測する。確度が低い・推測できないときは、既定のコードで進めず確認質問を返す。
 * tariff が eu なら米国の判定の代わりに、both なら加えて、EU の番号を推測して EUDR の対象かを判定する。
 */
export async function checkProductCompliance(options: CheckProductComplianceOptions & { tariff?: 'us' | 'both' }): Promise<CheckProductComplianceUsResult>;
export async function checkProductCompliance(options: CheckProductComplianceOptions): Promise<CheckProductComplianceResult>;
export async function checkProductCompliance(options: CheckProductComplianceOptions): Promise<CheckProductComplianceResult> {
  let productName = options.productName?.trim();
  let description = options.description?.trim();
  const targetAge = options.targetAge ?? 'unknown';
  const material = options.material?.trim();
  const productCategory = options.productCategory?.trim();
  /** 呼び出し側が渡したコード（空白だけは渡さなかったのと同じ） */
  const givenHtsCode = options.htsCode?.trim() || undefined;
  let htsCode = givenHtsCode;
  const tariff = options.tariff ?? 'us';
  if (tariff === 'eu' && givenHtsCode) {
    throw new TradeInputError('htsCode は米国のコードなので、tariff: "eu" では使えません。EU の番号が分かっているなら、check_regulations（agencies: ["eudr"]）か POST /trade/eudr-check の cnCode に渡してください。');
  }
  if (givenHtsCode) normalizeHtsCode(givenHtsCode); // 数字の無いコードは、ページの取得・推測の前に断る
  if (options.hasBattery === false && options.batteryType === 'button_coin') {
    throw new TradeInputError(BATTERY_CONTRADICTION, 'INVALID_INPUT');
  }

  // 1. URL が指定されている場合はスクレイピングして商品情報を取得
  /** 商品ページを読めなかったときの知らせ（判定は、渡された商品の情報だけで続ける） */
  const warnings: string[] = [];
  const pageUnread = (reason: string) => warnings.push(`商品ページを読めなかったので、ページの内容は判定に使っていません（${reason.slice(0, 200)}）。商品名・説明・素材を直接渡すと、判定できます`);
  const notices = () => (warnings.length > 0 ? { warnings } : {});
  if (options.url) {
    try {
      const { scrapeUrl } = await import('../scraper.js');
      const scrapeRes = await scrapeUrl({
        url: options.url,
        tenantId: PUBLIC_TENANT_ID, // 商品ページを、利用者の保存済みの状態なしで読む（設計 5。穴 17）
        onlyMainContent: true,
        maxChars: 5000,
      });

      // 4xx・5xx のページ（scrape は投げずに unavailable で返す）の題名や本文は、商品のものではない
      if (scrapeRes.contentStatus === 'unavailable') {
        pageUnread('HTTP エラーか、本文のないページです');
      } else {
        if (!productName && scrapeRes.title) {
          productName = scrapeRes.title;
        }
        if (!description) {
          description = scrapeRes.description || scrapeRes.content?.slice(0, 1000);
        }
      }
    } catch (err) {
      console.warn('[TradeCompliance] Scrape failed for url:', options.url, errorMessage(err));
      pageUnread(errorMessage(err) || String(err));
    }
  }

  const combinedText = `${productName || ''} ${description || ''} ${productCategory || ''} ${material || ''}`.trim();

  const needsMoreInfo = (
    questions: string[],
    missing: string[],
    htsPrediction?: PredictHtsResult,
  ): CheckProductComplianceResult => ({
    product: {
      name: productName,
      description: combinedText || undefined,
      url: options.url,
      detectedCategory: (htsPrediction?.tariff === 'eu' ? undefined : htsPrediction?.category) || productCategory,
      targetAge,
      material,
    },
    overallStatus: 'needs_more_info',
    summary: '正確な判定に必要な情報が不足しています。以下の質問にご回答ください。',
    inputCompleteness: 'partial',
    missingInputs: missing,
    clarifyingQuestions: questions,
    impactExplanation:
      tariff === 'eu'
        ? '商品の種類が特定できないため、EU の番号（CN・TARIC）と、EUDR の対象かを決められません。'
        : '商品の種類が特定できないため、HTSコード分類（関税率）やPGA規制（CPSC/FDA）の分岐を特定できません。',
    htsPrediction,
    actionPlan: ['上記の質問にご回答いただいた上で、再度お問い合わせください。'],
    disclaimer: tariff === 'eu' ? `${DISCLAIMER_EU}${DISCLAIMER_COMPLIANCE_EU}` : DISCLAIMER_COMPLIANCE,
    ...notices(),
  });

  if (!combinedText) {
    return needsMoreInfo(['商品名または商品説明を教えてください。'], ['productDetails']);
  }

  // 2. HTSコードの確定: 指定が無ければ推測する。指定があっても、章の食い違いの検知のために推測を試みる
  const predictInput = {
    productName: productName || combinedText,
    description: description || combinedText,
    material,
    productCategory,
    targetAge,
    foodContact: options.foodContact,
    hasBattery: options.hasBattery,
    hsPrefix: options.hsPrefix,
    attrs: options.attrs,
    skip: options.skip,
  };
  if (tariff === 'eu') {
    let prediction: PredictHtsEuOnlyResult;
    try {
      prediction = await predictHtsCode({ ...predictInput, tariff });
    } catch (e) {
      if (!(e instanceof TradeInputError)) throw e;
      return needsMoreInfo([e.message], ['productDetails']);
    }
    if (prediction.eu.confidence === 'low') {
      return needsMoreInfo(
        prediction.clarifyingQuestions ?? ['商品の一般名・素材・用途をより具体的に教えてください。入力された情報だけでは、EU の番号を高い確度で特定できませんでした。'],
        ['classificationDetail'],
        prediction,
      );
    }
    const { eudr, ...found } = eudrOfProduct(prediction.eu, undefined);
    const missingInputs = [...new Set([...(prediction.missingInputs ?? []), ...found.missingInputs])];
    const clarifyingQuestions = [...new Set([...(prediction.clarifyingQuestions ?? []), ...found.clarifyingQuestions])];
    return {
      product: { name: productName, description: description || productName || combinedText, url: options.url, detectedCategory: productCategory, targetAge, material, cnCode: prediction.eu.cnCode },
      overallStatus: found.overallStatus,
      summary: found.summary,
      inputCompleteness: missingInputs.length > 0 ? 'partial' : 'complete',
      missingInputs: missingInputs.length > 0 ? missingInputs : undefined,
      clarifyingQuestions: clarifyingQuestions.length > 0 ? clarifyingQuestions : undefined,
      impactExplanation: `${eudr.impactExplanation}CN ${eudr.cnCode} は推測した番号です（6 桁の確度 ${prediction.eu.confidence}）。`,
      htsPrediction: prediction,
      eudr,
      actionPlan: eudr.nextActions,
      disclaimer: `${eudr.disclaimer}${DISCLAIMER_EU}${DISCLAIMER_COMPLIANCE_EU}`,
      ...notices(),
    };
  }
  let htsPrediction: PredictHtsUsResult | undefined;
  let predictionNote: string | undefined;
  try {
    htsPrediction = await predictHtsCode({ ...predictInput, tariff });
  } catch (e) {
    // Sora の側の混み合い（モデル・関税率表の取得の、外への接続・本文の予算）は、htsCode があっても投げる（推測と食い違いの警告の無い結果にしない）
    if (e instanceof ResourceBusyError) throw e;
    // モデル・関税率表を用意できないのはサーバー側の失敗。コードが無ければ判定できないので、利用者への質問にせず失敗で返す
    if (!htsCode && !(e instanceof TradeInputError)) throw e;
    if (!(e instanceof TradeInputError)) console.warn('[TradeCompliance] predictHtsCode failed:', errorMessage(e));
    predictionNote = errorMessage(e);
  }

  if (!htsCode) {
    if (!htsPrediction || htsPrediction.bestMatch.confidence === 'low') {
      const questions = htsPrediction?.clarifyingQuestions?.length
        ? [...htsPrediction.clarifyingQuestions]
        : [predictionNote ?? '商品の一般名・素材・用途をより具体的に教えてください。入力された情報だけでは、HTSコードを高い確度で特定できませんでした。'];
      return needsMoreInfo(questions, htsPrediction ? ['classificationDetail'] : ['productDetails'], htsPrediction);
    }
    htsCode = htsPrediction.bestMatch.htsCode;
  }
  const detectedCategory = htsPrediction?.category;

  const effectiveDescription = description || productName || combinedText;

  // 3. パイプライン並行実行 (HTS検証, FDA判定, CPSC判定)
  const [htsVerification, fdaResult, cpscResult] = await Promise.all([
    verifyHtsCode({ hsCode: htsCode, productDescription: effectiveDescription }),
    Promise.resolve(
      checkFdaRegulated({
        htsCode,
        foodContact: options.foodContact,
      }),
    ),
    checkCpscCertificate({
      htsCode,
      targetAge,
      material,
      hasBattery: options.hasBattery,
      batteryType: options.batteryType,
      fabricSurface: options.fabricSurface,
      fabricWeightOzPerSqYd: options.fabricWeightOzPerSqYd,
    }),
  ]);

  // 4. アクションプラン & 総合レポート生成
  const plan = buildIntegratedActionPlan(
    htsVerification,
    fdaResult,
    cpscResult,
  );
  const { actionPlan } = plan;
  let { overallStatus, summary } = plan;

  if (options.batteryType === 'button_coin') {
    actionPlan.push(
      '【CPSC ボタン電池・コイン電池】ボタン電池・コイン電池を使う製品は、誤飲防止の規則（Reese’s Law, 16 CFR 1263）の包装・警告表示・性能基準への適合確認が必要です。',
    );
  } else if (options.hasBattery === true && options.batteryType === 'other') {
    actionPlan.push(
      '【DOT/PHMSA 危険物】リチウムイオン電池等を含む場合、輸送時にUN3480/UN3481区分の適切な表示・梱包' +
      '（危険物輸送規則, 49 CFR）が必要か確認してください。',
    );
  }

  // 4.5. 安全弁（フェイルセーフ）：呼び出し元から指定された HTSコードと、商品情報から推測した章（Chapter）の乖離検知
  let hasChapterMismatch = false;
  let mismatchWarning: string | undefined = undefined;
  if (givenHtsCode && htsPrediction && htsPrediction.bestMatch.confidence !== 'low') {
    const passedChapter = htsDigits(givenHtsCode).slice(0, 2);
    const predictedHts = htsPrediction.bestMatch.htsCode;
    const predictedChapter = predictedHts.replace(/\D/g, '').slice(0, 2);

    if (passedChapter && passedChapter !== predictedChapter) {
      hasChapterMismatch = true;
      mismatchWarning = `【HTSコード乖離注意】指定されたHTSコード (${givenHtsCode}, Chapter ${passedChapter}) は、商品情報から推定される品目分類 (${htsPrediction.category}, 推奨Chapter ${predictedChapter} / コード例: ${predictedHts}) と章（Chapter）が異なっています。AI・LLMによる推測値である場合は、htsCodeを未指定（省略）にして再実行するとSoraのUSITC公式推測エンジンによる最適なコードが自動判定されます。`;
      actionPlan.unshift(mismatchWarning);
    }
  }

  // 4.7. EU（tariff: both）: EUDR の答えを足し、全体の状態は重い方にする
  // 渡された htsCode は、共通の 6 桁（4 桁しか無ければ 4 桁）までを EU の番号として使う。推測より優先する
  const givenDigits = givenHtsCode ? htsDigits(givenHtsCode) : '';
  const givenCommon = givenDigits.length >= 6 ? givenDigits.slice(0, 6) : givenDigits.length >= 4 ? givenDigits.slice(0, 4) : undefined;
  const euFound = tariff === 'both' && (givenCommon || htsPrediction?.eu) ? eudrOfProduct(htsPrediction?.eu, givenCommon) : undefined;
  if (euFound) {
    if (overallStatus !== 'action_required' && euFound.overallStatus !== 'likely_exempt') overallStatus = euFound.overallStatus;
    summary = `${summary} / ${euFound.summary}`;
    actionPlan.push(...euFound.eudr.nextActions);
  } else if (tariff === 'both') {
    if (overallStatus === 'likely_exempt') overallStatus = 'potential_action_required';
    warnings.push(`EU の番号（CN・TARIC）を推測できず、htsCode も 4 桁に足りないので、EUDR は判定していません（${(predictionNote ?? '').slice(0, 200)}）`);
  }

  // 5. サブモジュールからの不足情報・確認質問・実務影響の統合
  const subMissingInputs = Array.from(
    new Set([
      ...(givenHtsCode ? [] : htsPrediction?.missingInputs || []),
      ...(cpscResult.missingInputs || []),
      ...(fdaResult.missingInputs || []),
      ...(htsVerification.missingInputs || []),
      ...(euFound?.missingInputs || []),
    ]),
  );
  const subClarifyingQuestions = Array.from(
    new Set([
      ...(givenHtsCode ? [] : htsPrediction?.clarifyingQuestions || []),
      ...(cpscResult.clarifyingQuestions || []),
      ...(fdaResult.clarifyingQuestions || []),
      ...(htsVerification.clarifyingQuestions || []),
      ...(euFound?.clarifyingQuestions || []),
    ]),
  );
  const inputCompleteness: 'complete' | 'partial' = subMissingInputs.length > 0 ? 'partial' : 'complete';
  let impactExplanation =
    subMissingInputs.length > 0
      ? `一部の任意属性（${subMissingInputs.join('、')}）が未指定のため、代表的な仕様に基づく診断結果です。より厳密な関税率やPGA規制判定には追加ヒアリング情報の確認を推奨します。`
      : '提供された製品仕様（素材・年齢層・用途等）に基づき、高精度な総合コンプライアンス診断を実施しました。';

  if (hasChapterMismatch && mismatchWarning) {
    impactExplanation = `${mismatchWarning} ${impactExplanation}`;
  }

  return {
    product: {
      name: productName,
      description: effectiveDescription,
      url: options.url,
      detectedCategory: detectedCategory || productCategory,
      targetAge,
      material,
      htsCode,
      ...(euFound ? { cnCode: euFound.eudr.cnCode } : {}),
    },
    overallStatus,
    summary,
    inputCompleteness,
    missingInputs: subMissingInputs.length > 0 ? subMissingInputs : undefined,
    clarifyingQuestions: subClarifyingQuestions.length > 0 ? subClarifyingQuestions : undefined,
    impactExplanation,
    htsVerification,
    htsPrediction,
    fda: fdaResult,
    cpsc: cpscResult,
    ...(euFound ? { eudr: euFound.eudr } : {}),
    actionPlan,
    disclaimer: euFound ? `${DISCLAIMER_COMPLIANCE}${euFound.eudr.disclaimer}${DISCLAIMER_COMPLIANCE_EU}` : DISCLAIMER_COMPLIANCE,
    ...notices(),
  };
}
