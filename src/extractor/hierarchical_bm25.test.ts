import { describe, expect, it } from 'bun:test';
import { ancestorBonus, extractTermsWithBigrams, idf, parseBlocks, scorePassage, splitSentences } from './hierarchical_bm25';

describe('Hierarchical BM25 Passage Extractor', () => {
  const DOC_MULTIGROUP = `
# アイドルグループ楽曲まとめ
## 星風エトワール
### シングル表題曲一覧
#### 星屑のレシピ
2作目のシングル。この楽曲ではメンバーがセンターを務め、透明感のある歌声が話題となった。
## 月光ハミングバード
### シングル表題曲一覧
#### 夢見るトワイライト
3作目のシングル。この楽曲でもメンバーがセンターを務め、透明感のある歌声が話題となった。
`;

  it('parseBlocks should correctly extract heading hierarchy and breadcrumbs', () => {
    const blocks = parseBlocks(DOC_MULTIGROUP);
    expect(blocks.length).toBe(2);

    expect(blocks[0].headingPath).toEqual([
      'アイドルグループ楽曲まとめ',
      '星風エトワール',
      'シングル表題曲一覧',
      '星屑のレシピ',
    ]);
    expect(blocks[0].nearestHeading).toBe('星屑のレシピ');
    expect(blocks[0].depth).toBe(4);
    expect(blocks[0].body).toContain('2作目のシングル');

    expect(blocks[1].headingPath).toEqual([
      'アイドルグループ楽曲まとめ',
      '月光ハミングバード',
      'シングル表題曲一覧',
      '夢見るトワイライト',
    ]);
    expect(blocks[1].nearestHeading).toBe('夢見るトワイライト');
    expect(blocks[1].depth).toBe(4);
    expect(blocks[1].body).toContain('3作目のシングル');
  });

  it('idf should return higher value for rare terms across blocks', () => {
    const blocks = parseBlocks(DOC_MULTIGROUP);
    // "センター" は両方のブロックに存在
    const idfCommon = idf('センター', blocks, 'body');
    // "レシピ" はブロック0にのみ存在
    const idfRare = idf('レシピ', blocks, 'body');

    expect(idfRare).toBeGreaterThan(idfCommon);
  });

  it('ancestorBonus should decay with heading distance from leaf', () => {
    const blocks = parseBlocks(DOC_MULTIGROUP);
    const block0 = blocks[0]; // headingPath: ['アイドルグループ楽曲まとめ', '星風エトワール', 'シングル表題曲一覧', '星屑のレシピ']

    // 直近見出し（距離0）の一致ボーナス
    const bonusLeaf = ancestorBonus(block0, ['星屑のレシピ'], blocks, 0.6);
    // 親見出し（距離2）の一致ボーナス
    const bonusParent = ancestorBonus(block0, ['星風エトワール'], blocks, 0.6);

    expect(bonusLeaf).toBeGreaterThan(bonusParent);
  });

  it('extractTermsWithBigrams should generate adjacent word bigrams for compound words', () => {
    const terms = extractTermsWithBigrams('星風 エトワール センター');
    expect(terms).toContain('星風');
    expect(terms).toContain('エトワール');
    expect(terms).toContain('センター');
    expect(terms).toContain('星風エトワール');
    expect(terms).toContain('エトワールセンター');
  });

  it('parseBlocks should fallback to paragraphs when document has no headings', () => {
    const plainMarkdown = '第一段落です。東京ドームでのライブ情報について解説します。\n\n第二段落です。チケット発売日と先行抽選予約のスケジュールです。\n\n第三段落です。会場へのアクセスとグッズ販売情報です。';
    const blocks = parseBlocks(plainMarkdown);
    expect(blocks.length).toBe(3);
    expect(blocks[0].body).toContain('第一段落');
    expect(blocks[1].body).toContain('第二段落');
    expect(blocks[2].body).toContain('第三段落');
    expect(blocks[0].headingPath.length).toBe(0);
  });

  it('splitSentences should split text into individual sentences while preserving punctuation', () => {
    const text = 'こんにちは！今日は良い天気ですね。明日も晴れるでしょうか？はい、晴れます。';
    const sentences = splitSentences(text);
    expect(sentences.length).toBe(4);
    expect(sentences[0]).toBe('こんにちは！');
    expect(sentences[1]).toBe('今日は良い天気ですね。');
    expect(sentences[2]).toBe('明日も晴れるでしょうか？');
    expect(sentences[3]).toBe('はい、晴れます。');
  });

  it('scorePassage は、ブロックが 4 万あっても、平均の長さをブロックごとに数え直さない', () => {
    const blocks = Array.from({ length: 40_000 }, (_, i) => ({ headingPath: [], nearestHeading: '', depth: 0, body: `検索語 ${i}` }));
    const t0 = performance.now();
    for (const block of blocks) scorePassage(block, ['検索語'], blocks);
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});
