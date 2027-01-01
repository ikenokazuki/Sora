/**
 * 情報検索理論 (IR) & 先端 RAG アルゴリズムモジュール
 * 
 * 外部ベクトルDBや巨大モデルに依存せず、決定論的かつインメモリ超高速 (<0.05ms) で
 * LLM の想起率・トークン効率を最大化するアルゴリズム：
 * 
 * - MMR (Maximal Marginal Relevance / 貪欲多様性最大化による冗長性根絶)
 */

// =========================================================================
// MMR (Maximal Marginal Relevance / 最大限界関連度)
// =========================================================================

export interface MmrOptions<T> {
  getScore: (item: T) => number;
  getText: (item: T) => string;
  limit: number;
  lambda?: number; // 適合度 vs 新規性のトレードオフ係数 (0.0: 完全多様性, 1.0: 通常スコア順, デフォルト: 0.7)
}

/**
 * 日本語・英語テキストから比較用単語トークン集合を抽出
 */
export function extractSimilarityTokens(text: string): Set<string> {
  const words = new Set<string>();
  if (!text) return words;

  try {
    const segmenter = new Intl.Segmenter('ja', { granularity: 'word' });
    for (const seg of segmenter.segment(text.toLowerCase())) {
      if (seg.isWordLike) {
        const w = seg.segment.trim();
        if (w.length >= 2) {
          words.add(w);
        }
      }
    }
  } catch {
    // Intl.Segmenter がない環境のフォールバック
    const raw = text.toLowerCase().split(/[\s,._!?。、！？()[\]「」『』]+/);
    for (const w of raw) {
      if (w.length >= 2) words.add(w);
    }
  }

  return words;
}

function tokenSetSimilarity(termsA: Set<string>, termsB: Set<string>): number {
  if (termsA.size === 0 || termsB.size === 0) return 0;

  let intersection = 0;
  for (const term of termsA) {
    if (termsB.has(term)) {
      intersection++;
    }
  }

  const jaccard = intersection / (termsA.size + termsB.size - intersection);
  const overlap = intersection / Math.min(termsA.size, termsB.size);

  return Math.max(jaccard, overlap);
}
/**
 * 候補アイテム群から、クエリ適合度と既存選択アイテムとの類似度ペナルティのトレードオフを
 * 貪欲に最大化して多様なアイテムを選択する (Maximal Marginal Relevance)。
 * 
 * 計算量: O(K * N) (K = limit, N = candidates.length)
 */
export function selectMaximalMarginalRelevance<T>(
  candidates: T[],
  options: MmrOptions<T>
): T[] {
  if (!candidates || candidates.length === 0) return [];
  const limit = Math.min(Math.max(options.limit, 1), candidates.length);
  const lambda = Math.min(Math.max(options.lambda ?? 0.7, 0), 1);

  if (candidates.length <= 1 || limit === 1) {
    return [candidates[0]];
  }

  // スコアの最大値で正規化 (0〜1 スケール)
  const rawScores = candidates.map((c) => Math.max(options.getScore(c), 0));
  const maxScore = Math.max(...rawScores);
  const normalizedScores = rawScores.map((s) => (maxScore > 0 ? s / maxScore : 0));

  // テキストと語の集合のキャッシュ（組ごとに分かち書きし直すと、件数 K で K^2 倍遅くなる）
  const texts = candidates.map((c) => options.getText(c));
  const tokenSets = texts.map((t) => extractSimilarityTokens(t));
  const similarity = (a: number, b: number) =>
    !texts[a] || !texts[b] ? 0 : texts[a] === texts[b] ? 1.0 : tokenSetSimilarity(tokenSets[a], tokenSets[b]);

  const selectedIndices: number[] = [];
  const remainingIndices = new Set<number>(candidates.map((_, idx) => idx));
  // 選択済みのものとの最大の類似度。1 件選ぶたびに、その 1 件とだけ比べて更新する（選択済みの全部と比べ直すと、limit の二乗の時間になる）
  const maxSimilarity = new Float64Array(candidates.length);
  const select = (idx: number) => {
    selectedIndices.push(idx);
    remainingIndices.delete(idx);
    if (selectedIndices.length >= limit) return;
    for (const candIdx of remainingIndices) maxSimilarity[candIdx] = Math.max(maxSimilarity[candIdx], similarity(candIdx, idx));
  };

  // 1件目は最高スコアのものを採択（全部 0 点なら先頭）
  select(Math.max(normalizedScores.indexOf(1), 0));

  // 2件目以降を MMR 基準で貪欲選択
  while (selectedIndices.length < limit) {
    let bestMmrScore = -Infinity;
    let bestCandidateIdx = -1;

    for (const candIdx of remainingIndices) {
      // MMR 目的関数: λ * Relevance - (1 - λ) * MaxSimilarity
      const mmrScore = lambda * normalizedScores[candIdx] - (1 - lambda) * maxSimilarity[candIdx];

      if (mmrScore > bestMmrScore) {
        bestMmrScore = mmrScore;
        bestCandidateIdx = candIdx;
      }
    }

    if (bestCandidateIdx < 0) break;
    select(bestCandidateIdx);
  }

  return selectedIndices.map((idx) => candidates[idx]);
}
