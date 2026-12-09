// 国の情報の既定の提供元（runtime.ts の defaultCountryIntelProviderIds）ごとの、偽の上流（取得の入口と、正しい答え）。
// 種類の検査（取得の失敗のキャッシュ・締め切りで集めた項目を捨てない）が、提供元を全部、同じ形で回すために使う。名前と URL は架空
import type { CountryIntelProvider } from '../services/country_intel/provider_registry.js';
import { ProviderHttpError, ProviderNetworkError } from '../services/country_intel/provider_registry.js';
import type { CountrySource } from '../services/country_intel/types.js';
import type { SocialPost, SocialService } from '../services/social/index.js';
import { fetchWeiboHotComments, type WeiboHttp } from '../services/social/weibo.js';
import { DEFAULT_MAX_BODY_BYTES, readJsonWithLimit, readTextWithLimit } from '../net/safe_transport.js';
import { createGdeltExportProvider } from '../services/country_intel/providers/gdelt_files.js';
import { createGdacsProvider } from '../services/country_intel/providers/gdacs.js';
import { createUsgsProvider } from '../services/country_intel/providers/usgs.js';
import { createEonetProvider } from '../services/country_intel/providers/eonet.js';
import { createGlobalFeedsProvider } from '../services/country_intel/providers/feeds.js';
import { createGoogleNewsProvider } from '../services/country_intel/providers/google_news.js';
import { createBingNewsProvider } from '../services/country_intel/providers/bing_news.js';
import { createWikiCurrentProvider } from '../services/country_intel/providers/wiki_current.js';
import { createBaiduHotProvider } from '../services/country_intel/providers/baidu_hot.js';
import { createSo360SearchProvider } from '../services/country_intel/providers/so360_search.js';
import { createWeiboHotProvider } from '../services/country_intel/providers/weibo_hot.js';
import { createZhihuHotProvider } from '../services/country_intel/providers/zhihu_hot.js';
import { createToutiaoHotProvider } from '../services/country_intel/providers/toutiao_hot.js';
import { createWallstreetLiveProvider } from '../services/country_intel/providers/wallstreet_live.js';
import { createCctvNewsProvider } from '../services/country_intel/providers/cctv_news.js';
import { createThepaperHotProvider } from '../services/country_intel/providers/thepaper_hot.js';
import { createOfficialWebProvider } from '../services/country_intel/providers/official_web.js';
import { createBlueskyProvider } from '../services/country_intel/providers/bluesky.js';
import { createYahooRealtimeProvider } from '../services/country_intel/providers/yahoo_realtime_jp.js';
import { createFediverseProvider } from '../services/country_intel/providers/fediverse.js';
import { createSocialPostsProvider } from '../services/country_intel/providers/social_posts.js';
import { createWorldBankProvider } from '../services/country_intel/providers/worldbank.js';
import { createNagerProvider } from '../services/country_intel/providers/nager.js';

export type UpstreamFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface ProviderUpstreamFixture {
  /** その提供元が検索語つきで動く報告の依頼（中国だけの提供元は China、SNS は includeSocial など） */
  request: Record<string, unknown>;
  /** 依存として渡す検証済みの取得先（official_web の 2 回目の検索語を作る） */
  sources?: CountrySource[];
  /** この時刻で回す（nager が年をまたいで 2 年を読むように） */
  systemTime?: string;
  /** 上流への取得が全部 fetch を通るように作った提供元。HTTP の提供元は fetchFn に、検索器・サービスを受け取る提供元は、呼び出しを fetch(<仮の URL>) に変える小さな変換に渡す */
  create(fetch: UpstreamFetch): CountryIntelProvider;
  /** 普段の実行と、その退避先（gdacs の RSS・baidu の段・weibo の写し・so360 の Cookie など）で尋ねる URL への正しい答え。日付は今から数える */
  healthy(url: string, init?: RequestInit): Response | Promise<Response>;
}

