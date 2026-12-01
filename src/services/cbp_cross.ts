// 米国税関（CBP）の分類判例（CROSS）。分類判例は「普段の言葉」と法令の用語をつなぐ手がかりになる。
// 照会先は手元の判例の索引（cross_index.ts）。CBP の検索 API（rulings.cbp.gov）は 2026 年 11 月からボット対策の後ろにあり、
// プログラムからは 403 になる（避けることはしない）ので、引かない（v5.0.0 で、照会先を選ぶ設定ごと廃止）。
// 判例は HTS の推測の根拠として添えるだけで、10 桁は関税分類モデル（hts_model.ts）が決める。照会に失敗しても推測は止めない。
import { errorMessage } from '../errors.js';
import { CROSS_RULING_URL, crossIndexPendingNote, searchCrossIndex } from './cross_index.js';

export { CROSS_RULING_URL };
const PAGE_SIZE = 10;
// ヒットが多すぎる語（model, table など）は、上位の判例が商品と無関係になるので使わない。
// 手元の索引（約 6 万件）の 250 は dev だけで決めた（150〜300 で同じ、500 以上で下がる。docs/evaluations/hts-predict/results.md）。
const MAX_TOTAL_HITS = 250;

export interface CrossRuling {
  rulingNumber: string;
  subject: string;
  date: string;
  /** 判例が挙げた分類コード（数字のみ、6〜10 桁）。 */
  tariffs: string[];
  url: string;
}

export type CrossStatus = 'ok' | 'no_rulings' | 'unavailable';

export interface CrossLookup {
  status: CrossStatus;
  /** 判例が得られた照会語（最後に試したもの）。 */
  query?: string;
  rulings: CrossRuling[];
  error?: string;
}

type CrossSearch = (term: string, limit: number) => { rulings: CrossRuling[]; totalHits: number } | undefined;
let searchForTest: CrossSearch | undefined;

/** テスト用: 判例の検索（手元の索引）を差し替える。undefined で、手元の索引に戻す */
export function setCrossSearchForTest(search?: CrossSearch): void {
  searchForTest = search;
}

/**
 * 照会語を順に試し、判例を target 件まで集める。検索は AND 条件で、語が多いと 0 件になる。
 * 具体的な照会語の判例（"leather coaster" の 4205.00 など少数でも的確なもの）を先頭に残し、足りない分を
 * 一般的な照会語（"coaster" の 132 件）で補う。照会語は具体的なものから渡す。
 */
export async function lookupCrossRulings(queries: string[], target = PAGE_SIZE): Promise<CrossLookup> {
  const seen = new Set<string>();
  const rulings: CrossRuling[] = [];
  const used: string[] = [];
  const found = (): CrossLookup => (rulings.length > 0 ? { status: 'ok', query: used.join(' / '), rulings } : { status: 'no_rulings', rulings: [] });
  for (const q of queries) {
    if (rulings.length >= target) break;
    try {
      const hit = (searchForTest ?? searchCrossIndex)(q, PAGE_SIZE);
      if (!hit) return { status: 'unavailable', rulings: [], error: crossIndexPendingNote() };
      const { rulings: got, totalHits } = hit;
      if (totalHits > MAX_TOTAL_HITS) break; // これ以降の照会語はさらに短く、より一般的になる
      let added = false;
      for (const r of got) {
        if (seen.has(r.rulingNumber) || rulings.length >= target) continue;
        seen.add(r.rulingNumber);
        rulings.push(r);
        added = true;
      }
      if (added) used.push(q);
    } catch (err) {
      return rulings.length > 0 ? found() : { status: 'unavailable', rulings: [], error: errorMessage(err) };
    }
  }
  return found();
}
