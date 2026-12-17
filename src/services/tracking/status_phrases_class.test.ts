import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import ts from 'typescript';
import { clearCache } from '../../cache.js';
import { REPO_ROOT, enclosingName, project } from '../../test_fixtures/ast_calls.js';
import { trackingPageLangs, trackingStatusTerms } from '../../test_fixtures/tracking_vocabulary.js';
import * as browserTrack from './carriers/browser_track.js';
import { statusFromText } from './carriers/browser_track.js';
import { resetFedexTokenForTest } from './carriers/fedex.js';
import { ALL_CARRIER_ADAPTERS, trackPackage } from './index.js';

/**
 * 種類の検査「配達済みでない文・ページを、配達済み（24 時間キャッシュ）にする」（再監査 5〜6 回目）。
 * 1. 追跡の状態を決める関数を全部（src/services/tracking の、文字列 1 つを受けて状態か真偽を返す関数。型検査器で数える）、否定・未来・進行の
 *    delivered の文の表で呼び、どれも配達済みにしない。配達済みの文は配達済みにする。
 * 2. 描いた追跡ページを読む関数を全部（同じ所の、export した parse〜Page）、輸送中のページの形（進み具合の表示に「Delivered」の段がある・
 *    「will be delivered」の文・配達できなかった知らせ）で呼び、配達済みにしない。配達済みのページは配達済みにする
 * 3. （再監査 7 回目）状態の語（statusFromText が状態に数える語。コードから数える）の全部を、運送会社の URL が求める言語ごとに、
 *    進み具合の表示の段にしたページで呼び、どの段も見出しにしない（「配達済み」の段で配達済みにしない）。3 字・2 字の日本語の見出しも読む
 */

const NOT_DELIVERED = [
  'Undelivered', 'Not delivered', 'Not Delivered - Business Closed', 'Could not be delivered', "Wasn't delivered", 'Not yet delivered', 'Has not been delivered',
  'Never delivered', 'Package was not successfully delivered', 'Unable to be delivered', 'Not able to be delivered',
  'Delivery attempted - package could not be successfully delivered', 'Shipment cannot be delivered', 'Shipment can not be delivered',
  "Shipment can't be delivered", 'Will be delivered tomorrow', 'Your package will be delivered by end of day Friday',
  'Scheduled to be delivered on Friday', 'Expected to be delivered by end of day', 'Failed to be delivered', 'Is being delivered',
  'The package is being delivered today',
];
const DELIVERED_EN = ['Delivered', 'DELIVERED', 'Delivered - Signed for by: TARO', 'Your package was delivered', 'Your package has been delivered', 'Delivered, Front door'];
const DELIVERED_JA = ['配達完了', 'お届け完了'];

/** 英語の文を読まない関数（「ファイル 関数」→ 理由）。どれもちょうど 1 つの関数に当たる */
const JAPANESE_ONLY: Record<string, string> = {
  'src/services/tracking/carriers/yamato.ts determineStatus': '国内の会社（ヤマト・佐川・日本郵便・西濃・福山）の日本語の状態のラベルだけを読む',
};

type Fn = (...args: unknown[]) => unknown;
interface Found { at: string; file: string; name: string; exported: boolean; params: string[] }

