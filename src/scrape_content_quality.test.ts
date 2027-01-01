import { describe, expect, test } from 'bun:test';
import { isRenderStillBlockedOrBlank, isUsableScrape } from './scraper.js';
import { projectRequestedScrapeFormats } from './search_format_projection.js';
import { formatCompactScrapeResult } from './response_cleaner.js';
import { hasMeaningfulPageContent } from './scrape_content_quality.js';

describe('usable scrape content', () => {
  test('calendar chrome does not count as a successful scrape', () => {
    const markdown = '---\nsiteName: "Calendar"\n---\n\n> 📅 **イベント情報**: Festival (日時: 2026-04-19T06:20:00Z | 会場: RED SUN)\n\nMon\n\nTue\n\nWed\n\nThu\n\nFri\n\nSat\n\nSun\n\n28\n\n29\n\n30\n\n1\n\n2\n\n3';
    expect(isUsableScrape({ markdown })).toBe(false);
    expect(isRenderStillBlockedOrBlank({ html: '', bodyOnlyMarkdown: markdown })).toBe(true);
  });

  test('a JavaScript placeholder is unusable even when metadata makes it longer than 50 characters', () => {
    const markdown = '# Festival\n\nJavaScript is disabled. Please enable your JavaScript settings in order to use the service.';
    expect(isUsableScrape({ markdown })).toBe(false);
    expect(isRenderStillBlockedOrBlank({ html: '', bodyOnlyMarkdown: markdown })).toBe(true);
  });

  test('short real schedules remain usable', () => {
    expect(isUsableScrape({ markdown: '# Live schedule\n\nFestival 2026: ライブ 15:20〜15:40。特典会 16:10〜17:10。会場 RED SUN。' })).toBe(true);
  });

  test('metadata-only extraction stays explicit at the search and scrape boundaries', () => {
    const scrape = { url: 'https://example.com', title: 'Event', content: '# Event\n\nInformation unavailable.', description: 'Event metadata', contentStatus: 'metadata_only', events: [{ name: 'Event', startDate: '2026-04-19T06:20:00Z' }] };
    const result = projectRequestedScrapeFormats(scrape, ['markdown'], { minMarkdownChars: 50, markdownFallback: '# Event\n\nSearch snippet' });
    expect(result.contentStatus).toBe('metadata_only');
    expect(result.events).toEqual(scrape.events);
    expect(result.isSnippetFallback).toBe(true);
    expect(isUsableScrape(result)).toBe(false);
    expect(formatCompactScrapeResult(scrape as any).contentStatus).toBe('metadata_only');
  });
});

describe('calendar chrome with several events', () => {
  test('callout lines for several events do not count as page content', () => {
    const callouts = ['A', 'B', 'C'].map((n) => `> 📅 **イベント情報**: Festival ${n} (日時: 2026-04-19T06:20:00Z | 会場: RED SUN)`).join('\n');
    const markdown = `---\nsiteName: "Calendar"\n---\n\n${callouts}\n> 📅 **イベント情報**: ほか 2 件\n\nMon\n\nTue\n\nWed\n\nThu\n\nFri\n\nSat\n\nSun\n\n28\n\n29\n\n30\n\n1\n\n2\n\n3`;
    expect(isUsableScrape({ markdown })).toBe(false);
  });
});

describe('ボットかどうかの確認画面', () => {
  // 確認の文が 8 回並ぶページ（587 字）は、くり返しを除くと 1 文しかない
  const repeated = `Shop-Verification ${'To continue, please complete the verification test below. '.repeat(10)}`;
  const screens = [
    repeated,
    'Verify you are human by completing the action below.\n\nexample.com needs to review the security of your connection before proceeding.',
    "Enter the characters you see below\n\nSorry, we just need to make sure you're not a robot. For best results, please make sure your browser is accepting cookies.",
    'Our systems have detected unusual traffic from your computer network. This page checks to see if it is really you sending the requests.',
    'Press & Hold to confirm you are a human (and not a bot).\n\nReference ID 0f3c',
    'Let us know you’re human (no robots allowed)',
    '下に表示されている文字を入力してください\n\n申し訳ありませんが、お客様がロボットでないことを確認させていただく必要があります。',
    '続行するには、セキュリティチェックを完了してください。\n\nこのページは自動で移動します。',
    'アクセスを続けるには、画像認証を完了してください。あなたが人間であることを確認しています。',
    'One more step\n\nPlease complete the security check to access www.example.com',
    '人間であることを確認するには、以下の操作を完了してください。',
  ];

  test('確認の文しか無いページは、本文が無いものとして扱う（静的な取得ならブラウザで開き直し、それでも同じなら本文にしない）', () => {
    for (const markdown of screens) {
      expect(hasMeaningfulPageContent(markdown), markdown.slice(0, 60)).toBe(false);
      expect(isUsableScrape({ markdown }), markdown.slice(0, 60)).toBe(false);
      expect(isRenderStillBlockedOrBlank({ html: '', bodyOnlyMarkdown: markdown }), markdown.slice(0, 60)).toBe(true);
    }
  });

  test('確認の仕組みについて書いた記事や、問い合わせの欄に一言あるだけのページは、本文として残す', () => {
    const article = `# CAPTCHA の仕組み\n\n${Array.from({ length: 12 }, (_, i) => `方式 ${i + 1} の画像認証は、ロボットではないことを確認するために使われ、利用者に ${i + 2} 枚の画像を選ばせます。`).join('\n\n')}`;
    const form = '# お問い合わせ\n\n営業時間は平日 10:00〜18:00 です。電話は 03-0000-0000 へ。\n\n- お名前\n- メール\n- ご用件\n\n私はロボットではありません\n\n送信';
    const formAtTheEnd = form.replace('私はロボットではありません', 'ロボットでないことを確認するため、チェックを入れてください').replace('へ。', `へ。${'受付の案内です。'.repeat(12)}`);
    for (const markdown of [article, form, formAtTheEnd]) expect(hasMeaningfulPageContent(markdown), markdown.slice(0, 40)).toBe(true);
  });

  test('同じ言葉の入った短いお知らせは、本文として残す（会場や空港の検査・記事・使い方の案内）', () => {
    for (const markdown of [
      '# ご来場の皆さまへ\n\n会場入口にてセキュリティチェックを行っております。お手荷物の確認にご協力ください。\n\n開場 17:00 / 開演 18:00',
      '保安検査場でセキュリティチェックを完了してから、出国審査へお進みください。搭乗口は出発の 10 分前に閉まります。',
      'ご搭乗の前に、セキュリティチェックを完了してください。',
      'You must pass the security check at least 30 minutes before departure. Gate B12 closes at 10:40.',
      'Please complete the security check before boarding. Liquids over 100 ml are not allowed.',
      '# 新しい本人確認の技術\n\n人間であることを証明する新技術を発表しました。価格は 3 万円で、4 月に発売します。',
      '「画像認証を行ってください」と表示されたときは、画面の数字を入力します。見えにくいときは、更新のボタンを押すと、別の画像に替わります。',
      "I can't solve the captcha on the login page. Support replied that the audio version works in every browser.",
    ]) expect(hasMeaningfulPageContent(markdown), markdown.slice(0, 40)).toBe(true);
  });
});
