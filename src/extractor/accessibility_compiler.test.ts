import { describe, it, expect } from 'bun:test';
import { computeEvidenceDiagnostics } from './accessibility_compiler.js';

describe('Accessibility Compiler (Evidence-Preserving Data Plane)', () => {
  describe('computeEvidenceDiagnostics', () => {
    it('十分な語句が一致する場合、高いカバレッジと weakEvidenceSignal: false を返すこと', () => {
      const content = 'Sora は Bun 最適化された Web スクレイピング サーバーです。';
      const query = 'Sora Bun スクレイピング';
      const diag = computeEvidenceDiagnostics(content, query, 3, 2.5);

      expect(diag.queryCoverage).toBeGreaterThanOrEqual(0.7);
      expect(diag.weakEvidenceSignal).toBe(false);
      expect(diag.candidateCount).toBe(3);
      expect(diag.topScore).toBe(2.5);
      expect(diag.matchedTerms).toContain('sora');
      expect(diag.matchedTerms).toContain('bun');
    });

    it('クエリ語句がほとんど含まれない場合、weakEvidenceSignal: true と客観的理由を返すこと', () => {
      const content = '本日の天気は晴天です。東京地方は南の風が吹くでしょう。';
      const query = '量子コンピュータ アルゴリズム QPU';
      const diag = computeEvidenceDiagnostics(content, query, 0, 0);

      expect(diag.queryCoverage).toBe(0);
      expect(diag.weakEvidenceSignal).toBe(true);
      expect(diag.reasons).toContain('no_matching_blocks');
      expect(diag.reasons).toContain('low_query_coverage');
    });

    it('空クエリの場合は安全にハンドリングされること', () => {
      const diag = computeEvidenceDiagnostics('本文', '');
      expect(diag.weakEvidenceSignal).toBe(true);
      expect(diag.reasons).toContain('empty_query');
    });
  });
});
