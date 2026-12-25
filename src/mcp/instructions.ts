import { addressEnabled } from '../services/address_config.js';
import { isModuleActive, type SoraModule } from './registry.js';

/**
 * 先頭に置く、分野からツールへの対応表。Claude Code は instructions を先頭の約 2,000 字で切るので、隠れているツールの名前は、
 * ここに無いとモデルに届かない（届かないと、search_tools があっても、Web 検索や記憶で答える。docs/evaluations/tool-discovery/）。
 */
function toolGuide(hasMod: (mod: SoraModule) => boolean): string[] {
  const web = hasMod('web');
  const rows: Array<[boolean, string]> = [
    [hasMod('disaster') && addressEnabled(), 'Japanese address, postal code, or coordinates to address: `lookup_address`'],
    [hasMod('disaster'), "Elevation or a place's coordinates: `get_place_info`. Shops and facilities nearby: `search_poi`"],
    [hasMod('disaster'), 'Warnings, earthquakes: `get_disaster_info`. Road closures: `search_road_traffic`'],
    [hasMod('life'), 'Weather: `get_weather`. Trains: `search_route`. Flights: `get_flight_status`. Parcels: `track_package`'],
    [hasMod('gov'), 'Japanese laws: `search_laws`. Diet debates: `search_diet_minutes`'],
    [hasMod('trade'), 'HS/HTS code: `lookup_hs`. CPSC, FDA, EUDR: `check_regulations`. Full product check: `check_product_compliance`. GCC: `generate_gcc_certificate`'],
    [hasMod('youtube'), 'YouTube URL (video or channel): `get_youtube`'],
    [hasMod('yahoo'), 'Images, news, video search: `search_media`. Trends, related keywords: `search_keywords`. X posts: `search_realtime`. Q&A: `search_chiebukuro`'],
    [web, 'Other social posts: `search_social_posts`, `fetch_social_post`'],
    [hasMod('music'), 'Songs, albums: `search_music`'],
    [hasMod('lyrics'), 'Lyrics: `get_lyrics`'],
    [hasMod('shazam'), 'Name the song in an audio file: `recognize_song`'],
    [hasMod('intel'), "A country's politics, economy, safety: `research_country_context`. A saved report by contextId: `get_country_context`"],
    [web, 'One page or PDF: `scrape`. Whole site or its URL list: `crawl_site`'],
    [hasMod('browser'), 'Click or type on a page: `browser_action`'],
    [hasMod('media') || web, 'Image URL: `inspect_image`'],
    [hasMod('watch'), 'Page change alerts: `watch`'],
    [web, 'Anything else: `search_web`, or `search_deep` for research'],
  ];
  return [
    '# Sora: Japanese and official data from the original sources',
    "For these topics, always call the tool, even if you think you know the answer: codes, addresses, heights and schedules recalled from memory are often wrong. If a tool named here is missing from your tool list, it is hidden: call `search_tools` with its name to turn it on, then call it. Your client's own tool search cannot see hidden tools.",
    ...rows.filter(([active]) => active).map(([, text]) => `- ${text}`),
  ];
}

