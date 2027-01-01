import { describe, expect, test } from 'bun:test';
import { extractQueryHighlightDetails, needsWideEvidence } from './enrichment.js';

const pick = (page: string, query: string, options = {}) => extractQueryHighlightDetails(page, query, options).highlights;
const heads = (highlights: string[]) => highlights.map((h) => h.split('\n')[0]);
const total = (highlights: string[]) => highlights.reduce((n, h) => n + h.length, 0);
const filler = (n: number, chars = 1000) => Array.from({ length: n }, (_, i) => `## 雑記${i}\n\n${`関係のない話の${i}番です。`.repeat(Math.ceil(chars / 13))}`).join('\n\n');

describe('件数を指定しないときは、ページの前のほうの節を少し優先する', () => {
  const early = '## 先行\n\nチケットの先行の受付は3月1日からです。';
  const late = '## 一般\n\nチケットの一般の受付です。チケットの受付は4月1日からです。';
  const page = `${early}\n\n${filler(6)}\n\n${late}`;

  test('点が近ければ、前にある節が先になる', () => {
    expect(heads(pick(page, 'チケット 受付'))).toEqual(['## 先行', '## 一般']);
  });

  test('点がずっと高い節は、後ろにあっても先になる', () => {
    expect(heads(pick(`## 案内\n\nチケットの話です。\n\n${filler(6)}\n\n${late}`, 'チケット 受付'))).toEqual(['## 一般', '## 案内']);
  });

  test('件数を指定したときと、時刻の順に並ぶページ（字幕）では、優先しない', () => {
    expect(heads(pick(page, 'チケット 受付', { maxHighlights: 2 }))).toEqual(['## 一般', '## 先行']);
    expect(heads(pick(page, 'チケット 受付', { timeOrdered: true }))).toEqual(['## 一般', '## 先行']);
  });

  test('時刻の順に並ぶページの点は、先頭に根拠のあるふつうのページと同じ尺度にする（検索結果の並べ替えで、動画だけを下げない）', () => {
    const score = (options = {}) => extractQueryHighlightDetails(`${early}\n\n${filler(6)}`, 'チケット 受付', options).highlightItems[0].score;
    expect(score({ timeOrdered: true })).toBe(score());
  });
});

describe('全部の節に付く題名は、最初のハイライトにだけ付ける', () => {
  const page = '# 入場の案内\n\n入場の前に読んでください。\n\n## 入場の時刻\n\n入場は17時からです。\n\n## 入場の順番\n\n入場は番号の順です。\n\n## 入場の持ち物\n\n入場のときに傘を預けてください。';

  test('2 つめからは、題名を外した道筋にする。題名の節そのものは、見出しを残す', () => {
    expect(heads(pick(page, '入場'))).toEqual(['## 入場の案内 > 入場の時刻', '## 入場の持ち物', '## 入場の順番', '## 入場の案内']);
    // 題名の節が選ばれないときも、題名は残る
    expect(heads(pick(page.replace('# 入場の案内\n\n入場の前に', '# 公演の案内\n\n当日の前に'), '入場'))).toEqual(['## 公演の案内 > 入場の時刻', '## 入場の持ち物', '## 入場の順番']);
  });

  test('題名が 1 つでないページと、件数を指定したときは、道筋を変えない', () => {
    expect(heads(pick(`${page}\n\n# 入場の注意\n\n## 入場の再開\n\n入場は18時からです。`, '入場'))).toContain('## 入場の案内 > 入場の順番');
    expect(heads(pick(page, '入場', { maxHighlights: 4 }))).toContain('## 入場の案内 > 入場の順番');
  });
});

describe('題名は、根拠のどこかに必ず見えているものとして扱う', () => {
  const rule = (k: string) => `## ${k}\n\n${`${k}の利用の細かい決まりを、ここに順番に書いています。`.repeat(40)}`;

  test('見出しの前の文が先に選ばれても、題名は見出しのある最初のハイライトに付ける', () => {
    const page = `料金の改定のお知らせです。新しい料金は 90,000 円です。\n\n# 山田ホール 利用案内\n\n## 大ホール\n\n1 日の料金は 80,000 円です。\n\n${['設備', '搬入口', '控室'].map(rule).join('\n\n')}`;
    const found = heads(pick(page, '山田ホール 料金 改定'));
    expect(found[0]).toStartWith('料金の改定');
    expect(found[1]).toBe('## 山田ホール 利用案内 > 大ホール');
    expect(found.filter((h) => h.includes('山田ホール'))).toHaveLength(1);
  });

  test('題名にある検索語を、取りこぼした語として補わない', () => {
    const fee = (i: number) => `## 料金の説明${i}\n\n入場の料金は区分${i}ごとに違います。${`区分${i}の細かい決まりを書いています。`.repeat(22)}`;
    const page = `# 山田ホール\n\n${[1, 2, 3, 4, 5, 6].map(fee).join('\n\n')}`;
    expect(pick(page, '山田ホール 料金')).toEqual(pick(page, '料金'));
  });
});

describe('字数の目安は、問いの種類で変える', () => {
  // どの節にも検索語があり、1 節は約 280 字
  const page = Array.from({ length: 24 }, (_, i) => `## 掃除${i}\n\n加湿器の掃除の${i}番です。${`タンクの${i}か所めを外して、水で流します。`.repeat(12)}`).join('\n\n');

  test('ふつうの問いは約 1,400 字、手順・比較の問いは約 3,200 字まで。件数は 8 件で止めない', () => {
    const ordinary = pick(page, '加湿器 掃除');
    expect(total(ordinary)).toBeGreaterThan(1100);
    expect(total(ordinary)).toBeLessThanOrEqual(1400);
    for (const query of ['加湿器 掃除 手順', '加湿器 掃除 違い']) {
      const wide = pick(page, query);
      expect(total(wide)).toBeGreaterThan(2800);
      expect(total(wide)).toBeLessThanOrEqual(3200);
      expect(wide.length).toBeGreaterThan(8);
    }
  });

  test('手順・比較の問いの言い方', () => {
    for (const query of [
      '転出届 手順', '年末調整の流れ', 'パスポート 更新 方法', '味噌汁の作り方', 'ネクタイ 結び方 やり方', '敬語の使い方と仕方', '予約をどうやって取り消す', '光はどのように曲がる', '眠れないときはどうすれば',
      'how to install bun', 'How do I reset a router', 'setup steps', '普通預金と定期預金の違い', '硬水と軟水は何が違う', 'iPhone Android 比較', 'NISA iDeCo どちら', 'bun vs node', 'difference between tcp and udp', 'compare plans', 'price comparison',
    ]) expect(needsWideEvidence(query), query).toBe(true);
    for (const query of [
      '東京ドーム チケット 発売日', '流れる雲', '流れ星 見える 時間', '流れて いく 歌詞', '仕方ない 英語', '仕方がない 意味', '間違い電話 番号', '間違う 漢字', 'りんごなどのように赤い果物', 'どのような人', 'footsteps lyrics', 'show today', 'vsync 設定', '消費税 いくら',
      '東京 地方法務局 電話番号', '地方法人税 税率', '大会 選手順位', 'ポケモン 色違い', 'すれ違い通信 終了', '勘違い 英語', '比較的 安い ホテル',
    ]) expect(needsWideEvidence(query), query).toBe(false);
  });
});
