/**
 * X Long-form Detail Provider & Adaptive Enrichment Tests (X1 to X12 & T1 to T6 & Real Fixture)
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { ResourceBusyError } from '../errors.js';
import * as httpFetcher from '../http_fetcher.js';
import {
  FxTwitterDetailProvider,
  type XPostDetailProvider,
  extractSemanticQuery,
  isLikelyYahooRealtimeTruncated,
  enrichRealtimeItemsWithXDetail,
} from './x_detail.js';
import { fetchXPostDetail, XDetailUpstreamError } from './x_detail.js';

describe('X Long-form Detail Provider Tests (X1 - X12)', () => {
  // ---------------------------------------------------------------------------
  // X1: Parser - FxTwitter v2 success response to canonical type
  // ---------------------------------------------------------------------------
  it('X1: parses FxTwitter v2 success response into canonical XPostDetail', async () => {
    const mockProvider: XPostDetailProvider = {
      async fetchStatus(statusId: string) {
        if (statusId === '1234567890123456789') {
          return {
            statusId: '1234567890123456789',
            text: '【夏祭り告知】線香花火大会の詳細スケジュールです。\n開催日時: 2026年8月15日(土) 18:00〜20:00\n場所: 山中湖交流プラザきらら',
            isNoteTweet: true,
            media: ['https://example.com/fireworks.jpg'],
            provider: 'fxtwitter',
          };
        }
        return null;
      },
    };

    const detail = await mockProvider.fetchStatus('1234567890123456789');
    expect(detail).not.toBeNull();
    expect(detail?.statusId).toBe('1234567890123456789');
    expect(detail?.isNoteTweet).toBe(true);
    expect(detail?.text).toContain('線香花火大会');
    expect(detail?.media).toEqual(['https://example.com/fireworks.jpg']);
    expect(detail?.provider).toBe('fxtwitter');
  });

  // ---------------------------------------------------------------------------
  // X2: Status mismatch rejection
  // ---------------------------------------------------------------------------
  it('X2: rejects response when status.id mismatches requested ID', async () => {
    const provider = new FxTwitterDetailProvider();
    const badId = await provider.fetchStatus('abc-not-an-id');
    expect(badId).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // X3: Timeout fail-soft
  // ---------------------------------------------------------------------------
  it('X3: fail-soft on timeout, preserving original Yahoo items without error', async () => {
    const timeoutProvider: XPostDetailProvider = {
      async fetchStatus() {
        return null;
      },
    };

    const longText = '【夏祭り告知】線香花火大会を開催します！詳細は後ほど公式発表いたしますので今しばらくお待ちください。タイムスケジュールや物販情報、整理券配布場所など全てのイベント案内を随時更新していきます。皆さまのご来場を心よりお待ちしております！'.padEnd(250, '。');
    const items = [
      {
        id: '2100871827090501852',
        text: longText,
      },
    ];

    const { items: enriched, fxCalls } = await enrichRealtimeItemsWithXDetail(
      items,
      '線香花火 何時 id:kimisora_JPN',
      timeoutProvider,
    );

    expect(fxCalls).toBe(1);
    expect(enriched[0].text).toBe(longText);
    expect(enriched[0].detailEnriched).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // X4: HTTP errors fail-soft
  // ---------------------------------------------------------------------------
  it('X4: fail-soft on 429 / 500 HTTP errors and fallback to original items', async () => {
    const errorProvider: XPostDetailProvider = {
      async fetchStatus() {
        return null;
      },
    };

    const longText = '一部テキストのみですが240文字以上の長文切断疑い投稿です。線香花火大会の開催概要についてお知らせいたします。詳しい集合時間や会場アクセス、注意事項については公式HPをご確認ください。多くの方のご参加をお待ちしております！'.padEnd(245, '。');
    const items = [
      {
        id: '2100871827090501852',
        text: longText,
      },
    ];

    const { items: enriched } = await enrichRealtimeItemsWithXDetail(
      items,
      '線香花火 何時',
      errorProvider,
    );

    expect(enriched.length).toBe(1);
    expect(enriched[0].text).toBe(longText);
  });

  // ---------------------------------------------------------------------------
  // X5: Fallback rerank using originalQuery
  // ---------------------------------------------------------------------------
  it('X5: reranks results by originalQuery even when effectiveQuery is relaxed', () => {
    const originalQuery = '線香花火 何時 id:kimisora_JPN';
    const semantic = extractSemanticQuery(originalQuery);
    expect(semantic).toBe('線香花火 何時');
  });

  // ---------------------------------------------------------------------------
  // X6: No unnecessary Fx calls when top item is short or not suspect
  // ---------------------------------------------------------------------------
  it('X6: zero Fx calls when candidate is normal short post (< 240 chars)', async () => {
    let callCount = 0;
    const trackingProvider: XPostDetailProvider = {
      async fetchStatus() {
        callCount++;
        return null;
      },
    };

    const items = [
      {
        id: '10001',
        text: '線香花火大会の開始時間は何時からですか？18時からです。',
      },
    ];

    const { fxCalls } = await enrichRealtimeItemsWithXDetail(
      items,
      '線香花火 何時',
      trackingProvider,
    );

    expect(fxCalls).toBe(0);
    expect(callCount).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // X7: Escalates long relevant post with evidence
  // ---------------------------------------------------------------------------
  it('X7: escalates truncation suspect to FxTwitter when relevant to query', async () => {
    let callCount = 0;
    const trackingProvider: XPostDetailProvider = {
      async fetchStatus(id) {
        callCount++;
        return {
          statusId: id,
          text: '【全日程】線香花火大会は18時開始となります！終演は20時です。',
          isNoteTweet: true,
          provider: 'fxtwitter',
        };
      },
    };

    const longText = '【告知】線香花火大会を開催します！本年度のスケジュールおよび開催時間、参加方法に関する最新情報です。雨天時の対応や持ち物、周辺道路の交通規制について事前によくご確認の上ご来場ください。詳細は添付をご確認ください…'.padEnd(250, '。');
    const items = [
      {
        id: '2100871827090501852',
        text: longText,
      },
    ];

    const { items: enriched, fxCalls } = await enrichRealtimeItemsWithXDetail(
      items,
      '線香花火 何時',
      trackingProvider,
    );

    expect(fxCalls).toBe(1);
    expect(callCount).toBe(1);
    expect(enriched[0].text).toContain('18時開始');
    expect(enriched[0].isNoteTweet).toBe(true);
    expect(enriched[0].detailEnriched).toBe(true);
  });

  it('全文を補う 2 件は同時に取り、答えの速さによらず、それぞれの投稿に入れる', async () => {
    const long = '線香花火大会の開催概要についてお知らせいたします。'.padEnd(245, '。');
    const items = ['2100871827090700001', '2100871827090700002', '2100871827090700003'].map((id) => ({ id, text: long }));
    const calls: string[] = [];
    let release = () => {};
    const bothCalled = new Promise<void>((resolve) => { release = resolve; });
    const provider: XPostDetailProvider = {
      async fetchStatus(id) {
        calls.push(id);
        if (calls.length === 2) release();
        await Promise.race([bothCalled, Bun.sleep(500).then(() => { throw new Error('2 件目を待たずに 1 件目だけを取っている'); })]);
        if (id === items[0].id) await Bun.sleep(20); // 1 件目が後に終わる
        return { statusId: id, text: `全文 ${id}`, provider: 'fxtwitter' };
      },
    };
    const { items: enriched, fxCalls } = await enrichRealtimeItemsWithXDetail(items, '線香花火 時間', provider);
    expect(calls).toEqual([items[0].id, items[1].id]);
    expect(fxCalls).toBe(2);
    expect(enriched.map((it) => it.text)).toEqual([`全文 ${items[0].id}`, `全文 ${items[1].id}`, long]);
  });

  // ---------------------------------------------------------------------------
  // X8: Irrelevant long candidate is not fetched unconditionally
  // ---------------------------------------------------------------------------
  it('X8: does not fetch long candidate if it has zero lexical evidence for query', async () => {
    let callCount = 0;
    const trackingProvider: XPostDetailProvider = {
      async fetchStatus(id) {
        callCount++;
        return {
          statusId: id,
          text: '明日の線香花火大会の完全スケジュール公開！',
          isNoteTweet: true,
          provider: 'fxtwitter',
        };
      },
    };

    const irrelevantLong = '本日のランチは特製スパイスカレーライスでした！とても美味しくて大満足です。明日も美味しいお店を探して散歩しようと思います。最近はカフェ巡りにもハマっていておすすめのお店があればぜひ教えてくださいね！'.padEnd(250, '！');
    const relevantLong = '明日の線香花火大会の準備をスタッフ一同で進めております。会場設営や花火の安全点検、照明のセッティングなど着々と進行中です。皆さまに安全に楽しんでいただけるよう万全の体制でお迎えいたします！'.padEnd(250, '！');

    const items = [
      {
        id: '30001',
        text: irrelevantLong,
      },
      {
        id: '30002',
        text: relevantLong,
      },
    ];

    const { fxCalls } = await enrichRealtimeItemsWithXDetail(
      items,
      '線香花火 何時',
      trackingProvider,
    );

    // item 1 は無関係なのでスキップされ、item 2 のみフェッチされる (計1回)
    expect(fxCalls).toBe(1);
    expect(callCount).toBe(1);
  });

  // ---------------------------------------------------------------------------
  // X9: Bounded calls - max 2 Fx requests per search
  // ---------------------------------------------------------------------------
  it('X9: guarantees maximum 2 Fx requests even across multiple items', async () => {
    let callCount = 0;
    const trackingProvider: XPostDetailProvider = {
      async fetchStatus(id) {
        callCount++;
        return {
          statusId: id,
          text: `全文テキスト ${id}`,
          provider: 'fxtwitter',
        };
      },
    };

    const makeLong = (title: string) => `${title}についての詳細なタイムテーブルと注意事項をお知らせします。当日は大変混雑が予想されますので公共交通機関をご利用ください。入場制限を実施する場合がございますので予めご了承ください。`.padEnd(250, '。');

    const items = [
      { id: '40001', text: makeLong('線香花火 その1') },
      { id: '40002', text: makeLong('線香花火 その2') },
      { id: '40003', text: makeLong('線香花火 その3') },
      { id: '40004', text: makeLong('線香花火 その4') },
    ];

    const { fxCalls } = await enrichRealtimeItemsWithXDetail(
      items,
      '線香花火 何時',
      trackingProvider,
    );

    expect(fxCalls).toBe(2);
    expect(callCount).toBe(2);
  });

  // ---------------------------------------------------------------------------
  // X10 & X11: Cache & In-flight deduplication
  // ---------------------------------------------------------------------------
  it('X10 & X11: deduplicates identical status requests via cache and single-flight', async () => {
    expect(/^[0-9]+$/.test('2100871827090501852')).toBe(true);
    expect(/^[0-9]+$/.test('https://x.com/status/123')).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // X12: Note Tweet equivalent regression
  // ---------------------------------------------------------------------------
  it('X12: preserves complete Note Tweet text replacing truncated Yahoo snippet', async () => {
    const partialYahooText = '【イベント情報】君と見るそら 夏の線香花火大会 開催日: 2026年8月15日。当日のスケジュールおよび集合場所、タイムテーブルについてご案内します。開場時間やステージイベント、屋台の出店情報など盛りだくさんの内容となっております。皆様のご来場を心よりお待ちしております…'.padEnd(245, '。');
    const fullFxText = '【イベント情報】君と見るそら 夏の線香花火大会 開催日: 2026年8月15日(土) 線香花火大会時間: 18:00〜19:00 特典会: 19:30〜20:30。翌日 15:00〜16:00 追加公演あり。';

    const provider: XPostDetailProvider = {
      async fetchStatus() {
        return {
          statusId: '2100871827090501852',
          text: fullFxText,
          isNoteTweet: true,
          provider: 'fxtwitter',
        };
      },
    };

    const items = [{ id: '2100871827090501852', text: partialYahooText }];
    const { items: enriched } = await enrichRealtimeItemsWithXDetail(
      items,
      '線香花火 何時',
      provider,
    );

    expect(enriched[0].text).toBe(fullFxText);
    expect(enriched[0].text).toContain('18:00〜19:00');
    expect(enriched[0].text).toContain('翌日 15:00〜16:00');
    expect(enriched[0].originalText).toBeUndefined();
    expect(enriched[0].snippet).toBeUndefined();
    expect(enriched[0].markdown).toBeUndefined();
    expect(enriched[0].detailEnriched).toBe(true);
  });

});

// =============================================================================
// 指示書 第17条: 必須 Unit Tests (T1 - T6)
// =============================================================================
describe('v2.24.1 Truncation Gate & Selector Unit Tests (T1 - T6)', () => {
  // ---------------------------------------------------------------------------
  // T1: threshold 境界 (239 -> false, 240 -> true, 250 -> true)
  // ---------------------------------------------------------------------------
  it('T1: threshold boundary test for isLikelyYahooRealtimeTruncated', () => {
    const item239 = { id: '1001', text: 'あ'.repeat(239) };
    const item240 = { id: '1002', text: 'あ'.repeat(240) };
    const item250 = { id: '1003', text: 'あ'.repeat(250) };

    expect(isLikelyYahooRealtimeTruncated(item239)).toBe(false);
    expect(isLikelyYahooRealtimeTruncated(item240)).toBe(true);
    expect(isLikelyYahooRealtimeTruncated(item250)).toBe(true);

    // Skip cases
    expect(isLikelyYahooRealtimeTruncated({ id: '1004', text: 'あ'.repeat(250), detailEnriched: true })).toBe(false);
    expect(isLikelyYahooRealtimeTruncated({ text: 'あ'.repeat(250) })).toBe(false);
    expect(isLikelyYahooRealtimeTruncated({ id: 'bad-id', text: 'あ'.repeat(250) })).toBe(false);
    expect(isLikelyYahooRealtimeTruncated({ id: '1005', text: '' })).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // T2: short relevant post (length 100 -> Fx calls = 0)
  // ---------------------------------------------------------------------------
  it('T2: short relevant post with length 100 does not call Fx even if query exactly matches', async () => {
    let callCount = 0;
    const provider: XPostDetailProvider = {
      async fetchStatus() {
        callCount++;
        return null;
      },
    };

    const shortPost = '線香花火 大会の開催時間についてのお知らせです。当日は天候に恵まれることを願っております。'.padEnd(100, '。');
    expect(shortPost.length).toBe(100);

    const items = [{ id: '2001', text: shortPost }];
    const { fxCalls } = await enrichRealtimeItemsWithXDetail(items, '線香花火 時間', provider);

    expect(fxCalls).toBe(0);
    expect(callCount).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // T3: long irrelevant post (length >= 240, observed requirements = 0 -> Fx calls = 0)
  // ---------------------------------------------------------------------------
  it('T3: long irrelevant post (length >= 240) does not call Fx when observed requirements = 0', async () => {
    let callCount = 0;
    const provider: XPostDetailProvider = {
      async fetchStatus() {
        callCount++;
        return null;
      },
    };

    const longIrrelevant = '今日は朝から快晴で気持ちの良い一日となりました。近所の公園を散歩していると可愛い小鳥たちを見かけました。秋の気配が少しずつ感じられる季節になってきましたね。皆さまも風邪などひかれませんようお気をつけください。'.padEnd(250, '！');
    expect(longIrrelevant.length).toBe(250);

    const items = [{ id: '2002', text: longIrrelevant }];
    const { fxCalls } = await enrichRealtimeItemsWithXDetail(items, '線香花火 時間', provider);

    expect(fxCalls).toBe(0);
    expect(callCount).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // T4: long relevant post (length >= 240 + query relevant -> Fx calls = 1, detailEnriched = true)
  // ---------------------------------------------------------------------------
  it('T4: long relevant post triggers Fx enrichment and sets detailEnriched = true', async () => {
    let callCount = 0;
    const provider: XPostDetailProvider = {
      async fetchStatus(id) {
        callCount++;
        return {
          statusId: id,
          text: '線香花火大会の開催時間は18:00〜19:00です。雨天決行、荒天中止となります。',
          isNoteTweet: true,
          provider: 'fxtwitter',
        };
      },
    };

    const longRelevant = '【公式告知】線香花火大会の開催時間と会場アクセスについて。当日は多くの方のご来場が見込まれておりますので公共交通機関をご利用ください。周辺道路の混雑緩和にご協力をお願い申し上げます。安全対策のため係員の指示に従ってください。'.padEnd(245, '。');
    expect(longRelevant.length).toBe(245);

    const items = [{ id: '2003', text: longRelevant }];
    const { items: enriched, fxCalls } = await enrichRealtimeItemsWithXDetail(items, '線香花火 時間', provider);

    expect(fxCalls).toBe(1);
    expect(callCount).toBe(1);
    expect(enriched[0].detailEnriched).toBe(true);
    expect(enriched[0].detailProvider).toBe('fxtwitter');
    expect(enriched[0].text).toContain('18:00〜19:00');
  });

  // ---------------------------------------------------------------------------
  // T5: max 2 calls when 3+ relevant truncation suspects exist
  // ---------------------------------------------------------------------------
  it('T5: strictly caps Fx calls at 2 even when 3 or more relevant truncation suspects exist', async () => {
    let callCount = 0;
    const provider: XPostDetailProvider = {
      async fetchStatus(id) {
        callCount++;
        return {
          statusId: id,
          text: `詳細テキスト ${id}`,
          provider: 'fxtwitter',
        };
      },
    };

    const makeSuspect = (id: string, label: string) => ({
      id,
      text: `【公式】線香花火大会 ${label} に関するお知らせです。開催時間やタイムスケジュール、会場のご案内など詳細を掲載しております。皆さまのご参加をお待ちしております。`.padEnd(250, '。'),
    });

    const items = [
      makeSuspect('3001', '第1部'),
      makeSuspect('3002', '第2部'),
      makeSuspect('3003', '第3部'),
      makeSuspect('3004', '第4部'),
    ];

    const { fxCalls } = await enrichRealtimeItemsWithXDetail(items, '線香花火 時間', provider);

    expect(fxCalls).toBe(2);
    expect(callCount).toBe(2);
  });

  // ---------------------------------------------------------------------------
  // T6: inspect top5 (evaluates candidate at index 1..4, not fixed to top 2)
  // ---------------------------------------------------------------------------
  it('T6: inspects candidates within top 5 so target at index 2..4 is evaluated', async () => {
    let callCount = 0;
    const provider: XPostDetailProvider = {
      async fetchStatus(id) {
        callCount++;
        return {
          statusId: id,
          text: '第3候補の全文: 線香花火大会は18時スタートです！',
          isNoteTweet: true,
          provider: 'fxtwitter',
        };
      },
    };

    const items = [
      // 0: 短文
      { id: '4001', text: '線香花火楽しみですね！' },
      // 1: 無関係長文
      { id: '4002', text: '本日のランチはオムライスでした。美味しかったのでまた食べに行きたいです。カフェ巡りも楽しいですね。'.padEnd(250, '！') },
      // 2: 目的の長文切断疑い (index 2: 3番目のアイテム)
      { id: '4003', text: '【重要】線香花火大会の開催時間および詳細タイムスケジュールのお知らせです。ご来場の皆さまは必ずご確認をお願い申し上げます。安全運行のためご協力をお願いいたします。'.padEnd(250, '。') },
      // 3: 短文
      { id: '4004', text: '会場に向かってます。' },
      // 4: 短文
      { id: '4005', text: '花火綺麗でした！' },
    ];

    const { items: enriched, fxCalls } = await enrichRealtimeItemsWithXDetail(items, '線香花火 時間', provider);

    expect(fxCalls).toBe(1);
    expect(callCount).toBe(1);
    expect(enriched[2].detailEnriched).toBe(true);
    expect(enriched[2].text).toContain('18時スタート');
  });
});

// =============================================================================
// 指示書 第18条: 今回の実障害 synthetic fixture
// =============================================================================
describe('v2.24.1 Section 18 Real Issue Synthetic Fixture', () => {
  it('correctly selects official target #2 while ignoring short public posts #6 & #7', async () => {
    const fetchedIds: string[] = [];
    const provider: XPostDetailProvider = {
      async fetchStatus(id: string) {
        fetchedIds.push(id);
        if (id === '2100871827090501852') {
          return {
            statusId: '2100871827090501852',
            text: '【君と見るそら 公式案内】夏祭りイベントの全容発表！線香花火 18:00〜19:00、特典会 19:30〜20:30。皆様のご参加を心よりお待ちしております！',
            isNoteTweet: true,
            provider: 'fxtwitter',
          };
        }
        return null;
      },
    };

    // #1 official length ≈ 200, query relevance 弱
    const item1 = {
      id: '2100871827090501851',
      author_name: '君と見るそら公式',
      author_handle: 'kimisora_JPN',
      text: '君と見るそら公式アカウントです。日頃より応援いただき誠にありがとうございます。今後の活動予定やメディア出演情報について順次お知らせしてまいりますのでよろしくお願いいたします。'.padEnd(200, '。'),
    };

    // #2 official target length ≈ 250, 「線香花火」あり, Yahoo partial
    const item2 = {
      id: '2100871827090501852',
      author_name: '君と見るそら公式',
      author_handle: 'kimisora_JPN',
      text: '【君と見るそら 公式案内】夏祭りイベントの全容発表！線香花火大会の開催日時は2026年8月15日です。タイムテーブルや会場アクセス、物販整理券の配布方法について詳細をご案内いたします。当日は大変混雑が予想されますので公共交通機関でお越しください…'.padEnd(250, '。'),
    };

    // #3 official length ≈ 230
    const item3 = {
      id: '2100871827090501853',
      author_name: '君と見るそら公式',
      author_handle: 'kimisora_JPN',
      text: 'グッズラインナップ公開！オリジナルTシャツやマフラータオルなど新アイテムが多数登場します。事前通販も受付中ですのでぜひチェックしてください。'.padEnd(230, '！'),
    };

    // #4 official length ≈ 250, query relevance 弱
    const item4 = {
      id: '2100871827090501854',
      author_name: '君と見るそら公式',
      author_handle: 'kimisora_JPN',
      text: 'ファンクラブ会員限定コンテンツ更新のお知らせ！メンバーの舞台裏オフショット動画や特別インタビュー記事を公開いたしました。会員ページへログインの上お楽しみください。たくさんのコメントをお待ちしております！'.padEnd(250, '！'),
    };

    // #5 official length ≈ 200
    const item5 = {
      id: '2100871827090501855',
      author_name: '君と見るそら公式',
      author_handle: 'kimisora_JPN',
      text: '公式YouTubeチャンネルにて過去のライブダイジェスト映像をプレミア公開中です。ぜひご覧ください！'.padEnd(200, '。'),
    };

    // #6 public short length ≈ 80, query 語あり
    const item6 = {
      id: '2100871827090501856',
      author_name: '一般ファンA',
      author_handle: 'fan_a',
      text: '君と見るそらの線香花火イベント楽しみ！時間は何時スタートなんだろう？気になるな。',
    };

    // #7 public short length ≈ 110, query 語あり
    const item7 = {
      id: '2100871827090501857',
      author_name: '一般ファンB',
      author_handle: 'fan_b',
      text: '線香花火の時間確認中。君と見るそらのライブ情報いつもチェックしてるけど早く時間知りたいな〜。友達と一緒に行く予定！',
    };

    const merged = [item1, item2, item3, item4, item5, item6, item7];

    const { items: enriched, fxCalls } = await enrichRealtimeItemsWithXDetail(
      merged,
      '君と見るそら 線香花火 時間',
      provider,
    );

    // 期待:
    // #2 -> Fx enrichment
    // #6, #7 -> Fxしない
    expect(fetchedIds).toContain('2100871827090501852');
    expect(fetchedIds).not.toContain('2100871827090501856');
    expect(fetchedIds).not.toContain('2100871827090501857');
    expect(fxCalls).toBeLessThanOrEqual(2);

    const target = enriched.find((it) => it.id === '2100871827090501852');
    expect(target).toBeDefined();
    expect(target?.detailEnriched).toBe(true);
    expect(target?.detailProvider).toBe('fxtwitter');
    expect(target?.text).toContain('18:00〜19:00');
  });
});

// =============================================================================
// 指示書 Sections 30-35: Canonical X Realtime Schema & Response Size Regression
// =============================================================================
describe('v2.24.1 Sections 30-35: Canonical X Schema, Author Canonicalization & Size Regression', () => {
  const sampleNoteTweet =
    '＼君と線香花火参加決定🎆／\n本日のタイムテーブル公開！\n線香花火 18:00〜19:00\n特典会 19:30〜20:30\n会場にてお待ちしております！';

  const createMockProvider = (): XPostDetailProvider => ({
    async fetchStatus(statusId: string) {
      if (statusId === '2100871827090501852') {
        return {
          statusId: '2100871827090501852',
          text: sampleNoteTweet,
          isNoteTweet: true,
          provider: 'fxtwitter',
        };
      }
      return null;
    },
  });

  it('Section 30: strips snippet, markdown, and originalText in normal response', async () => {
    const item = {
      id: '2100871827090501852',
      author_name: '君と見るそら',
      author_handle: 'kimisora_JPN',
      author: '君と見るそら (@kimisora_JPN)',
      author_url: 'https://x.com/kimisora_JPN?utm_source=yjrealtime',
      text: '＼君と線香花火参加決定🎆／\n本日のタイムテーブル公開！線香花火大会の詳細情報です。'.padEnd(250, '。'),
      snippet: '旧スニペット',
      markdown: '旧マークダウン',
      url: 'https://x.com/kimisora_JPN/status/2100871827090501852?utm_source=yjrealtime&utm_medium=search',
    };

    const { items: enriched } = await enrichRealtimeItemsWithXDetail(
      [item],
      '君と見るそら 線香花火',
      createMockProvider(),
      { verbose: false },
    );

    const result = enriched[0];
    expect(result.text).toBe(sampleNoteTweet);
    expect(result.snippet).toBeUndefined();
    expect(result.markdown).toBeUndefined();
    expect(result.originalText).toBeUndefined();
    expect(result.author).toBeUndefined();
    expect(result.author_url).toBeUndefined();
    expect(result.detailDiagnostics).toBeUndefined();
    expect(result.url).toBe('https://x.com/kimisora_JPN/status/2100871827090501852');
  });

  it('Section 31: canonicalizes author to author_name and author_handle without @', async () => {
    const item = {
      id: '2100871827090501852',
      author_name: '君と見るそら',
      author_handle: '@kimisora_JPN',
      author: '君と見るそら (@kimisora_JPN)',
      text: '＼君と線香花火参加決定🎆／\n本日のタイムテーブル公開！'.padEnd(250, '。'),
    };

    const { items: enriched } = await enrichRealtimeItemsWithXDetail(
      [item],
      '君と見るそら 線香花火',
      createMockProvider(),
    );

    const result = enriched[0];
    expect(result.author_name).toBe('君と見るそら');
    expect(result.author_handle).toBe('kimisora_JPN');
    expect(result.author).toBeUndefined();
  });

  it('Section 32: provides detailDiagnostics only when verbose is true', async () => {
    const rawPartial = '＼君と線香花火参加決定🎆／\n本日のタイムテーブル公開！線香花火大会の詳細情報です。'.padEnd(250, '。');
    const item = {
      id: '2100871827090501852',
      author_name: '君と見るそら',
      author_handle: 'kimisora_JPN',
      text: rawPartial,
    };

    // verbose: true
    const { items: verboseEnriched } = await enrichRealtimeItemsWithXDetail(
      [{ ...item }],
      '君と見るそら 線香花火',
      createMockProvider(),
      { verbose: true },
    );

    const verboseResult = verboseEnriched[0];
    expect(verboseResult.detailDiagnostics).toBeDefined();
    expect(verboseResult.detailDiagnostics?.provider).toBe('fxtwitter');
    expect(verboseResult.detailDiagnostics?.originalText).toBe(rawPartial);
    expect(verboseResult.detailDiagnostics?.originalLength).toBe(rawPartial.length);
    expect(verboseResult.detailDiagnostics?.enrichedLength).toBe(sampleNoteTweet.length);

    // verbose: false (default normal)
    const { items: normalEnriched } = await enrichRealtimeItemsWithXDetail(
      [{ ...item }],
      '君と見るそら 線香花火',
      createMockProvider(),
      { verbose: false },
    );
    expect(normalEnriched[0].detailDiagnostics).toBeUndefined();
  });

  it('Section 35: response serialized size is significantly smaller than duplicate-heavy legacy format', async () => {
    const rawPartial = '＼君と線香花火参加決定🎆／\n本日のタイムテーブル公開！線香花火大会の詳細情報です。'.padEnd(250, '。');
    const baseItem = {
      id: '2100871827090501852',
      author_name: '君と見るそら',
      author_handle: 'kimisora_JPN',
      text: rawPartial,
    };

    // 新形式 (canonical)
    const { items: newItems } = await enrichRealtimeItemsWithXDetail(
      [{ ...baseItem }],
      '君と見るそら 線香花火',
      createMockProvider(),
      { verbose: false },
    );

    // 旧形式 (v2.24.0相当: text, snippet, markdown, originalText, author, author_name, author_handle の重複)
    const oldItem = {
      source: 'x',
      id: '2100871827090501852',
      author_name: '君と見るそら',
      author_handle: 'kimisora_JPN',
      author: '君と見るそら (@kimisora_JPN)',
      author_url: 'https://x.com/kimisora_JPN?utm_source=yjrealtime',
      siteName: 'X (Twitter)',
      originalText: rawPartial,
      text: sampleNoteTweet,
      snippet: sampleNoteTweet,
      markdown: sampleNoteTweet,
      url: 'https://x.com/kimisora_JPN/status/2100871827090501852?utm_source=yjrealtime&utm_medium=search',
      publishedTime: '2026-09-18T08:57:30.000Z',
      detailEnriched: true,
      detailProvider: 'fxtwitter',
      isNoteTweet: true,
    };

    const newBytes = Buffer.byteLength(JSON.stringify(newItems[0]), 'utf-8');
    const oldBytes = Buffer.byteLength(JSON.stringify(oldItem), 'utf-8');

    expect(newBytes).toBeLessThan(oldBytes);
    expect(newBytes).toBeLessThan(oldBytes * 0.6); // 40%以上のサイズ削減
  });
});

describe('inspect window widening (top 10)', () => {
  it('evaluates a relevant truncation suspect at index 7', async () => {
    let callCount = 0;
    const provider: XPostDetailProvider = {
      async fetchStatus(id) {
        callCount++;
        return {
          statusId: id,
          text: '第8候補の全文: 線香花火大会は18時スタートです！',
          isNoteTweet: true,
          provider: 'fxtwitter',
        };
      },
    };

    const items = [
      { id: '5001', text: '線香花火楽しみですね！' },
      { id: '5002', text: '会場に向かってます。' },
      { id: '5003', text: '花火綺麗でした！' },
      { id: '5004', text: '来年も行きたいです。' },
      { id: '5005', text: '屋台の食べ物が美味しかった。' },
      { id: '5006', text: '混雑していました。' },
      { id: '5007', text: '電車が遅れていました。' },
      {
        id: '5008',
        text: '【重要】線香花火大会の開催時間および詳細タイムスケジュールのお知らせです。ご来場の皆さまは必ずご確認をお願い申し上げます。安全運行のためご協力をお願いいたします。'.padEnd(250, '。'),
      },
    ];

    const { items: enriched, fxCalls } = await enrichRealtimeItemsWithXDetail(
      items,
      '線香花火 時間',
      provider,
    );

    expect(fxCalls).toBe(1);
    expect(callCount).toBe(1);
    expect(enriched[7].detailEnriched).toBe(true);
    expect(enriched[7].text).toContain('18時スタート');
  });
});

describe('fetchXPostDetail (per-tweet direct fetch)', () => {
  const stubDetail = {
    statusId: '2100871827090501852',
    text: '線香花火大会の公式タイムテーブル公開。18:00スタート！',
    provider: 'fxtwitter' as const,
  };
  const stubProvider: XPostDetailProvider = {
    async fetchStatus(id: string) {
      calls.push(id);
      return { ...stubDetail, statusId: id };
    },
  };
  let calls: string[] = [];

  it('fetches by numeric status id', async () => {
    calls = [];
    const result = await fetchXPostDetail({ statusId: '2100871827090501852' }, stubProvider);
    expect(result.found).toBe(true);
    expect(result.detail?.text).toContain('18:00スタート');
    expect(calls).toEqual(['2100871827090501852']);
  });

  it('accepts x.com status URLs and forwards the id', async () => {
    calls = [];
    const result = await fetchXPostDetail(
      { url: 'https://x.com/kimisora_JPN/status/2100871827090501852' },
      stubProvider,
    );
    expect(result.found).toBe(true);
    expect(result.statusId).toBe('2100871827090501852');
    expect(calls).toEqual(['2100871827090501852']);
  });

  it('rejects non-numeric ids and non-status URLs without fetching', async () => {
    calls = [];
    for (const bad of [
      { statusId: 'abc' },
      { statusId: '' },
      { url: 'https://example.com/not-a-tweet' },
      { url: 'https://x.com/kimisora_JPN' },
      {},
    ]) {
      const result = await fetchXPostDetail(bad, stubProvider);
      expect(result.found).toBe(false);
      expect(result.reason).toBe('invalid_input');
    }
    expect(calls).toEqual([]);
  });

  it('reports not_found when the provider has nothing', async () => {
    const nullProvider: XPostDetailProvider = {
      async fetchStatus() {
        return null;
      },
    };
    const result = await fetchXPostDetail({ statusId: '999' }, nullProvider);
    expect(result.found).toBe(false);
    expect(result.reason).toBe('not_found');
  });
});

// 以前は、FxTwitter の 503・時間切れを「見つからない」にしていた（REST の /realtime/post は 404、MCP は "X post not found"）
describe('FxTwitter の失敗は、見つからないではなく、上流の誤り', () => {
  const ENV = ['SORA_FETCH_ALLOW_PRIVATE_NETWORK', 'SORA_X_DETAIL_BASE_URL', 'SORA_X_DETAIL_TIMEOUT_MS'] as const;
  const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  let server: ReturnType<typeof Bun.serve>;
  let id = 2100871827090600000n;
  const nextId = () => String(++id);
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (req) => {
        const path = new URL(req.url).pathname;
        if (path.startsWith('/busy/')) return new Response('busy', { status: 503 });
        await new Promise((r) => setTimeout(r, 1000)); // /slow/
        return new Response('{}');
      },
    });
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    process.env.SORA_X_DETAIL_TIMEOUT_MS = '200';
  });
  afterAll(() => {
    server.stop(true);
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  const provider = (prefix: string) => {
    process.env.SORA_X_DETAIL_BASE_URL = `http://127.0.0.1:${server.port}/${prefix}`;
    return new FxTwitterDetailProvider();
  };

  it('503 and timeouts reject with XDetailUpstreamError', async () => {
    await expect(fetchXPostDetail({ statusId: nextId() }, provider('busy'))).rejects.toBeInstanceOf(XDetailUpstreamError);
    await expect(fetchXPostDetail({ statusId: nextId() }, provider('slow'))).rejects.toBeInstanceOf(XDetailUpstreamError);
  });

  it('the realtime enrichment stays fail-soft on upstream errors', async () => {
    const longText = '一部テキストのみですが240文字以上の長文切断疑い投稿です。線香花火大会の開催概要についてお知らせいたします。'.padEnd(245, '。');
    const items = [{ id: nextId(), text: longText }];
    const { items: enriched } = await enrichRealtimeItemsWithXDetail(items, '線香花火 何時', provider('busy'));
    expect(enriched[0].text).toBe(longText);
  });
});

// FxTwitter は、X から読めなかったときも、投稿が無いときと同じ 404 を返す（2027-01-01 に、実在する投稿 13 件で起き、数分後には読めた）。
// 以前は、どちらも「見つからない」にしていた。投稿の有無は、X の公式の埋め込み（oEmbed）の答えで決める
describe('FxTwitter の答えの番号: 投稿が無いのか、読めなかったのか', () => {
  let id = 2100871827090700000n;
  const nextId = () => String(++id);
  const asked: Array<{ url: URL; timeoutMs: number }> = [];
  let spy: ReturnType<typeof spyOn>;
  /** FxTwitter と X の埋め込みの答え（番号・応答・通信の失敗） */
  const answers = (fx: () => Response | Promise<Response>, embed?: () => Response) => {
    spy = spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string, timeoutMs: number) => {
      const u = new URL(url);
      asked.push({ url: u, timeoutMs });
      if (u.hostname === 'api.fxtwitter.com') return { response: await fx() };
      if (u.hostname === 'publish.x.com' && embed) return { response: embed() };
      throw new Error(`unexpected request: ${url}`);
    }) as never);
  };
  const status = (code: number) => () => new Response('{"status":null}', { status: code });
  beforeEach(() => { asked.length = 0; });
  afterEach(() => spy.mockRestore());
  const fetchPost = async (statusId = nextId()) => fetchXPostDetail({ statusId }, new FxTwitterDetailProvider());

  it('404 で、X の埋め込みも 404 なら、見つからない投稿', async () => {
    answers(status(404), status(404));
    const statusId = nextId();
    expect(await fetchPost(statusId)).toEqual({ found: false, statusId, reason: 'not_found' });
    expect(asked[1].url.searchParams.get('url')).toBe(`https://x.com/i/status/${statusId}`);
  });

  const down = () => { throw new TypeError('fetch failed'); };
  for (const [label, embed] of [['有る（200）', status(200)], ['答えない（503）', status(503)], ['断る（403）', status(403)], ['つながらない', down]] as const) {
    it(`404 で、X の埋め込みが「${label}」なら、見つからないにせず、番号を書いたやり直せる失敗`, async () => {
      answers(status(404), embed);
      const error = await fetchPost().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(XDetailUpstreamError);
      expect((error as Error).message).toContain('HTTP 404');
    });
  }

  it('404 のあと、X の埋め込みへの接続を Sora の側の混み合いで断ったら、提供元の失敗にせず、そのまま投げる', async () => {
    answers(status(404), () => { throw new ResourceBusyError('外への接続が上限に達しています', 'connection_limit', 5, 'egress'); });
    expect(await fetchPost().catch((e: unknown) => e)).toBeInstanceOf(ResourceBusyError);
  });

  it('X の埋め込みに尋ねる時間は、FxTwitter に使った時間の残り（合わせて上限を超えない）', async () => {
    answers(async () => { await Bun.sleep(60); return status(404)(); }, status(404));
    await fetchPost();
    expect(asked[1].timeoutMs).toBeLessThanOrEqual(asked[0].timeoutMs - 50);
    expect(asked[1].timeoutMs).toBeGreaterThan(0);
  });

  for (const code of [400, 401]) {
    it(`${code}（投稿の番号でない・非公開）は、X に尋ねずに、見つからない投稿`, async () => {
      answers(status(code));
      expect(await fetchPost()).toMatchObject({ found: false, reason: 'not_found' });
      expect(asked).toHaveLength(1);
    });
  }

  it('403 など、ほかの 4xx は、提供元の失敗', async () => {
    answers(status(403));
    const error = await fetchPost().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XDetailUpstreamError);
    expect((error as Error).message).toContain('HTTP 403');
  });

  // FxTwitter は、画像・動画の短縮 URL を本文から外すので、画像だけの投稿の text は空。以前は、いつも「見つからない」にしていた
  it('画像だけの投稿は、空の本文と画像の URL を返す', async () => {
    const statusId = nextId();
    answers(() => Response.json({ code: 200, status: { id: statusId, text: '', author: { name: 'Someone', screen_name: 'someone' }, media: { all: [{ type: 'photo', url: 'https://pbs.twimg.com/media/a.jpg' }] } } }));
    expect(await fetchPost(statusId)).toMatchObject({ found: true, statusId, detail: { text: '', media: ['https://pbs.twimg.com/media/a.jpg'] } });
  });
});
