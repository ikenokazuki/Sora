import { describe, expect, it } from 'bun:test';
import { ancestorBonus, extractTermsWithBigrams, type HeadingBlock, idf, scorePassage, splitSentences } from './hierarchical_bm25';

describe('Hierarchical BM25 Passage Extractor', () => {
  // 見出し 4 段の下に本文が 1 つずつある、2 つのブロック（本番の切り分けは parseMarkdownSections）
  const BLOCKS: HeadingBlock[] = [
    {
      headingPath: ['アイドルグループ楽曲まとめ', '星風エトワール', 'シングル表題曲一覧', '星屑のレシピ'],
      nearestHeading: '星屑のレシピ',
      depth: 4,
      body: '2作目のシングル。この楽曲ではメンバーがセンターを務め、透明感のある歌声が話題となった。',
    },
    {
      headingPath: ['アイドルグループ楽曲まとめ', '月光ハミングバード', 'シングル表題曲一覧', '夢見るトワイライト'],
      nearestHeading: '夢見るトワイライト',
      depth: 4,
      body: '3作目のシングル。この楽曲でもメンバーがセンターを務め、透明感のある歌声が話題となった。',
    },
  ];

  it('idf should return higher value for rare terms across blocks', () => {
    const blocks = BLOCKS;
    // "センター" は両方のブロックに存在
    const idfCommon = idf('センター', blocks, 'body');
    // "レシピ" はブロック0にのみ存在
    const idfRare = idf('レシピ', blocks, 'body');

    expect(idfRare).toBeGreaterThan(idfCommon);
  });

  it('ancestorBonus should decay with heading distance from leaf', () => {
    const blocks = BLOCKS;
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

  it('scorePassage は、多くの節に共通する長い見出しを、節ごとに読み直さない', () => {
    const parent = '料金 > '.repeat(20_000);
    const blocks = Array.from({ length: 10_000 }, (_, i) => ({ headingPath: [parent, `節${i}`], nearestHeading: `節${i}`, depth: 2, body: `料金 ${i}` }));
    const terms = ['料金', ...Array.from({ length: 25 }, (_, i) => `無い語${i}`)];
    const t0 = performance.now();
    for (const block of blocks) scorePassage(block, terms, blocks);
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});
