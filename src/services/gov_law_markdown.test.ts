import { describe, expect, test } from 'bun:test';
import { convertLawJsonAstToMarkdown } from './gov.js';

const el = (tag: string, children: unknown[] = [], attr: Record<string, string> = {}) => ({ tag, attr, children });
const sentence = (text: string) => el('Sentence', [text]);

describe('法令の本文の Markdown', () => {
  test('号の下の細分（イ・ロ・ハ、その下の（１）など）も、見出しつきで入れ子にして残す', () => {
    const law = el('Law', [
      el('LawBody', [
        el('LawTitle', ['テスト法']),
        el('MainProvision', [
          el('Article', [
            el('ArticleTitle', ['第一条']),
            el('Paragraph', [
              el('ParagraphSentence', [sentence('次に掲げる者をいう。')]),
              el('Item', [
                el('ItemTitle', ['一']),
                el('ItemSentence', [sentence('次のいずれかに当たる者')]),
                el('Subitem1', [
                  el('Subitem1Title', ['イ']),
                  el('Subitem1Sentence', [sentence('甲に当たる者')]),
                  el('Subitem2', [el('Subitem2Title', ['（１）']), el('Subitem2Sentence', [sentence('丙に当たる者')])]),
                ]),
                el('Subitem1', [el('Subitem1Title', ['ロ']), el('Subitem1Sentence', [sentence('乙に当たる者')])]),
              ]),
              el('Item', [el('ItemTitle', ['二']), el('ItemSentence', [sentence('そのほかの者')])]),
            ]),
          ], { Num: '1' }),
        ]),
      ]),
    ]);
    const { markdown } = convertLawJsonAstToMarkdown(law);
    expect(markdown).toContain(['- **一** 次のいずれかに当たる者', '  - **イ** 甲に当たる者', '    - **（１）** 丙に当たる者', '  - **ロ** 乙に当たる者', '- **二** そのほかの者'].join('\n'));
  });
});