const json = (body: unknown) => Response.json(body);
const text = (body: string, type = 'text/plain') => new Response(body, { headers: { 'content-type': type } });
const tag = (url: string) => Bun.hash(url).toString(36);
const recent = () => new Date(Date.now() - 3_600_000);

/** 1 件の RSS。項目のリンクは URL ごとに違う（重複の除去で 1 つにつぶれない） */
function rss(url: string, title = 'Japan economy update'): Response {
  return text(`<?xml version="1.0"?><rss version="2.0"><channel><title>t</title><item><title>${title}</title><link>https://news.example.jp/a/${tag(url)}</link><pubDate>${recent().toUTCString()}</pubDate><description>Japan topic</description></item></channel></rss>`, 'application/rss+xml');
}

const JAPAN = { region: 'Japan' };
const CHINA = { region: 'China' };
const JAPAN_SOCIAL = { region: 'Japan', includeSocial: true };

/** GDELT の書き出しの 1 行（61 列。行動の場所は日本） */
function gdeltRow(): string {
  const cols = Array.from({ length: 61 }, () => '');
  cols[0] = '1001';
  cols[1] = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  cols[7] = 'JA';
  cols[26] = '010';
  cols[33] = '3';
  cols[34] = '1.5';
  cols[53] = 'JA';
  cols[60] = 'https://news.example.jp/gdelt/1';
  return cols.join('\t');
}

function socialPost(platform: SocialPost['platform'], id: string): SocialPost {
  const url = `https://social.example.org/${platform}/${id}`;
  return {
    id, platform, url, requestedUrl: url, author: 'author', text: `Japan post ${platform} ${id}`, textKind: 'excerpt',
    retrievedAt: new Date().toISOString(), timeStatus: 'known', inRequestedWindow: true, method: 'fixture', metrics: { comments: 1 },
    comments: { state: 'not_requested', order: 'none', items: [] }, truncated: false, warnings: [],
  };
}

