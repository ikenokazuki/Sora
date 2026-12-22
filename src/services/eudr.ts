/**
 * EU の森林破壊防止規則（EUDR、規則 (EU) 2023/1115）の対象の品かを、CN の番号と附属書 I の表で決める。
 * 表は同梱（eudr_annex.ts）で、外へは出ない。産品を使っているか・除外に当たるかは推し量らず、聞いて、答えで決める。
 */
import { EUDR_ANNEX_ROWS, EUDR_ANNEX_SOURCE_URL, EUDR_ANNEX_VERSION, type EudrAnnexRow, type EudrCommodity, type EudrExclusion } from './eudr_annex.js';
import { TradeInputError } from './trade.js';

export interface CheckEudrOptions {
  /** CN・TARIC の番号（4・6・8・10 桁） */
  cnCode: string;
  /** 行の産品を含むか、使って作ったか */
  usesCommodity?: boolean;
  /** 行の除外（中古品・廃棄物・包装など）か、全体の除外（見本など）に当たるか */
  exclusionApplies?: boolean;
}

export interface EudrRow {
  /** 附属書 I の番号（"9401 61 00"） */
  code: string;
  ex: boolean;
  commodity: EudrCommodity;
  commodityJa: string;
  description: string;
  exclusions: string[];
  appliesFrom: string;
  /** 2024-12-31 までに設立された小さい事業者（個人・零細・小規模）の適用日 */
  appliesFromSmall: string;
}

export interface CheckEudrResult {
  status: 'in_scope' | 'needs_confirmation' | 'out_of_scope' | 'not_listed';
  cnCode: string;
  matches: EudrRow[];
  /** 渡された番号より細かい行（番号が粗くて、当たるか決められないとき） */
  narrowerRows?: EudrRow[];
  notes: string[];
  nextActions: string[];
  annexVersion: string;
  sourceUrl: string;
  disclaimer: string;
  inputCompleteness: 'complete' | 'partial';
  missingInputs?: string[];
  clarifyingQuestions?: string[];
  impactExplanation: string;
}

/** 産品の範囲（附属書 I の注 1〜4 の参考訳。公式の英語は EUDR_ANNEX_NOTES） */
const COMMODITY_JA: Record<EudrCommodity, { name: string; scope: string }> = {
  cattle: { name: '牛', scope: '牛（Bos 属。水牛・バイソンは除く）' },
  cocoa: { name: 'カカオ', scope: 'カカオ' },
  coffee: { name: 'コーヒー', scope: 'コーヒー' },
  oil_palm: { name: '油ヤシ', scope: '油ヤシ（Elaeis 属。パーム油・パーム核油とその誘導品。ババスなどほかのヤシは除く）' },
  rubber: { name: 'ゴム', scope: '天然ゴム（パラゴムノキ Hevea brasiliensis。合成ゴムと、ほかの植物のゴムは除く）' },
  soya: { name: '大豆', scope: '大豆' },
  wood: { name: '木材', scope: '木材（竹・籐など、木に似た素材は除く）' },
};

const EXCLUSION_JA: Record<EudrExclusion, string> = {
  waste: '廃棄物（指令 2008/98/EC 第 3 条 (1) の waste）',
  used: '中古品',
  recovered: '回収した古紙・くず（waste and scrap）と、それから作った品',
  single_use_packing: 'ほかの商品を支える・守る・運ぶためだけに使い、その商品と一緒に出す、使い捨ての包装',
  reusable_packing: 'ほかの商品を支える・守る・運ぶためだけに使う、繰り返し使える包装（その用途に使い始めてから）',
  medicinal: '人用・動物用の医薬品の製造に使う分',
  correspondence: 'ほかの商品に添えるだけの通信文・販促物・案内と、販促・案内のために無料で配る物',
};

