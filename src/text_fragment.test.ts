import { describe, expect, test } from 'bun:test';
import { textFragmentUrl } from './text_fragment.js';

const URL_A = 'https://example.com/guide?id=1';
const fragment = (highlight: string, query = '', url = URL_A) => textFragmentUrl(url, highlight, query)?.split('#:~:text=')[1];

describe('textFragmentUrl（該当箇所へ飛ぶリンク）', () => {
  test('見出しの道筋ではなく、本文の文を使い、日本語はそのまま書く', () => {
    expect(textFragmentUrl(URL_A, '## 利用案内 > 開館時間\n\n平日は9時から20時まで開いています。', '開館時間')).toMatch(/^https:\/\/example\.com\/guide\?id=1#:~:text=平日は9時から20時まで開い(?:て|てい|ています。)$/);
  });

  test('検索語をいちばん多く含む文を選ぶ', () => {
    expect(fragment('市民の皆さまにお知らせします。\n\n年末年始の休館日は12月29日から1月3日までです。', '年末年始 休館日')).toStartWith('年末年始の休館日は');
  });

  test('単語の途中で切らない（途中で切ると、ブラウザが当てない）', () => {
    const text = '有効期限通知書はマイナンバーカードと電子証明書の両方またはどちらか一方の有効期限をお知らせするものです。';
    const words = [...new Intl.Segmenter('ja', { granularity: 'word' }).segment(text)].map((s) => s.index);
    const found = fragment(text, '有効期限')!;
    expect(text.startsWith(found)).toBe(true);
    expect(words).toContain(found.length);
    expect(found.length).toBeLessThan(30);
  });

  test('Markdown の記号・画像・リンクの URL・表の区切り・行頭の印は、ページの文に無いので使わない', () => {
    expect(fragment('- **開場時間**は`17時`で、[座席表](https://example.com/seat)を配ります。', '開場時間')).toBe('開場時間は17時で、座席表を配ります。'.slice(0, fragment('- **開場時間**は`17時`で、[座席表](https://example.com/seat)を配ります。', '開場時間')!.length));
    expect(fragment('| 種類 | 手数料 |\n| --- | --- |\n| 新規申請 | オンラインの場合は15,900円 |', '手数料 オンライン')).toStartWith('オンラインの場合は15%2C900');
    expect(fragment('[画像: 会場の外観の写真です] 会場の入口は北側にあります。', '会場')).toStartWith('会場の入口は北側');
    expect(fragment('1\\. 申請書を窓口に出してください。', '申請書')).toStartWith('1.%20申請書を');
  });

  test('空白と、リンクや :~:text= の区切りになる記号だけをエンコードする', () => {
    expect(fragment('Sign-up (free), log in & go.', 'sign')).toStartWith('Sign%2Dup%20%28free%29%2C%20log');
    expect(fragment('100% & more <b> "x"', 'more')).toStartWith('100%25%20%26%20more');
    expect(fragment('東京　大阪の間を走る列車の時刻です。', '東京')).toStartWith('東京%E3%80%80大阪');
  });

  test('元の URL のハッシュは外し、使える文が無ければ作らない', () => {
    expect(textFragmentUrl('https://example.com/a#top', '開場時間は17時からの予定です。', '開場')).toStartWith('https://example.com/a#:~:text=開場時間は');
    for (const highlight of ['', '## 見出しだけ', '| --- | --- |', '短い。']) expect(textFragmentUrl(URL_A, highlight, '見出し')).toBeUndefined();
    expect(textFragmentUrl('not a url', '開場時間は17時からの予定です。', '開場')).toBeUndefined();
  });

  test('長い入力・同じ記号の繰り返しでも、長さに比例した時間で終わる', () => {
    for (const unit of ['[画像: ', '-|', '\\', '**', 'あ', 'a ', '> ', '[a](', '。']) {
      const start = performance.now();
      textFragmentUrl(URL_A, unit.repeat(200_000 / unit.length), '開場時間');
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });
});
