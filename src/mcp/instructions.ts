import { addressEnabled } from '../services/address_config.js';
import { isModuleActive, type SoraModule } from './registry.js';

/**
 * MCP の instructions。分野からツールへの対応表と、ツールをまたぐ注意だけを書く。1 つのツールの使い方は、そのツールの説明に書く
 * （MCP の公式の勧め。測定は docs/evaluations/tool-discovery/）。Claude Code は案内文を切る（2.1.296 より前は 2,048 字、以後は 4,096 字）ので、2,048 字を超えない。
 */
export function buildSoraMcpInstructions(activeModules?: (SoraModule | 'all')[], deferTools = false): string {
  const hasMod = (mod: SoraModule) => isModuleActive(mod, activeModules);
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
    // inspect_image は web モジュールでも有効になる（createMcpServer の shouldEnableMedia と同じ条件）
    [hasMod('media') || web, 'Image URL: `inspect_image`'],
    [hasMod('watch'), 'Page change alerts: `watch`'],
    [web, 'Anything else: `search_web`, or `search_deep` for research'],
  ];
  return [
    '# Sora: Japanese and official data from the original sources',
    'For these topics, always call the tool, even if you think you know the answer: codes, addresses, heights and schedules recalled from memory are often wrong.',
    ...(deferTools
      ? ["If a tool named here is missing from your tool list, it is hidden: call `search_tools` with its name to turn it on, then call it. Your client's own tool search cannot see hidden tools."]
      : []),
    ...rows.filter(([active]) => active).map(([, text]) => `- ${text}`),
    '',
    ...(hasMod('trade') ? ['If a result has `clarifyingQuestions`, ask the user. Do not fill in missing facts yourself.'] : []),
    'If you can run code that reaches this server, its REST API (`GET /tools`) can return only what you need: see `sora-skill://sora-client`.',
  ].join('\n');
}

export const SORA_MCP_INSTRUCTIONS = buildSoraMcpInstructions();