/** 規則の適用日（第 38 条 2・3） */
const APPLIES_FROM = '2026-12-30';
const APPLIES_FROM_SMALL = '2027-06-30';
/** 旧木材規則 (EU) No 995/2010 の附属書の品（小さい事業者の猶予が無い。第 38 条 3）。9403 90 30・9406 00 20 は、今の番号の 9403 91・9406 10 */
const TIMBER_REGULATION = ['4401', '4403', '4406', '4407', '4408', '4409', '4410', '4411', '4412', '4413', '4414', '4415', '4416', '4418', '47', '48', '940330', '940340', '940350', '940360', '940391', '940610'];

const DISCLAIMER_EUDR =
  `EUDR（規則 (EU) 2023/1115）の附属書 I（統合版 ${EUDR_ANNEX_VERSION}）に載る品かを、CN の番号と、渡された答えから示す参考情報で、法的助言ではありません。` +
  '番号が商品に合っているか、森林破壊に関わっていないかは判定していません。産品と除外の日本語は参考訳です。正式な判断は、官報の本文と加盟国の所管官庁でご確認ください。';

const GENERAL_NOTES = [
  '見本（注文を取るためだけの、価値と量がごくわずかな品）と、検査・分析で使い切る品は対象外です（附属書 I の注 5）。',
  '廃棄物だけから作った品は対象外です（製造の副産物は、元の材料が廃棄物でなければ対象。附属書 I の前書き）。',
  '2023-06-29 より前に生産された品は対象外です（第 1 条 2。旧木材規則の木材は別の扱い。第 37 条）。',
];

const OBLIGATIONS = [
  '【EUDR】EU の市場に出す・EU から輸出するには、森林破壊に関わっていないこと、生産国の法令に沿って作られたこと、デューデリジェンス申告書か簡易申告があることの 3 つが要ります（第 3 条）。',
  '【EUDR】申告書は、EU の輸入者などの事業者（operator）が、出す前に EU の情報システムへ出します（第 4 条 2）。EU の外の輸出者は、生産国と、生産した区画の位置情報（第 9 条・附属書 II）を輸入者に渡せるようにしてください。',
];

/** 末尾の 00 は「そこから先に分かれない」（0206 21 00 は 0206.21 の全部）なので、外して比べる */
const trunk = (code: string): string => (code.length > 4 && code.endsWith('00') ? trunk(code.slice(0, -2)) : code);

const spaced = (code: string): string => [code.slice(0, 4), ...(code.slice(4).match(/\d{2}/g) ?? [])].join(' ');

function toRow(row: EudrAnnexRow): EudrRow {
  return {
    code: spaced(row.code),
    ex: row.ex,
    commodity: row.commodity,
    commodityJa: COMMODITY_JA[row.commodity].name,
    description: row.text,
    exclusions: row.exclusions.map((id) => EXCLUSION_JA[id]),
    appliesFrom: row.appliesFrom ?? APPLIES_FROM,
    appliesFromSmall: row.appliesFrom ?? (TIMBER_REGULATION.some((code) => trunk(row.code).startsWith(code)) ? APPLIES_FROM : APPLIES_FROM_SMALL),
  };
}

const label = (row: EudrRow) => `${row.ex ? 'ex ' : ''}${row.code}（${row.description}）`;

const appliesText = (rows: EudrRow[]): string =>
  [...new Set(rows.map((r) => `適用は ${r.appliesFrom} から${r.appliesFromSmall === r.appliesFrom ? '' : `（2024-12-31 までに設立された小さい事業者は ${r.appliesFromSmall} から）`}です。`))].join('');