export function buildSoraMcpInstructions(activeModules?: (SoraModule | 'all')[]): string {
  const hasMod = (mod: SoraModule) => isModuleActive(mod, activeModules);

  const hasWeb = hasMod('web');
  const hasBrowser = hasMod('browser');
  const hasYahoo = hasMod('yahoo');
  const hasLife = hasMod('life');
  const hasDisaster = hasMod('disaster');
  const hasMusic = hasMod('music');
  const hasGov = hasMod('gov');
  const hasTrade = hasMod('trade');
  const hasIntel = hasMod('intel');
  const hasWatch = hasMod('watch');
  const hasLyrics = hasMod('lyrics');
  const hasYoutube = hasMod('youtube');
  const hasShazam = hasMod('shazam');
  // inspect_image は web モジュールでも有効になる（createMcpServer の shouldEnableMedia と同じ条件）
  const hasMedia = hasMod('media') || hasWeb;

  const lines: string[] = [
    ...toolGuide(hasMod),
    '',
    '## 1. Zero-Refusal & Active Investigation Policy',
    '- **NEVER refuse to answer or give up by claiming "a specific tool is not available"** (e.g. "I have no tool for live concert schedules, business hours, release dates.").',
  ];

  if (!hasWeb) {
    lines.push(
      '- If a query asks for factual, real-time, time-sensitive, or external information, actively investigate using the currently available tools and modules without inventing data.',
    );
  }

  lines.push(
    '',
    '## 2. Dynamic Tool Discovery Protocol',
    '- **Visible Tools**: If the required specialized tool is present in the current model tool definitions, call it directly without discovery or activation.',
    '- **Listed but not loaded**: MCP tools/list is the server catalog; the host may expose only a subset of it to the model. Load a listed tool with the host-provided tool search.',
    '- **Hidden by Sora**: A Sora tool missing from tools/list cannot be found by the host-provided tool search. Call search_tools with its name or keywords, then wait for the host to load its input schema before calling the tool (a name in search output alone is not callable).',
    '- **Unavailable Modules**: If discovery cannot find the tool, its module may be disabled; use a safe available fallback without inventing data.',
    '- **Code Execution (preferred)**: If you can run code that reaches this server, call its REST API (`GET /tools` lists operations, `GET /tools/<name>` gives an input schema; operation names are the pre-v5 tool names, e.g. `normalize_address` not `lookup_address`, so find them with `GET /tools?q=<word>`; MCP-only modes like `listOnly` are absent there; see skill `sora-skill://sora-client`) and print only what you need. Otherwise call the MCP tools directly.',
  );

  if (hasWeb || hasBrowser || hasWatch || hasMedia) {
    lines.push('', '## 3. Web Tool Overlap & Primary Boundaries');
    if (hasWeb) {
      lines.push(
        '- **`search_web`**: URL / snippet discovery (fast & lightweight candidate search by default) + optional same-call extraction via `formats: ["markdown"]`.',
        '- **`search_deep`**: Universal deep investigation combining Web search + full-article scraping + realtime X + Deep Evidence Rerank.',
        '- **`scrape`**: Known URL content extraction (`url`, or up to 20 `urls` in parallel) for deep reading of specific pages/documents.',
        '- **`search_social_posts` / `fetch_social_post`**: Public SNS posts (Weibo keyword-latest search; Threads/Instagram/Facebook public-post discovery plus body). `fetch_social_post` also reads a known X post; search X with `search_realtime`.',
        '- **`crawl_site`**: Same-site multi-page traversal for documentation or full-site knowledge collection (`listOnly: true` for the URL list only).',
      );
    }
    if (hasBrowser) {
      lines.push(
        '- **`browser_action`**: Interactive browser operation requiring clicks, form fills, or complex dynamic rendering.',
      );
    }
    if (hasMedia) {
      lines.push('- **`inspect_image`**: Image input for a flyer, timetable or table only when the answer needs its content.');
    }
    if (hasWatch) {
      lines.push('- **`watch`**: Page change check on demand, no polling (ticket results, restocks, notices).');
    }
  }

  lines.push('', '## 4. Two-Tier Tool Decision Framework');

  const tier1Directives: string[] = [];
  if (hasTrade) {
    tier1Directives.push(
      "1. US Export Compliance & Tariffs (HTS classification, CPSC certificates & 2026 eFiling mandate, FDA PGA flags FD1-FD4; EU EUDR scope): Use 'trade' tools (check_product_compliance [CORE], lookup_hs, check_regulations, generate_gcc_certificate).\n   - CRITICAL HTS RULE: To classify a product, call 'check_product_compliance' with 'htsCode' OMITTED; Sora's tariff classification model proposes the 10-digit code and Sora adds the official HTS wording, the duty rate and CBP rulings as evidence. NEVER supply a guessed 'htsCode' (only one the user gave). Pass productName/description as a plain generic name, in English or Japanese (no brand or sales copy). The top code is a proposal, not a ruling: read 'confidence' and the candidates.",
    );
  }
  if (hasGov) {
    tier1Directives.push(
      "2. Japanese Laws & Diet Minutes (Official e-Gov API v2, National Diet Library minutes): Use 'gov' tools (search_laws [CORE] by keyword or lawId, search_diet_minutes).",
    );
  }
  if (hasLife) {
    tier1Directives.push(
      "3. Japan Weather, Domestic Transit & Flights (Japan Meteorological Agency direct CDN, Yahoo! Transit IC fares & transfer routes, airport flight delays & cancellations): Use 'life' tools (get_weather [CORE], search_route [CORE], get_flight_status).",
    );
    tier1Directives.push(
      "4. Package & Delivery Tracking (Yamato Transport, Sagawa Express, Japan Post domestic & international/EMS, Seino, Fukuyama Transporting, UPS, FedEx, DHL Express delivery status & event history): Use 'track_package'. Discovery keywords: '荷物追跡'.",
    );
  }
  if (hasDisaster) {
    // SORA_ADDRESS_MODE=off では lookup_address を登録しない
    const address = addressEnabled();
    tier1Directives.push(
      `5. Japan Disaster & Emergency Information (Japan Meteorological Agency weather warnings, JMA earthquake feed, road traffic, GSI elevation${address ? ', addresses' : ''}): Use 'disaster' tools (get_disaster_info [CORE], search_road_traffic, get_place_info, search_poi${address ? ', lookup_address' : ''}).`,
    );
  }
  if (hasYahoo) {
    tier1Directives.push(
      "6. Real-time Social, News & Q&A (X/Twitter realtime posts, Yahoo! News, trending ranking, Yahoo! Chiebukuro, image/video search): Use 'yahoo' tools (search_realtime [CORE], search_chiebukuro [CORE], search_media, search_keywords).",
    );
  }
  if (hasMusic) {
    tier1Directives.push(
      "7. Music Metadata & Catalog (Official iTunes API metadata, previews, artwork): Use 'music' tools (search_music).",
    );
  }
  if (hasIntel) {
    tier1Directives.push(
      "8. Country & Region Intelligence (evidence-backed country context, calendars, polls, Japan projection; no sentiment or risk scores): Use 'research_country_context'; reopen a saved report or its evidence by contextId with get_country_context (part). Discovery keywords: '国地域'.",
    );
  }

  if (hasLyrics) {
    tier1Directives.push(
      "9. Song Lyrics (opt-in, personal use at the user's own risk; lyrics are copyrighted): NEVER write lyrics from memory. Use 'lyrics' tool get_lyrics with the artist/group name and the title (the artist is required for live idols and indie acts found via TuneCore). Show or quote only what the user asked for.",
    );
  }

  if (hasYoutube) {
    // 動画を探すとき・調べものでは、検索の側の指定（既定は 0）を使うよう、有効なモジュールのぶんだけ案内する
    const viaSearch = [hasYahoo && 'to find videos use search_media type:video transcripts:3', hasWeb && 'for research add search_deep videos:2'].filter(Boolean).join('; ');
    tier1Directives.push(
      `10. YouTube Videos (what a video says, summaries, quotes): get_youtube with the URL; never guess from the title. A channel's latest videos: get_youtube with its URL, @handle or UC id, then with a returned videoId.${viaSearch ? ` ${viaSearch[0].toUpperCase()}${viaSearch.slice(1)}.` : ''} Auto captions have errors; if transcript.status is not 'ok', use only the title and description.`,
    );
  }

  if (hasShazam) {
    tier1Directives.push(
      "11. Song Identification (opt-in): to name the song playing in an audio or video file, use 'shazam' tool recognize_song with the file URL (not a video page). If found is false, never guess the title.",
    );
  }

  if (tier1Directives.length > 0) {
    lines.push(
      '',
      '### Tier 1: Official Specialized Domain Directives (MANDATORY TOOL CALL)',
      'For queries strictly within the following domains, **NEVER answer using internal parametric knowledge, estimations, or general web search**. Follow the Dynamic Tool Discovery Protocol and call the specialized tool:',
      tier1Directives.join('\n'),
    );
  }

  if (hasWeb) {
    lines.push(
      '',
      '### Tier 2: Universal Web & Deep Search (ALL OTHER REAL-WORLD QUERIES)',
      'For ANY query requiring up-to-date facts, event dates, or external context outside Tier 1, invoke:',
      '- **`search_deep` (Primary Recommended Tool for Deep Web + X Investigation)**:',
      '  - **`responseMode: "evidence"` (Default)**: Returns query-selected highlights and omits redundant full Markdown when safe. Enough for focused or local fact confirmation (e.g. specific dates/times, lyricists, single spec details, localized proof).',
      '  - **`responseMode: "full"`**: Set it for whole-document summaries, exhaustive enumeration, broad comparison, or when page-wide context is needed.',
      '  - **Evidence Escalation**: If evidence is insufficient, ambiguous, or conflicting across sources, re-fetch with `responseMode: "full"` or specify `formats: ["markdown"]` (keeps full Markdown in evidence mode).',
      '  - **`realtimeFocus`**: `"public"` puts posts by others first (reputation, reactions, backlash, on-site reports); `"official"` puts the account\'s own posts first (schedules, announcements). When omitted, it is decided from the query: `"public"` if it has words like 評判/炎上/口コミ, else `"official"`. `realtime.omittedCount` > 0 means posts were left out by the cap; raise `realtimeLimit` if more are needed.',
      '  - **`realtimeAnchor`** (`anchor` on `search_realtime`): Pass the query word that is the proper noun (person, group, work or venue name) when known; relaxed X searches then keep it.',
      '  - **`schedule`** (response field): events from the top pages, merged by date and name, upcoming first with past events after them. Read it first for schedule or event-date questions; `sources` lists the pages. `includeMedia: false` omits image/video URLs when they are not needed.',
      '  - **`contextSufficiency`** (response field): `partial` / `insufficient` with `reasons` (`unmentioned:<term>` = no evidence mentions the term, `unanswered:<term>` = no time/price/date value found, `few-success` = fewer than 3 pages retrieved) shows what is missing; investigate those items further. `no_gap_detected` only means no gap was found by lexical checks, not that the answer is verified.',
      '  - *Token Efficiency*: Do not cut upstream retrieval early to save tokens; evidence mode already trims safely.',
      '- **`search_web` (Candidate Discovery & Optional 1-Call Enrichment)**:',
      '  - **URL / Snippet Discovery**: Omit `formats` for lightweight candidate search.',
      '  - **Search + Content in One Call**: Specify `formats: ["markdown"]` (or `formats: ["markdown", "tables"]`) to scrape top results and attach requested formats in a single round-trip.',
      '  - *Note*: If snippets lack details, read the page with `scrape`, unless `formats` already retrieved it.',
    );
  }

  lines.push(
    '',
    '## 5. Interactive Clarification Flow',
    "- When tools return 'inputCompleteness: \"partial\"' or 'clarifyingQuestions', do not guess missing parameters; present the returned questions and impact explanation to the user.",
  );

  return lines.join('\n');
}

export const SORA_MCP_INSTRUCTIONS = buildSoraMcpInstructions();
