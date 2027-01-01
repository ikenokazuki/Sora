/** 本文に検索語が無いとき、検索結果の抜粋か説明文から作るハイライトの書き出し。ページの本文の根拠ではない */
export const SNIPPET_EVIDENCE_PREFIX = '> 📌 **補完証拠 (スニペット)**: ';

/** ハイライトが、ページの本文でなく、検索結果の抜粋か説明文から作ったものか */
export const isSnippetEvidence = (highlights: readonly unknown[]): boolean =>
  typeof highlights[0] === 'string' && highlights[0].startsWith(SNIPPET_EVIDENCE_PREFIX);

export interface HighlightTextItem {
  text?: unknown;
}

export function canonicalHighlightTexts(
  highlights?: readonly string[] | null,
  highlightItems?: readonly HighlightTextItem[] | null,
): string[] | undefined {
  const direct = (highlights ?? []).filter(
    (value): value is string =>
      typeof value === 'string' && value.trim().length > 0,
  );
  if (direct.length > 0) return [...direct];

  const fallback = (highlightItems ?? [])
    .map((item) => item?.text)
    .filter(
      (value): value is string =>
        typeof value === 'string' && value.trim().length > 0,
    );

  return fallback.length > 0 ? fallback : undefined;
}

export function stripHighlightInternals(
  record: Record<string, any>,
): Record<string, any> {
  const clean = { ...record };
  const canonical = canonicalHighlightTexts(
    Array.isArray(clean.highlights) ? clean.highlights : undefined,
    Array.isArray(clean.highlightItems) ? clean.highlightItems : undefined,
  );

  if (canonical?.length) clean.highlights = canonical;
  else delete clean.highlights;

  delete clean.highlightItems;
  delete clean.highlightDiagnostics;
  return clean;
}

/**
 * responseMode: 'evidence' で content がハイライトになったページから、同じ文の highlights を外す。
 * LLM が読む MCP の応答だけに使う（REST の応答の形は変えない）
 */
export function omitHighlightsInContent<T extends Record<string, any>>(page: T, responseMode?: string): T {
  if (responseMode !== 'evidence' || !page.content || !page.highlights) return page;
  const { highlights: _highlights, ...rest } = page;
  return rest as unknown as T;
}
