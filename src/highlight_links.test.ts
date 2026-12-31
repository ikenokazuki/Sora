import { describe, expect, test } from 'bun:test';
import { extractQueryHighlightDetails } from './enrichment.js';

const image = (n: number) => `![](https://cdn.example.jp/uploads/2026/12/${'a'.repeat(260)}-${n}.jpg?type=medium)`;

describe('ハイライトの中のリンクと画像', () => {
  test('画像の URL と、検索語の無いリンクの URL を入れず、検索語のあるリンクの URL は残す', () => {
    const page = `# 電子証明書の更新\n\n## [更新の手続き](https://city.example.jp/koshin)\n\n![窓口の写真](https://city.example.jp/a.jpg) 電子証明書の更新は[市民課](https://city.example.jp/shiminka)の窓口でできます。[電子証明書の更新の予約](https://city.example.jp/yoyaku "予約")は要りません。`;
    const text = extractQueryHighlightDetails(page, '電子証明書 更新 予約').highlights.join('\n');
    expect(text).toContain('## 電子証明書の更新 > 更新の手続き\n');
    expect(text).toContain('[画像: 窓口の写真] 電子証明書の更新は市民課の窓口でできます。');
    expect(text).toContain('[電子証明書の更新の予約](https://city.example.jp/yoyaku)は要りません。');
  });

  test('長い URL が字数の目安を使って、後ろの節が外れることがない', () => {
    const cities = ['京都', '大阪', '札幌', '渋谷'];
    const page = `# 将棋\n\n${cities.map((city, i) => `## 竜王戦の会場（${city}）\n\n${image(i)}\n\n${city}での対局の写真です。${image(i + 10)}`).join('\n\n')}`;
    const text = extractQueryHighlightDetails(page, '竜王戦 会場').highlights.join('\n');
    for (const city of cities) expect(text).toContain(`${city}での対局の写真です。`);
    expect(text).not.toContain('cdn.example.jp');
  });

  test('画像だけの節は選ばない', () => {
    const page = `# 案内\n\n## 開館時間の図\n\n${image(1)}\n\n## 開館時間\n\n開館時間は9時から17時です。`;
    expect(extractQueryHighlightDetails(page, '開館時間').highlights).toEqual(['## 案内 > 開館時間\n\n開館時間は9時から17時です。']);
  });
});