/** src/services/tracking の、引数の 1 つ目が string で、状態（"delivered" を含む文字列の合併）か真偽を返す関数・メソッド */
function trackingFunctions(): { status: Found[]; pages: Found[] } {
  const p = project();
  const status: Found[] = [];
  const pages: Found[] = [];
  for (const file of p.files.filter((f) => f.startsWith('src/services/tracking/'))) {
    const sf = p.program.getSourceFile(`${REPO_ROOT}/${file}`)!;
    const visit = (node: ts.Node) => {
      const fn = ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node) ? node : undefined;
      if (fn && fn.parameters.length > 0) {
        const signature = p.checker.getSignatureFromDeclaration(fn);
        const first = p.checker.getTypeAtLocation(fn.parameters[0]);
        const ret = signature && p.checker.typeToString(p.checker.getReturnTypeOfSignature(signature), undefined, ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.InTypeAlias);
        const name = fn.name && ts.isIdentifier(fn.name) ? fn.name.text : enclosingName(fn.parameters[0]);
        const exported = ts.isFunctionDeclaration(fn) && !!fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
        const found = { at: `${file} ${name}`, file, name, exported, params: fn.parameters.map((x) => x.name.getText()) };
        if (first.flags & ts.TypeFlags.String && ret) {
          const statusUnion = /"delivered"/.test(ret) && /"in_transit"/.test(ret) && fn.parameters.length === 1;
          const deliveredFlag = ret === 'boolean' && /delivered/i.test(name);
          const pageParser = /^parse\w*Page$/.test(name) && fn.parameters[0].name.getText() === 'html';
          if (statusUnion || deliveredFlag) status.push(found);
          if (pageParser) pages.push(found);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { status, pages };
}

const found = trackingFunctions();
async function load(f: Found): Promise<Fn> {
  const mod = (await import(`${REPO_ROOT}/${f.file}`)) as Record<string, Fn>;
  return mod[f.name];
}
const isDelivered = (r: unknown) => r === 'delivered' || r === true || (typeof r === 'object' && r !== null && (r as { status?: string }).status === 'delivered');

describe('配達済みの判定（追跡の状態を決める関数の全部）', () => {
  test('状態を決める関数と、描いたページを読む関数が見つかり、どれも export されている（試験から呼べる）', () => {
    expect(found.status.length).toBeGreaterThanOrEqual(5);
    expect(found.pages.length).toBeGreaterThanOrEqual(3);
    expect([...found.status, ...found.pages].filter((f) => !f.exported).map((f) => f.at)).toEqual([]);
    expect(Object.keys(JAPANESE_ONLY).filter((key) => found.status.filter((f) => f.at === key).length !== 1)).toEqual([]);
  });

  test('否定・未来・進行の delivered の文を、どの関数も配達済みにしない。配達済みの文は配達済みにする', async () => {
    const wrong: string[] = [];
    for (const f of found.status) {
      const fn = await load(f);
      for (const text of NOT_DELIVERED) for (const t of [text, text.toLowerCase()]) if (isDelivered(fn(t))) wrong.push(`${f.at}: "${t}" を配達済みにした`);
      const positives = f.at in JAPANESE_ONLY ? DELIVERED_JA : f.name === 'saysDelivered' ? DELIVERED_EN : [...DELIVERED_EN, ...DELIVERED_JA];
      for (const t of positives) if (!isDelivered(fn(t))) wrong.push(`${f.at}: "${t}" を配達済みにしなかった`);
    }
    expect(wrong).toEqual([]);
  });

  test('API の状態の文を読む関数は、状態の語の表（ページを読む statusFromText と同じ表）の全部で、statusFromText と同じ状態を返す', async () => {
    const api = found.status.filter((f) => f.name !== 'statusFromText' && f.name !== 'saysDelivered' && !(f.at in JAPANESE_ONLY));
    expect(api.map((f) => f.at)).toEqual(expect.arrayContaining(['ups', 'fedex', 'dhl'].map((c) => `src/services/tracking/carriers/${c}.ts determineStatus`)));
    expect(TERMS.filter((t) => t.status === 'registered').length).toBeGreaterThanOrEqual(5);
    const wrong: string[] = [];
    for (const f of api) {
      const fn = await load(f);
      for (const { term } of TERMS) for (const t of [term, `${term[0].toUpperCase()}${term.slice(1)}`]) if (fn(t) !== statusFromText(t)) wrong.push(`${f.at}: "${t}" で ${String(fn(t))}（ページは ${statusFromText(t)}）`);
    }
    expect(wrong).toEqual([]);
  });
});

const page = (body: string) => `<!DOCTYPE html><html><head><title>Tracking</title></head><body><header><nav>Track</nav></header><main>${body}</main><footer>Copyright</footer></body></html>`;
const DEPARTED = '<ul><li>December 1, 2026 10:00 Departed from Facility, Louisville</li></ul>';
/** 輸送中のページの形（本物の頁の形を、外に出ずに作ったもの） */
const IN_TRANSIT_PAGES: Record<string, string> = {
  'will be delivered の文': page(`<h2>On the Way</h2><p>Your package will be delivered by end of day Friday.</p>${DEPARTED}`),
  '進み具合の表示（段ごとの要素）の後の見出し': page(`<ol class="progress"><li>Label Created</li><li>On the Way</li><li>Out for Delivery</li><li>Delivered</li></ol><h2>In Transit</h2>${DEPARTED}`),
  '進み具合の表示（1 行）': page(`<div>Label Created › In Transit › Out for Delivery › Delivered</div><h1>In Transit</h1>${DEPARTED}`),
  '進み具合の表示（大文字の段）と予定の文': page(`<div>FROM</div><div>WE HAVE YOUR PACKAGE</div><div>IN TRANSIT</div><div>OUT FOR DELIVERY</div><div>DELIVERED</div><p>Scheduled delivery: Friday 12/5 by end of day. Your package is scheduled to be delivered Friday.</p>${DEPARTED}`),
  '配達できなかった知らせ': page(`<h2>Delivery Exception</h2><p>The package cannot be delivered. We will try again.</p>${DEPARTED}`),
  ...Object.fromEntries(NOT_DELIVERED.map((text) => [`見出し「${text}」`, page(`<h1>${text}</h1>${DEPARTED}`)])),
};
/** 再監査 9 回目: 段の名前だけの配達済みの見出しの後に、別の状態の行（段の下に日付のある表示・古い順の履歴）が続く配達済みのページ */
const BARE_HEADLINE: Record<string, string> = {
  '見出しの後に、段ごとに日付の行のある進み具合の表示': '<h1>DELIVERED</h1><p>Monday, 12/15/26 at 10:32 AM</p><div>FROM</div><div>MEMPHIS, TN US</div><div>Label Created</div><div>12/10/26 3:00 PM</div><div>ON THE WAY</div><div>12/12/26</div><div>OUT FOR DELIVERY</div><div>12/15/26</div><div>DELIVERED</div><div>12/15/26</div>',
  '見出しの後に、古い順の履歴': '<h1>Delivered</h1><p>12/15/2026</p><table><tr><td>December 10, 2026 15:00</td><td>Label Created</td></tr><tr><td>December 12, 2026 08:00</td><td>Departed from Facility, Louisville</td></tr><tr><td>December 15, 2026 10:30</td><td>Delivered, Front door, TOKYO</td></tr></table>',
  '日本語の見出しの後に、段ごとに日付の行のある表示': '<h1>配達済み</h1><ol><li>ラベル作成済み</li><li>12/10</li><li>出荷済み</li><li>12/11</li><li>輸送中</li><li>12/12</li><li>配達済み</li><li>12/15</li></ol>',
};
const DELIVERED_PAGES: Record<string, string> = {
  '見出し': page('<h1>Delivered</h1><p>Your package was delivered on January 5, 2026 at 10:30 AM.</p><ul><li>January 5, 2026 10:30 Delivered, Front door</li></ul>'),
  '進み具合の表示の後の見出し': page('<ol><li>Label Created</li><li>On the Way</li><li>Out for Delivery</li><li>Delivered</li></ol><h1>Delivered</h1><p>Your package was delivered on January 5, 2026.</p>'),
  ...Object.fromEntries(Object.entries(BARE_HEADLINE).map(([name, body]) => [name, page(body)])),
};

describe('描いた追跡ページの状態（ページを読む関数の全部）', () => {
  const args = (f: Found, html: string) => f.params.map((name) => (name === 'html' ? html : name === 'finalUrl' ? 'https://tracking.example/track' : 'Tracking'));
  test('輸送中のページを配達済みにしない（段の名前の「Delivered」・will be delivered・配達できなかった知らせ）。配達済みのページは配達済みにする', async () => {
    const wrong: string[] = [];
    for (const f of found.pages) {
      const fn = await load(f);
      for (const [name, html] of Object.entries(IN_TRANSIT_PAGES)) if (isDelivered(fn(...args(f, html)))) wrong.push(`${f.at}: ${name} を配達済みにした`);
      for (const [name, html] of Object.entries(DELIVERED_PAGES)) if (!isDelivered(fn(...args(f, html)))) wrong.push(`${f.at}: ${name} を配達済みにしなかった`);
    }
    expect(wrong).toEqual([]);
  });

  test('進み具合の表示と予定の文だけのページは、輸送中（日付の行の Departed）にする', async () => {
    const statuses = await Promise.all(found.pages.map(async (f) => (await load(f))(...args(f, IN_TRANSIT_PAGES['進み具合の表示（大文字の段）と予定の文']))));
    expect(statuses.map((r) => (r as { status?: string } | undefined)?.status)).toEqual(found.pages.map(() => 'in_transit'));
  });
});

/**
 * 言語ごとの輸送中のページの部品（ほかの段の名前 2 つ・状態の語でない段の名前・見出し・日付つきの履歴）と、配達済みの見出し。
 * unknown は、状態の語に無い段の名前（statusFromText が unknown にする。運送会社が段の名前を変えた形）、subs は段の間の日付・小見出しの行。
 * 運送会社の URL が求める言語は、全部ここに要る
 */
interface Locale { stages: [string, string]; other: string; unknown: [string, string]; subs: [string, string, string]; transit: string; history: string; delivered: string; date: string; days: [string, string, string]; place: string }
const LOCALES: Record<string, Locale> = {
  en: { stages: ['Label Created', 'On the Way'], other: 'Shipment Ready', unknown: ['Label Printed', 'Package Prepared'], subs: ['12/01', 'Mon 12/02', 'Estimated'], transit: 'In Transit', history: 'December 1, 2026 10:00 Departed from Facility, Louisville', delivered: 'Delivered', date: 'December 1, 2026 10:00', days: ['December 1, 2026 10:00', 'December 2, 2026 10:00', 'December 3, 2026 10:00'], place: 'Louisville' },
  ja: { stages: ['受付', '輸送中'], other: 'ラベル作成済み', unknown: ['ラベル作成済み', '出荷済み'], subs: ['12/01', '12月2日', '予定'], transit: '輸送中', history: '2026/12/01 10:00 出発 東京', delivered: '配達済み', date: '2026/12/01 10:00', days: ['2026/12/01 10:00', '2026/12/02 10:00', '2026/12/03 10:00'], place: '東京' },
};
/** 1 行の進み具合の表示の、段の区切り */
const SEPARATORS = [' › ', ' > ', ' » ', ' → ', ' | ', ' / ', '・'];
const TERMS = trackingStatusTerms();
const LANGS = [...new Set(['en', ...Object.values(trackingPageLangs()).flat()])];

describe('進み具合の表示の段の名前（状態の語の全部・運送会社の URL が求める言語の全部）', () => {
  const args = (f: Found, html: string) => f.params.map((name) => (name === 'html' ? html : name === 'finalUrl' ? 'https://tracking.example/track' : 'Tracking'));
  const statusOf = async (f: Found, html: string) => ((await load(f))(...args(f, html)) as { status?: string } | undefined)?.status;

  test('URL が求める言語ごとに、ページの部品と、配達済みの語を含む状態の語がある', () => {
    expect(LANGS.filter((lang) => !LOCALES[lang])).toEqual([]);
    expect(LANGS.filter((lang) => !TERMS.some((t) => t.lang === lang && t.status === 'delivered'))).toEqual([]);
    expect(TERMS.filter((t) => t.lang === 'ja' && t.status === 'delivered').length).toBeGreaterThanOrEqual(5);
    expect(LANGS.filter((lang) => statusFromText(LOCALES[lang].other) !== 'unknown')).toEqual([]);
    expect(LANGS.flatMap((lang) => [...LOCALES[lang].unknown, ...LOCALES[lang].subs]).filter((w) => statusFromText(w) !== 'unknown')).toEqual([]);
  });

  test('状態の語のどれを段にしても、段を見出しにしない（段ごとの要素・1 行の表示）', async () => {
    const wrong: string[] = [];
    for (const lang of LANGS) {
      const { stages: [a, b], other, transit, history } = LOCALES[lang];
      for (const { term, status: termStatus } of TERMS.filter((t) => t.lang === lang)) {
        const pages: Record<string, string> = {
          段ごと: page(`<ol><li>${a}</li><li>${b}</li><li>${term}</li></ol><h2>${transit}</h2><table><tr><td>${history}</td></tr></table>`),
          '1 行': page(`<div>${a} › ${b} › ${term}</div><h2>${transit}</h2><table><tr><td>${history}</td></tr></table>`),
        };
        // 状態の語でない段の名前（UPS の日本語の「ラベル作成済み」など、知らない名前）が混ざった 1 行も、配達済みの見出しにしない
        if (termStatus === 'delivered') pages['知らない段つきの 1 行'] = page(`<div>${other} › ${b} › ${term}</div><h2>${transit}</h2><table><tr><td>${history}</td></tr></table>`);
        for (const f of found.pages) {
          for (const [shape, html] of Object.entries(pages)) {
            const status = await statusOf(f, html);
            if (status !== 'in_transit') wrong.push(`${f.at}: ${lang} ${shape}の段「${term}」で ${status}`);
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  test('配達済みの段の隣が、知らない段の名前と日付の行だけの進み具合の表示も、見出しにしない（見出しが表示の前でも後でも、見出しの状態にする）', async () => {
    const wrong: string[] = [];
    for (const lang of LANGS) {
      const { unknown: [u1, u2], subs, transit, delivered, history, date } = LOCALES[lang];
      const bars = (term: string): Record<string, string> => ({
        段ごと: `<ol><li>${u1}</li><li>${u2}</li><li>${term}</li></ol>`,
        ...Object.fromEntries(SEPARATORS.map((sep) => [`1 行（${sep.trim()}）`, `<div>${u1}${sep}${u2}${sep}${term}</div>`])),
        段ごとに日付の行: `<ol><li>${u1}</li><li>${subs[0]}</li><li>${u2}</li><li>${subs[1]}</li><li>${term}</li><li>${subs[2]}</li></ol>`,
        段と日付が同じ行: `<ol><li>${u1} ${subs[0]}</li><li>${u2} ${subs[0]}</li><li>${term} ${subs[0]}</li></ol>`,
      });
      for (const { term } of TERMS.filter((t) => t.lang === lang && t.status === 'delivered')) {
        for (const [headline, row] of [[transit, history], [delivered, `${date} ${delivered}`]]) {
          for (const [shape, bar] of Object.entries(bars(term))) {
            const table = `<table><tr><td>${row}</td></tr></table>`;
            for (const [where, html] of [['前', page(`<h2>${headline}</h2>${bar}${table}`)], ['後', page(`${bar}<h2>${headline}</h2>${table}`)]]) {
              for (const f of found.pages) {
                const status = await statusOf(f, html);
                if (status !== statusFromText(headline)) wrong.push(`${f.at}: ${lang} ${shape}の段「${term}」、見出し「${headline}」が${where}で ${status}`);
              }
            }
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  test('状態の語だけの見出しを、進み具合の表示（隣り合う段・1 行・段の間に日付の行。知る段・知らない段の名前）と履歴（新しい順・古い順）の前でも後でも、見出しの状態で読む', async () => {
    const wrong: string[] = [];
    let count = 0;
    for (const lang of LANGS) {
      const { stages, unknown, subs, transit, delivered, days, place } = LOCALES[lang];
      const bars = (a: string, b: string): Record<string, string> => ({
        隣り合う段: `<ol><li>${a}</li><li>${b}</li><li>${delivered}</li></ol>`,
        '1 行': `<div>${a} › ${b} › ${delivered}</div>`,
        段の間に日付の行: `<ol><li>${a}</li><li>${subs[0]}</li><li>${b}</li><li>${subs[1]}</li><li>${delivered}</li><li>${subs[2]}</li></ol>`,
      });
      for (const { term, status } of TERMS.filter((t) => t.lang === lang)) {
        // 履歴（古い順）: 見出しの状態までの行（受付 → 輸送中 → 見出しの語）
        const row = (k: number, text: string) => `<tr><td>${days[k]} ${text} ${place}</td></tr>`;
        const oldest = status === 'registered' ? [row(2, term)] : status === 'in_transit' ? [row(0, stages[0]), row(2, term)] : [row(0, stages[0]), row(1, transit), row(2, term)];
        for (const [names, [a, b]] of [['知る段', stages], ['知らない段', unknown]] as const) {
          for (const [style, bar] of Object.entries(bars(a, b))) {
            for (const [order, rows] of [['新しい順', [...oldest].reverse()], ['古い順', oldest]] as const) {
              const table = `<table>${rows.join('')}</table>`;
              for (const [where, html] of [['前', page(`<h2>${term}</h2>${bar}${table}`)], ['後', page(`${bar}<h2>${term}</h2>${table}`)]] as const) {
                count++;
                for (const f of found.pages) {
                  const got = await statusOf(f, html);
                  if (got !== status) wrong.push(`${f.at}: ${lang} 見出し「${term}」が${names}の${style}の${where}、履歴は${order}で ${got}`);
                }
              }
            }
          }
        }
      }
    }
    expect(count).toBeGreaterThan(500);
    expect(wrong).toEqual([]);
  });

  test('3 字・2 字の日本語の見出し（輸送中・配達中・受付など）を読み、あとの文の「お届け済み」で配達済みにしない', async () => {
    const short = TERMS.filter((t) => t.lang === 'ja' && t.term.length <= 3 && t.status !== 'delivered');
    expect(short.map((t) => t.term)).toContain('配達中');
    const wrong: string[] = [];
    for (const { term } of short) {
      const html = page(`<h2>${term}</h2><p>お届け済みのお荷物の受取方法は変更できません</p><table><tr><td>${LOCALES.ja.history}</td></tr></table>`);
      for (const f of found.pages) {
        const status = await statusOf(f, html);
        if (status !== statusFromText(term)) wrong.push(`${f.at}: 見出し「${term}」で ${status}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  /** 欄の名前の形（状態の語に欄の名前の字が続く・【】の中の状態の語・値が空か「--」）。値は欄の名前の字に合わせる */
  const NOUNS = ['番号', '時刻', '時間', '住所', '予定', '日', '日時', '日付', '元', '先', '場所', '店', '者', '元住所', '予定日'];
  const labelValue = (noun: string) => (/[日時刻定]/.test(noun) ? '2026/12/01 10:00' : noun === '番号' ? 'A-1234' : '東京都');
  const labels = (term: string, lang: string): Record<string, string> => ({
    ...(lang === 'ja' ? {
      ...Object.fromEntries(NOUNS.map((noun) => [`${term}${noun}`, `<dl><dt>${term}${noun}</dt><dd>${labelValue(noun)}</dd></dl>`])),
      ...Object.fromEntries(NOUNS.map((noun) => [`${term}${noun}（表）`, `<table><tr><th>${term}${noun}</th><td>${labelValue(noun)}</td></tr></table>`])),
      [`【${term}】`]: `<dl><dt>【${term}】</dt><dd>東京都</dd></dl>`,
      [`【${term}】（1 行）`]: `<p>【${term}】東京都</p>`,
    } : {}),
    [`${term} の値が --`]: `<dl><dt>${term}</dt><dd>--</dd></dl>`,
    [`${term} の値が --（表）`]: `<table><tr><th>${term}</th><td>--</td></tr></table>`,
    [`${term} の値が空`]: `<p>${term}${lang === 'ja' ? '：' : ':'}</p>`,
  });

  test('欄の名前（状態の語に番号・時刻・住所・予定・日・元・先などが続く・【】の中の状態の語・値が空か「--」）を見出しにしない（欄と値の組の後の見出しで決める）', async () => {
    const ja = TERMS.filter((t) => t.lang === 'ja');
    expect(ja.map((t) => t.term)).toEqual(expect.arrayContaining(['発送', '受付', '集荷', '到着', '返品', '配達完了']));
    const wrong: string[] = [];
    let count = 0;
    for (const lang of LANGS) {
      const { delivered, transit, date, place } = LOCALES[lang];
      for (const { term, status: termStatus } of TERMS.filter((t) => t.lang === lang)) {
        for (const [label, html] of Object.entries(labels(term, lang))) {
          // 見出しは、欄の語と別の状態のもの（欄を見出しにすると、状態が変わって見つかる）
          for (const headline of [termStatus === 'delivered' ? transit : delivered]) {
            const body = page(`${html}<h1>${headline}</h1><table><tr><td>${date} ${headline} ${place}</td></tr></table>`);
            count++;
            for (const f of found.pages) {
              const status = await statusOf(f, body);
              if (status !== statusFromText(headline)) wrong.push(`${f.at}: 欄「${label}」の後の見出し「${headline}」で ${status}`);
            }
          }
        }
      }
    }
    expect(count).toBeGreaterThan(800);
    expect(wrong).toEqual([]);
  });

  test('欄の名前の形でない状態の行（語だけ・日時つき・【】の外の語）は、見出しとして読む', async () => {
    const wrong: string[] = [];
    for (const lang of LANGS) {
      const { date, place } = LOCALES[lang];
      for (const { term, status } of TERMS.filter((t) => t.lang === lang)) {
        for (const headline of [term, `${term} 12/15 10:00`, `【お知らせ】${term}`]) {
          const html = page(`<h1>${headline}</h1><table><tr><td>${date} ${term} ${place}</td></tr></table>`);
          for (const f of found.pages) {
            const got = await statusOf(f, html);
            if (got !== status) wrong.push(`${f.at}: 見出し「${headline}」で ${got}`);
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  test('配達済みの見出しのページは、言語ごとに配達済みにする', async () => {
    const wrong: string[] = [];
    for (const lang of LANGS) {
      const { delivered, date } = LOCALES[lang];
      const html = page(`<h1>${delivered}</h1><table><tr><td>${date}</td><td>${delivered}</td></tr></table>`);
      for (const f of found.pages) if ((await statusOf(f, html)) !== 'delivered') wrong.push(`${f.at}: ${lang}`);
    }
    expect(wrong).toEqual([]);
  });
});

/** 鍵の無い運送会社の全部を、trackPackage から（ブラウザで描いたページだけを偽る）。ページを描いた会社ごとの状態と確度 */
describe('描いたページの状態（trackPackage から。ブラウザで描いたページだけを偽る）', () => {
  const KEYS = ['SORA_TRACKING_UPS_CLIENT_ID', 'SORA_TRACKING_UPS_CLIENT_SECRET', 'SORA_TRACKING_FEDEX_CLIENT_ID', 'SORA_TRACKING_FEDEX_CLIENT_SECRET', 'SORA_TRACKING_DHL_API_KEY'];
  const saved: Record<string, string | undefined> = {};
  let body = '';
  let render: ReturnType<typeof spyOn<typeof browserTrack, 'renderTrackingPage'>>;
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;
  beforeEach(() => {
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () => new Response('unavailable', { status: 503 })) as never);
    render = spyOn(browserTrack, 'renderTrackingPage').mockImplementation(async (url) => {
      const html = page(body);
      return { title: 'Tracking', finalUrl: url, bodyText: html.replace(/<[^>]+>/g, '\n'), html };
    });
    resetFedexTokenForTest();
    clearCache();
  });
  afterEach(() => {
    render.mockRestore();
    fetchSpy.mockRestore();
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    resetFedexTokenForTest();
    clearCache();
  });
  /** ページ（尋ねた番号を出す）を描いた会社ごとの「状態 確度」 */
  const through = async (make: (num: string) => string): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    for (const adapter of ALL_CARRIER_ADAPTERS) {
      const num = adapter.code === 'ups' ? '1Z999AA10123456784' : adapter.code === 'dhl' ? '1234567890' : '123456789012';
      body = make(num);
      render.mockClear();
      const r = await trackPackage({ trackingNumber: num, carrier: adapter.code, noCache: true });
      if (render.mock.calls.length > 0) out[adapter.code] = `${r.status} ${r.verification?.level}`;
    }
    return out;
  };

  test('知らない段の名前と配達済みの段を並べた進み具合の表示（1 行・段ごとに日付の行）の後の輸送中のページを、配達済みにしない', async () => {
    const bars = ['<div>ラベル作成済み › 出荷済み › 配達済み</div>', '<ol><li>ラベル作成済み</li><li>12/01</li><li>出荷済み</li><li>12/02</li><li>配達済み</li><li>予定 12/05</li></ol>'];
    for (const bar of bars) {
      const got = await through((num) => `<p>追跡番号 ${num}</p>${bar}<h2>輸送中</h2><table><tr><td>2026/12/02 10:00 出発 東京</td></tr></table>`);
      expect(Object.keys(got).length).toBeGreaterThanOrEqual(3);
      expect(Object.values(got)).toEqual(Object.keys(got).map(() => 'in_transit strong'));
    }
  });

  test('段の名前だけの配達済みの見出しの後に、別の状態の行（段の下に日付のある表示・古い順の履歴）が続くページは、配達済み', async () => {
    for (const [name, body] of Object.entries(BARE_HEADLINE)) {
      const got = await through((num) => `<p>追跡番号 ${num}</p>${body}`);
      expect(Object.keys(got).length).toBeGreaterThanOrEqual(3);
      expect([name, Object.values(got).map((r) => r.split(' ')[0])]).toEqual([name, Object.keys(got).map(() => 'delivered')]);
    }
  });

  test('欄の名前（受付番号・発送元住所・【発送元】・値が「--」の配達完了時刻）の後の見出しで決める（輸送中のページを配達済みにしない）', async () => {
    const cases: Array<[string, string, string]> = [
      ['<dl><dt>受付番号</dt><dd>A123</dd></dl>', '配達済み', '2026/12/12 10:00 配達済み 大阪'],
      ['<dl><dt>発送元住所</dt><dd>東京都</dd></dl>', '配達済み', '2026/12/12 10:00 配達済み 大阪'],
      ['<dl><dt>【発送元】</dt><dd>東京都</dd></dl>', '配達済み', '2026/12/12 10:00 配達済み 大阪'],
      ['<dl><dt>発送日</dt><dd>2026/12/10</dd><dt>配達完了時刻</dt><dd>--</dd></dl>', '輸送中', '2026/12/12 10:00 出発 大阪'],
    ];
    for (const [labels, headline, row] of cases) {
      const got = await through((num) => `<p>追跡番号 ${num}</p>${labels}<h1>${headline}</h1><table><tr><td>${row}</td></tr></table>`);
      expect(Object.keys(got).length).toBeGreaterThanOrEqual(3);
      expect([labels, Object.values(got)]).toEqual([labels, Object.keys(got).map(() => `${statusFromText(headline)} strong`)]);
    }
  });

  test('欄の名前（発送元）の後の配達済みの見出しは、配達済み', async () => {
    const got = await through((num) => `<p>追跡番号 ${num}</p><dl><dt>発送元</dt><dd>東京都</dd></dl><h1>配達済み</h1><table><tr><td>2026/12/09 14:31 配達済み 大阪</td></tr></table>`);
    expect(Object.keys(got).length).toBeGreaterThanOrEqual(3);
    expect(Object.values(got)).toEqual(Object.keys(got).map(() => 'delivered strong'));
  });
});
