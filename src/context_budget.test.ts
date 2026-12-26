import { describe, expect, test } from 'bun:test';
import { measureContext } from '../scripts/measure-context.js';

/**
 * モデルの文脈に載る固定の量（tools/list）を、実際のクライアントが受け取る HTTP の経路で測って守る。
 * しきい値は 2026-10-15 の実測（既定 24,457、全ツール 59,988）に小さな余裕を足した値。
 * 2026-10-25 に YouTube の字幕のツール（v5.0.0 からは get_youtube）を足して全ツールを 61,500 から 62,500 に上げた（足す前 60,555、足した後 61,876。既定は 24,728 のまま）。
 * 2026-10-26 に動画検索（v5.0.0 からは search_media の type: video）に期間（updated）と動画サイト（platform）を足して全ツールを 63,000 に上げた
 * （足す前 62,284、説明文の重複を削って足した後 62,556。既定は 24,861 のまま）。
 * 2026-10-26 に YouTube のチャンネルのツール（v5.0.0 からは get_youtube）を足して全ツールを 64,000 に上げた（足す前 62,556、足した後 63,342。既定は 24,861、instructions は 8,750 のまま。遅延ツールなので、使うまでは初期の一覧に載らない）。
 * v5.2.0 で、既定を全ツールにした（上の「既定」は、今の SORA_MCP_DEFER_TOOLS=true のこと）。
 * v5.3.0 で、説明の重複を消したぶん下げた（実測: 初期公開の 13 ツール 23,260、全ツール 59,490）。貿易のツールの「推測値のでっち上げ厳禁」は、弱めると AI が属性を推測で埋める数が増えたので残した。
 * ツールや引数の説明を増やして超えたときは、増やす理由を確かめたうえで、意識してしきい値を上げる
 * （`bun scripts/measure-context.ts` で現在の値を出せる。上げたらコミットメッセージに理由を書く）。
 */
const LIMITS = { coreToolsListChars: 24_000, allToolsListChars: 61_000 };

describe('context budget', () => {
  test('tools/list over HTTP stays within the pinned size', async () => {
    const measured = await measureContext();
    expect(measured.coreToolsList.tools).toBe(13);
    expect(measured.coreToolsList.chars).toBeLessThanOrEqual(LIMITS.coreToolsListChars);
    expect(measured.allToolsList.tools).toBe(33);
    expect(measured.allToolsList.chars).toBeLessThanOrEqual(LIMITS.allToolsListChars);
  });
});
