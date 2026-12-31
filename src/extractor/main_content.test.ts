import { describe, expect, test } from 'bun:test';
import * as cheerio from 'cheerio';
import { contentCandidate, isThinContent, questionButtonsAsText } from './main_content.js';

test('isThinContent: コメント欄と、横の欄（aside・sidebar）の文章は、ページの文章に数えない', () => {
  const other = `<p>${'朝の光の中で、川沿いの道を歩いた。'.repeat(50)}</p>`;
  const isThin = (open: string) => isThinContent(cheerio.load(`<body><div class="post">短い記事です。</div>${open}${other}`), contentCandidate('短い記事です。'), true);
  for (const open of ['<div id="comments">', '<ol class="comment-list">', '<aside>', '<div id="sidebar">', '<div class="col sidebar">']) expect(isThin(open)).toBe(false);
  for (const open of ['<div>', '<div class="has-sidebar">', '<div id="commentary">']) expect(isThin(open)).toBe(true);
});

describe('questionButtonsAsText（ボタンに入った質問を、本文の取り出しが除かないようにする）', () => {
  test('見出しの文がボタンだけなら、見出しの文にする', () => {
    expect(questionButtonsAsText('<h3 class="q"><button aria-expanded="false">駐車場の料金<svg><path d="M0"/></svg></button></h3><div>無料です。</div>')).toBe(
      '<h3 class="q"><span aria-expanded="false">駐車場の料金<svg><path d="M0"/></svg></span></h3><div>無料です。</div>',
    );
    // 間に飾りの要素があっても、属性に > があっても（Tailwind）同じ
    expect(questionButtonsAsText('<dt>\n<span><BUTTON class="[&[data-state=open]>svg]:rotate-180">送料</BUTTON></span> <i></i></dt>')).toContain('<span class="[&[data-state=open]>svg]:rotate-180">送料</span>');
  });

  test('見出しに、ボタンのほかの文があれば、ボタンは操作の部品のまま', () => {
    for (const html of ['<h2>設定の手順 <button>リンクをコピー</button></h2>', '<h2><button>戻る</button>設定の手順</h2>']) expect(questionButtonsAsText(html)).toBe(html);
  });

  test('見出しの外では、「?」「？」で終わるボタンだけを、文として残す', () => {
    expect(questionButtonsAsText('<button type="button">予約は必要ですか？<span class="icon">▼</span></button><p>不要です。</p>')).toBe(
      '<div type="button">予約は必要ですか？<span class="icon">▼</span></div><p>不要です。</p>',
    );
    const html = '<button>送信</button><button aria-expanded="false">絞り込み</button><a href="/?q=1">一覧</a><button data-url="/?">検索</button>';
    expect(questionButtonsAsText(html)).toBe(html);
    // 問いの文が無い、説明を開く印は、文や値の途中にあるので、ボタンのまま
    for (const mark of ['?', '？', ' <b>?</b> ', '(?)']) expect(questionButtonsAsText(`<p>送料 <button>${mark}</button> は無料です。</p>`)).toBe(`<p>送料 <button>${mark}</button> は無料です。</p>`);
  });

  test('悪意のある長い入力でも、長さに比例する時間で終わる', () => {
    for (const unit of ['<h1>', '<h1><button>', '<button>', '<button>?</button>', '?', '<h1><b> ', '</button>', '<button', '? ']) {
      const started = performance.now();
      questionButtonsAsText(unit.repeat(200_000 / unit.length));
      questionButtonsAsText(`<h1><button>${unit.repeat(200_000 / unit.length)}</button></h1>`);
      expect(performance.now() - started).toBeLessThan(1000);
    }
  });
});
