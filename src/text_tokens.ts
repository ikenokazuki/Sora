/**
 * 字数の目安に掛ける倍率。英字と空白が 6 割を超える文（英語・コードのページ）は、1 トークンの字数が日本語の 2 倍以上あるので、1.6 倍にする。
 * 値は docs/evaluations/v4-highlights/results.md の「英語とコードのページ」
 */
export const charScale = (text: string): number => (text.replace(/[A-Za-z\s]+/g, '').length < text.length * 0.4 ? 1.6 : 1);

export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjkChars = (text.match(/[\u3000-\u9fff\uff00-\uffef]/g) || []).length;
  const nonCjkChars = text.length - cjkChars;
  return Math.ceil(cjkChars * 0.77 + nonCjkChars * 0.25);
}