export function checkEudr(options: CheckEudrOptions): CheckEudrResult {
  const digits = (options.cnCode ?? '').normalize('NFKC').replace(/\D/g, '');
  if (![4, 6, 8, 10].includes(digits.length)) {
    throw new TradeInputError(`cnCode "${(options.cnCode ?? '').slice(0, 40)}" は、4・6・8・10 桁の CN・TARIC の番号 1 つにしてください（例: "4419.90.00"。米国の HTS は、共通の 6 桁まで）`);
  }
  const code = trunk(digits);
  const matched = EUDR_ANNEX_ROWS.filter((row) => code.startsWith(trunk(row.code)));
  const narrower = matched.length > 0 ? [] : EUDR_ANNEX_ROWS.filter((row) => trunk(row.code).startsWith(code));
  const matches = matched.map(toRow);
  const narrowerRows = narrower.map(toRow);
  const listed = [...matches, ...narrowerRows];
  const base = {
    cnCode: digits,
    matches,
    ...(narrowerRows.length > 0 ? { narrowerRows } : {}),
    notes: listed.length > 0 ? GENERAL_NOTES : [],
    annexVersion: EUDR_ANNEX_VERSION,
    sourceUrl: EUDR_ANNEX_SOURCE_URL,
    disclaimer: DISCLAIMER_EUDR,
  };

  if (listed.length === 0) {
    return {
      status: 'not_listed',
      ...base,
      nextActions: ['番号が商品に合っているかを確かめてください（lookup_hs の tariff: "eu"）。番号が違えば、答えも変わります。EUDR 以外の EU の規則は、この判定に入っていません。'],
      inputCompleteness: 'complete',
      impactExplanation: `CN ${spaced(digits)} は、EUDR の附属書 I（${EUDR_ANNEX_VERSION} の版）に載っていないので、EUDR の対象ではありません。`,
    };
  }

  const scopes = [...new Set(listed.map((r) => COMMODITY_JA[r.commodity].scope))].join('、');
  if (options.usesCommodity === false || options.exclusionApplies === true) {
    return {
      status: 'out_of_scope',
      ...base,
      nextActions: ['対象外とした根拠（素材・用途が分かる資料）を残してください。'],
      inputCompleteness: 'complete',
      impactExplanation:
        `番号は附属書 I の ${listed.map(label).join('、')} に当たりますが、` +
        (options.usesCommodity === false ? `${scopes}を使っていないという答えなので、対象外です（第 1 条 1・第 2 条 (2)）。` : '除外に当たるという答えなので、対象外です。'),
    };
  }

  const missingInputs: string[] = [];
  const clarifyingQuestions: string[] = [];
  if (narrowerRows.length > 0) {
    missingInputs.push('cnCode');
    clarifyingQuestions.push(`番号 ${spaced(digits)} の中では、${narrowerRows.map(label).join('、')} だけが対象です。商品の CN の 8 桁は何ですか？（lookup_hs の tariff: "eu" で調べられます）`);
  } else {
    if (matches.some((r) => r.ex) && options.usesCommodity === undefined) {
      missingInputs.push('usesCommodity');
      clarifyingQuestions.push(`この商品は、${matches.map((r) => r.description).join('、')} に当たり、${scopes}を含むか、使って作られていますか？`);
    }
    const exclusions = [...new Set(matches.flatMap((r) => r.exclusions))];
    if (exclusions.length > 0 && options.exclusionApplies === undefined) {
      missingInputs.push('exclusionApplies');
      clarifyingQuestions.push(`この商品は、次のどれかに当たりますか？ ${exclusions.join('、')}`);
    }
  }

  if (missingInputs.length > 0) {
    return {
      status: 'needs_confirmation',
      ...base,
      nextActions: [
        `質問の答えを ${missingInputs.join('・')} に入れて、check_regulations（agencies: ["eudr"]${narrowerRows.length > 0 ? '' : `、cnCode: "${digits}"`}）か POST /trade/eudr-check で、もう一度判定してください。`,
        ...OBLIGATIONS,
      ],
      inputCompleteness: 'partial',
      missingInputs,
      clarifyingQuestions,
      impactExplanation: `附属書 I の ${listed.map(label).join('、')}に関わりますが、${missingInputs.join('・')} が分からないので、対象かは決まっていません。対象なら、${appliesText(listed)}`,
    };
  }
  return {
    status: 'in_scope',
    ...base,
    nextActions: OBLIGATIONS,
    inputCompleteness: 'complete',
    impactExplanation: `EUDR の対象です（附属書 I の ${matches.map(label).join('、')}。産品は${matches[0].commodityJa}）。${appliesText(matches)}`,
  };
}