export const PROVIDER_UPSTREAMS: Record<string, ProviderUpstreamFixture> = {
  // 一覧（lastupdate.txt）の次に書き出しの ZIP を取る。ZIP の代わりに書き出しの行（タブ区切り）をそのまま送り、解凍は本文を文字にするだけ
  // （解凍そのものは gdelt_files.test.ts が見る）。本物の解凍と同じく、ZIP でない本文（保守のページなど）は解凍に失敗する
  gdelt_export: {
    request: JAPAN,
    create: (fetch) => createGdeltExportProvider({
      fetchFn: fetch,
      decompressZip: async (bytes) => {
        const tsv = new TextDecoder().decode(bytes);
        if (!tsv.includes('\t')) throw new Error('not a ZIP archive');
        return tsv;
      },
    }),
    healthy: (url) => url.endsWith('lastupdate.txt')
      ? text('1 abc http://data.gdeltproject.org/gdeltv2/20261206000000.export.CSV.zip\n')
      : new Response(gdeltRow()),
  },
  gdacs: {
    request: JAPAN,
    create: (fetch) => createGdacsProvider(fetch),
    healthy: (url) => url.includes('/gdacsapi/')
      ? json({ features: [{ properties: { eventtype: 'EQ', eventid: 1, episodeid: 1, name: 'Earthquake near Japan', url: { report: 'https://www.gdacs.example/report/1' }, alertlevel: 'Green', fromdate: recent().toISOString().slice(0, 19), affectedcountries: [{ iso2: 'JP', countryname: 'Japan' }] } }] })
      : text(`<rss version="2.0" xmlns:gdacs="http://www.gdacs.org"><channel><item><title>EQ Japan</title><link>https://www.gdacs.example/rss/1</link><pubDate>${recent().toUTCString()}</pubDate><gdacs:eventtype>EQ</gdacs:eventtype><gdacs:eventid>2</gdacs:eventid><gdacs:country>Japan</gdacs:country></item></channel></rss>`, 'application/rss+xml'),
  },
  usgs: {
    request: JAPAN,
    create: (fetch) => createUsgsProvider(fetch),
    healthy: () => json({ features: [{ id: 'us1', properties: { mag: 4.2, place: 'near the coast of Honshu, Japan', time: recent().getTime(), url: 'https://earthquake.usgs.example/us1' }, geometry: { coordinates: [140, 36, 10] } }] }),
  },
  eonet: {
    request: JAPAN,
    create: (fetch) => createEonetProvider(fetch),
    healthy: () => json({ events: [{ id: 'EONET_1', title: 'Wildfire in Japan', link: 'https://eonet.example/events/1', categories: [{ title: 'Wildfires' }], geometry: [{ date: recent().toISOString(), coordinates: [140, 36] }] }] }),
  },
  global_feeds: {
    request: JAPAN,
    create: (fetch) => createGlobalFeedsProvider(fetch),
    healthy: (url) => rss(url),
  },
  google_news: {
    request: JAPAN,
    create: (fetch) => createGoogleNewsProvider(fetch),
    healthy: (url) => rss(url),
  },
  bing_news: {
    request: JAPAN,
    create: (fetch) => createBingNewsProvider(fetch),
    healthy: (url) => rss(url),
  },
  wiki_current: {
    request: JAPAN,
    create: (fetch) => createWikiCurrentProvider(fetch),
    healthy: () => json({ parse: { wikitext: { '*': '* Japan announces a new policy. [https://news.example.jp/wiki/1 (Example)]\n' } } }),
  },
  // API（JSON）→ ページ → TopHub の写しの順。どの段も正しい答えを持つ（最初の段で取れれば、あとの段は尋ねない）
  baidu_hot: {
    request: CHINA,
    create: (fetch) => createBaiduHotProvider(fetch),
    healthy: (url) => {
      const list = Array.from({ length: 5 }, (_, i) => ({ query: `话题${i + 1}`, desc: 'desc', hotScore: String(100 - i), url: `https://www.baidu.com/s?wd=t${i + 1}` }));
      if (url.includes('/api/board')) return json({ data: { cards: [{ content: list }] } });
      if (url.includes('top.baidu.com/board')) return text(`<html><script>window.__INITIAL_DATA__ = ${JSON.stringify({ cards: [{ content: list }] })};</script></html>`, 'text/html');
      return text('<a href="https://www.baidu.com/s?wd=%E8%AF%9D%E9%A2%98">x</a>', 'text/html');
    },
  },
  // 最初の答えは Cookie を配る 302（項目なし）。Cookie を付けた 2 回目が結果のページ
  so360_search: {
    request: CHINA,
    create: (fetch) => createSo360SearchProvider(fetch),
    healthy: (_url, init) => new Headers(init?.headers).get('cookie')
      ? text('<ul><li class="res-list" data-mdurl="https://news.example.cn/a/1"><h3><a href="#">中国 话题</a></h3><p class="res-desc">摘要</p></li></ul>', 'text/html')
      : new Response(null, { status: 302, headers: { location: '/s?q=China&src=fixture', 'set-cookie': 'QiHooGUID=fixture; path=/' } }),
  },
  weibo_hot: {
    request: CHINA,
    create: (fetch) => createWeiboHotProvider(fetch),
    healthy: (url) => url.includes('newsnow')
      ? json({ items: [{ title: '写しの话题' }], updatedTime: Date.now() })
      : json({ data: { realtime: [{ word: '话题一', num: 100, realpos: 1 }] } }),
  },
  zhihu_hot: {
    request: CHINA,
    create: (fetch) => createZhihuHotProvider(fetch),
    healthy: () => json({ data: [{ target: { title_area: { text: '知乎话题' }, excerpt_area: { text: '摘要' }, link: { url: 'https://www.zhihu.com/question/1' }, metrics_area: { text: '1万' } } }] }),
  },
  toutiao_hot: {
    request: CHINA,
    create: (fetch) => createToutiaoHotProvider(fetch),
    healthy: () => json({ data: [{ ClusterIdStr: '1001', Title: '头条话题', HotValue: '100', Label: '' }] }),
  },
  wallstreet_live: {
    request: CHINA,
    create: (fetch) => createWallstreetLiveProvider(fetch),
    healthy: () => json({ data: { items: [{ id: 1, title: '快讯', content_text: '<p>内容</p>', display_time: Math.floor(recent().getTime() / 1000), uri: 'https://wallstreetcn.example/livenews/1' }] } }),
  },
  cctv_news: {
    request: CHINA,
    create: (fetch) => createCctvNewsProvider(fetch),
    healthy: (url) => text('china(' + JSON.stringify({ data: { list: [{ title: 'headline ' + tag(url), brief: 'brief', url: `https://news.cctv.com/2026/12/01/ARTI${tag(url)}.shtml`, focus_date: '2026-12-01 11:57:22' }] } }) + ')', 'application/javascript'),
  },
  thepaper_hot: {
    request: CHINA,
    create: (fetch) => createThepaperHotProvider(fetch),
    healthy: () => json({ data: { hotNews: [{ contId: '1001', name: '澎湃话题', pubTimeLong: recent().getTime() }] } }),
  },
  // 検索器は runtime.ts の createYahooWebSearchAdapter に倣う: 制限中（429）は ProviderHttpError(429)、ほかの失敗は通信の失敗。
  // 検証済みの取得先を 2 つ渡すので、2 回目（pass 2）に site: の検索語が 2 つ付く
  official_web: {
    request: JAPAN,
    sources: ['www.example.go.jp', 'www.example2.go.jp'].map((domain) => ({
      id: 'seed:' + domain, regionId: 'JPN', domain, sourceType: 'official', discoveredAt: new Date().toISOString(), verifiedAt: new Date().toISOString(),
      verificationStatus: 'verified', discoveryMethod: 'manual_seed', verificationBasis: 'manual_seed',
    }) as CountrySource),
    create: (fetch) => createOfficialWebProvider({
      searchWeb: async (query, _max, signal) => {
        const res = await fetch('official-web:' + query, { signal });
        if (res.status === 429) throw new ProviderHttpError(429);
        if (!res.ok) throw new ProviderNetworkError('Yahoo web search failed');
        return (await res.json()) as never;
      },
    }),
    healthy: (url) => json([{ url: `https://news.example.jp/web/${tag(url)}`, title: 'Japan official notice', snippet: 'notice' }]),
  },
  bluesky: {
    request: JAPAN_SOCIAL,
    create: (fetch) => createBlueskyProvider(fetch),
    healthy: () => json({ posts: [{ uri: 'at://did:plc:fixture/app.bsky.feed.post/1', author: { did: 'did:plc:fixture', handle: 'fixture.example' }, record: { text: 'Japan post', createdAt: recent().toISOString() } }] }),
  },
  // 検索は runtime.ts の searchYahooRealtime に倣う: HTTP の誤りは ProviderHttpError
  yahoo_realtime: {
    request: JAPAN_SOCIAL,
    create: (fetch) => createYahooRealtimeProvider({
      searchYahooRealtime: async (query, signal) => {
        const res = await fetch('yahoo-realtime:' + query, { signal });
        if (!res.ok) throw new ProviderHttpError(res.status);
        return (await res.json()) as never;
      },
    }),
    healthy: () => json([{ url: 'https://x.example/status/1', text: '日本 の話題', postedAt: recent().toISOString(), user: 'user1' }]),
  },
  fediverse: {
    request: JAPAN_SOCIAL,
    create: (fetch) => createFediverseProvider(fetch),
    healthy: (url) => url.includes('/api/notes/')
      ? json([{ id: 'n' + tag(url), text: 'Japan note', createdAt: recent().toISOString(), user: { username: 'taro' } }])
      : json([{ url: `https://mastodon.example/@a/${tag(url)}`, content: '<p>Japan status</p>', account: { acct: 'a' }, created_at: recent().toISOString() }]),
  },
  // サービスは social/index.ts の createSocialService に倣う: 検索の取得の失敗は投げる（Weibo の検索と同じ）。
  // コメントの補完は本物の fetchWeiboHotComments で読む（失敗は投稿ごとに comments.state: failed。enrichWeiboPost と同じ）
  social_posts: {
    request: JAPAN_SOCIAL,
    create: (fetch) => {
      const service = {
        async search(input: { platform: SocialPost['platform']; query: string }, ctx: { signal: AbortSignal }) {
          const res = await fetch(`social:${input.platform}:${input.query}`, { signal: ctx.signal });
          if (!res.ok) return { status: 'unavailable', platform: input.platform, query: input.query, searchMode: 'native_latest', items: [], matchedInWindow: 0, unknownTime: 0, excluded: 0, failures: ['HTTP ' + res.status], warnings: [] };
          // 本文は、本番の取得器と同じく、呼び出しの signal の下で読む（本文の途中で止まる上流でも、締め切りで切れる）
          const ids = (await readJsonWithLimit(res, DEFAULT_MAX_BODY_BYTES, { timeoutMs: 10_000, signal: ctx.signal })) as string[];
          const items = ids.map((id) => socialPost(input.platform, id));
          return { status: 'ok', platform: input.platform, query: input.query, searchMode: 'native_latest', items, matchedInWindow: items.length, unknownTime: 0, excluded: 0, failures: [], warnings: [] };
        },
        async enrichWeiboTop(items: SocialPost[], limit: number, ctx: { signal: AbortSignal }) {
          // コメントは本物の読み口（fetchWeiboHotComments）で読む。HTTP は本番の作り（createProdWeiboHttp）と同じく、JSON でない本文で投げる
          const http: WeiboHttp = {
            async getJson(url, _headers, _cookies, timeoutMs, signal) {
              const res = await fetch(url, { signal });
              const body = await readTextWithLimit(res, DEFAULT_MAX_BODY_BYTES, { timeoutMs, signal });
              try {
                return { status: res.status, data: JSON.parse(body) };
              } catch {
                throw new Error('Weibo non-JSON response status=' + res.status);
              }
            },
          };
          return Promise.all(items.map(async (post) => {
            const r = await fetchWeiboHotComments(http, post.id, limit, ctx.signal);
            return { ...post, comments: { state: r.state, order: 'hotflow_sample', items: r.comments, ...(r.reason ? { reason: r.reason } : {}) } };
          }));
        },
        async fetch() { throw new Error('unused: the fixture request has no social.urls'); },
      };
      return createSocialPostsProvider({ service: service as unknown as SocialService });
    },
    healthy: (url) => json(url.startsWith('https://m.weibo.cn/comments/hotflow') ? { ok: 1, data: { data: [{ id: 'c1', user: { screen_name: 'fan' }, text: 'nice' }] } } : ['1']),
  },
  worldbank: {
    request: { region: 'South Korea' },
    create: (fetch) => createWorldBankProvider(fetch),
    healthy: () => json([{}, [{ date: '2025', value: 1 }, { date: '2024', value: 2 }]]),
  },
  // 年明けすぐは、去年と今年の 2 年を順に読む
  nager: {
    request: { region: 'South Korea' },
    systemTime: '2027-01-10T00:00:00Z',
    create: (fetch) => createNagerProvider(fetch),
    healthy: (url) => {
      const year = /\/(\d{4})\//.exec(url)?.[1] ?? '2026';
      return json([{ date: `${year}-12-25`, localName: 'Christmas', name: 'Christmas Day', countryCode: 'KR' }]);
    },
  },
};
