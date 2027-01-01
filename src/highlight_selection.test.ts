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

describe('英字と空白が 6 割を超えるページは、字数の定数を 1.6 倍にする（1 トークンの字数が日本語の 2 倍以上ある）', () => {
  const page = (body: (i: number) => string) => Array.from({ length: 24 }, (_, i) => `## part ${i}\n\n${body(i)}`).join('\n\n');
  const english = page((i) => `The filter of the humidifier needs care. ${`Take tray ${i} out and rinse it with water. `.repeat(4)}`);

  test('英語のページの目安は、ふつうの問いで約 2,240 字、手順・比較の問いで約 3,840 字', () => {
    expect(total(pick(english, 'humidifier filter'))).toBeGreaterThan(1900);
    expect(total(pick(english, 'humidifier filter'))).toBeLessThanOrEqual(2240);
    expect(total(pick(english, 'how to clean humidifier filter'))).toBeGreaterThan(3400);
    expect(total(pick(english, 'how to clean humidifier filter'))).toBeLessThanOrEqual(3840);
  });

  test('英語の交じる日本語のページは、変えない', () => {
    const mixed = page((i) => `加湿器の filter の掃除の${i}番です。${`タンクの tray ${i} を外して、水で流します。`.repeat(7)}`);
    expect(total(pick(mixed, '加湿器 掃除'))).toBeLessThanOrEqual(1400);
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

describe('検索結果の 2 件以上に出る語を、弱い手がかりにする', () => {
  const page = '## 窓口\n\nチケットの受付は、会場の窓口で行います。\n\n## 抽選\n\nチケットの受付は、先着でなく申込の抽選です。';
  const related = ['チケットの受付\n申込は抽選です。', '公演の案内\n抽選の申込は 3 月からです。', '会場の地図\n最寄りの駅です。'];

  test('点が近い節は、ほかの結果にも出る語のあるほうが先になる', () => {
    expect(heads(pick(page, 'チケット 受付'))).toEqual(['## 窓口', '## 抽選']);
    expect(heads(pick(page, 'チケット 受付', { related }))).toEqual(['## 抽選', '## 窓口']);
  });

  test('1 件にしか出ない語と、検索語そのものは数えない', () => {
    for (const texts of [[], [related[0]], [related[0], 'チケットの受付の地図'], ['チケットの受付', 'チケットの受付']]) {
      expect(pick(page, 'チケット 受付', { related: texts })).toEqual(pick(page, 'チケット 受付'));
    }
  });

  test('検索語の無い節も候補になるが、検索語のある節は追い越さない', () => {
    const only = page.replace('チケットの受付は、先着でなく申込の抽選です。', '申込の抽選の結果は、申込のあとに抽選で決まります。');
    expect(heads(pick(only, 'チケット 受付', { related }))).toEqual(['## 窓口', '## 抽選']);
  });

  test('件数を指定したときは使わない', () => {
    expect(pick(page, 'チケット 受付', { related, maxHighlights: 2 })).toEqual(pick(page, 'チケット 受付', { maxHighlights: 2 }));
  });

  test('長い表の行も、ほかの結果にも出る語のある行を選ぶ', () => {
    const rows = Array.from({ length: 200 }, (_, i) => `| 第${i}支店 | ${i === 150 ? '夜間の窓口' : 'ふつう'} | 保証料は要りません。 |`).join('\n');
    const table = `# 金利\n\n| 支店 | 区分 | 備考 |\n| --- | --- | --- |\n${rows}`;
    expect(pick(table, '金利')[0]).not.toContain('第150支店');
    expect(pick(table, '金利', { related: ['夜間の案内', '夜間も開いています'] })[0]).toContain('第150支店');
  });
});

describe('字数の目安は、問いの種類で変える', () => {
  // どの節にも検索語があり、1 節は約 200 字
  const page = Array.from({ length: 24 }, (_, i) => `## 掃除${i}\n\n加湿器の掃除の${i}番です。${`タンクの${i}か所めを外して、水で流します。`.repeat(8)}`).join('\n\n');

  test('ふつうの問いは約 1,400 字、手順・比較の問いは約 2,400 字まで。件数は 8 件で止めない', () => {
    const ordinary = pick(page, '加湿器 掃除');
    expect(total(ordinary)).toBeGreaterThan(1100);
    expect(total(ordinary)).toBeLessThanOrEqual(1400);
    for (const query of ['加湿器 掃除 手順', '加湿器 掃除 違い']) {
      const wide = pick(page, query);
      expect(total(wide)).toBeGreaterThan(2100);
      expect(total(wide)).toBeLessThanOrEqual(2400);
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

describe('節の中のどこを選ぶかでは、語の珍しさを、節でなく塊で数える', () => {
  test('見出しの無い長いページでも、どこにでも出る語より、1 か所にしか出ない検索語のまわりを選ぶ', () => {
    const fields = (name: string, count: number) => Array.from({ length: count }, (_, i) => `"${name}-${i}":{"types":"./${name}/${i}.d.ts","default":"./${name}/${i}.js"}`).join(',');
    const json = `{"name":"example",${fields('example', 90)},${fields('script', 12)},"license":"MIT",${fields('build', 12)},${fields('example', 90)}}`;
    const got = pick(json, 'example license');
    expect(got.join('\n')).toContain('"license":"MIT"');
    expect(total(got)).toBeLessThanOrEqual(2400);
  });
});

describe('句点も改行も無い長い段落は、空白やリンクの境で区切る（段落を丸ごと返さない）', () => {
  const noise = (from: number, count: number, text: (i: number) => string) => Array.from({ length: count }, (_, i) => text(from + i)).join(' ');

  test('1 行に並んだリンク: 目安に収まり、リンクの途中では切らない', () => {
    const link = (i: number, name: string) => `[${name} 第${i}回 花火大会 📍 会場${i}](https://example.com/hanabi/${i}/)`;
    const page = `## 一覧\n\n${noise(0, 60, (i) => link(i, '例年7月'))} ${link(99, '隅田川 7月31日')} ${noise(100, 60, (i) => link(i, '例年8月'))}`;
    const got = pick(page, '隅田川 花火大会 いつ');
    expect(total(got)).toBeLessThanOrEqual(1500);
    const text = got.join('\n');
    expect(text).toContain(link(99, '隅田川 7月31日'));
    expect(text.match(/\[/g)?.length).toBe(text.match(/\]\(https:\/\/example\.com\/hanabi\/\d+\/\)/g)?.length);
  });

  test('空白だけで続く英文・読点だけで続く文・切れ目の無い文字の列も、答えを残して短くする', () => {
    const english = `${noise(0, 2000, (i) => `item${i}`)} the worker memory limit is 512 megabytes ${noise(3000, 2000, (i) => `item${i}`)}`;
    const japanese = `${'図書館の利用の案内、'.repeat(700)}休館日は月曜日と年末年始、${'図書館の利用の案内、'.repeat(700)}`;
    const solid = `${'あいうえおかきくけこ'.repeat(600)}休館日は月曜日${'さしすせそたちつてと'.repeat(600)}`;
    for (const [page, query, answer, max] of [[english, 'worker memory limit', '512 megabytes', 2400], [japanese, '休館日', '休館日は月曜日と年末年始', 1500], [solid, '休館日', '休館日は月曜日', 1500]] as const) {
      const got = pick(page, query);
      expect(got.join('\n')).toContain(answer);
      expect(total(got)).toBeLessThanOrEqual(max);
    }
  });

  test('絵文字の途中では切らない。少し長いだけの文は、そのまま返す', () => {
    const emoji = pick(`休館日${'😀'.repeat(3000)}`, '休館日').join('');
    expect(emoji.isWellFormed()).toBe(true);
    expect(emoji.length).toBeLessThanOrEqual(1500);
    const sentence = `休館日は${'月曜日と年末年始と展示の入れ替えの日と'.repeat(33)}祝日の翌日です。`;
    expect(pick(`## 案内\n\n${sentence}\n\n${'雑記の段落です。'.repeat(60)}`, '休館日').join('')).toContain(sentence);
  });
});
