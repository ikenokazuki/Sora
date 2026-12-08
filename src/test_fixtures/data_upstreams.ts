// 公共データ・運送会社の偽の上流（正しい答え）。取得の失敗のキャッシュの検査（src/data_cache_failure_sweep.test.ts）と、
// 失敗の形の応答のスキーマの検査（src/response_schema_contract.test.ts）が使う。形は各 API の実際の応答に合わせ、中身は最小限。名前と URL は架空
import lawDataFixture from './egov_law_data_synthetic.json';

export type Answer = Response | Promise<Response> | undefined;
export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
export const html = (body: string) => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });

const lawItem = (id: string, title: string) => ({ law_info: { law_id: id, law_num: '明治二十九年法律第八十九号', promulgation_date: '1896-04-27', law_type: 'Act' }, revision_info: { law_title: title, category: '民事' } });

export function egov(url: URL): Answer {
  if (url.hostname !== 'laws.e-gov.go.jp') return undefined;
  if (url.pathname.startsWith('/api/2/law_data/')) return json(lawDataFixture);
  const keyword = url.searchParams.get('keyword') ?? url.searchParams.get('law_title') ?? '';
  // e-Gov は 0 件のとき 404 を返す。正規化した条数（第十四条）は 0 件にして、元の語の検索まで進める
  if (keyword === '第十四条' || url.searchParams.has('law_title') && keyword !== '民法') return json({ code: '404001', message: '取得結果が０件です。' }, 404);
  if (url.pathname === '/api/2/keyword') return json({ total_count: 1, items: [lawItem('129AC0000000089', '民法施行法')] });
  if (url.pathname === '/api/2/laws') return json({ total_count: 1, laws: [lawItem('129AC0000000089X', '民法')] });
  return undefined;
}

export function kokkai(url: URL): Answer {
  if (url.hostname !== 'kokkai.ndl.go.jp') return undefined;
  return json({ numberOfRecords: 1, speechRecord: [{ speechID: 's1', nameOfHouse: '衆議院', nameOfMeeting: '予算委員会', date: '2026-11-01', speaker: '議員', speech: '予算について', speechURL: 'https://kokkai.ndl.go.jp/txt/s1' }] });
}

export function gsi(url: URL): Answer {
  if (url.hostname === 'cyberjapandata2.gsi.go.jp') return json({ elevation: 12.3, hsrc: '5m（レーザ）' });
  if (url.hostname === 'msearch.gsi.go.jp') {
    // 「架空」の地名は国土地理院にだけある（Nominatim は該当なし）
    return json([{ geometry: { coordinates: [139.745, 35.676] }, properties: { title: '東京都千代田区永田町一丁目' } }]);
  }
  if (url.hostname === 'nominatim.openstreetmap.org') {
    return json(url.searchParams.get('q')?.includes('架空') ? [] : [{ display_name: '原宿, 渋谷区, 東京都', lat: '35.670', lon: '139.702', address: { 'ISO3166-2-lvl4': 'JP-13' } }]);
  }
  return undefined;
}

export function transit(url: URL): Answer {
  if (url.hostname !== 'transit.yahoo.co.jp') return undefined;
  if (url.pathname.startsWith('/diainfo/flight/')) {
    const nextData = { props: { pageProps: { updateTimeText: '12月6日 10時00分 時点', diainfoAirportParam: { domesticDepature: { diainfo: [{ diaTime: '10:00', changeTime: '10:00', letterCode: 'JL', flightNumber: '101', airlineName: '日本航空', depatureName: '大阪(伊丹)', displayStatus: '出発済み' }] } } } } };
    return html(`<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></body></html>`);
  }
  return html('<html><body><div class="routeList"><div class="route"><div class="summary"><span class="time">10:00→10:30 30分</span><span class="transfer">乗換 0回</span><span class="fare">200円</span></div><div class="section"><span class="lineName">JR山手線</span></div></div></div></body></html>');
}

export const SAGAWA_FLIGHT = `0:{"a":"$@1","q":"","i":false,"b":"build"}\n1:${JSON.stringify({ ok: true, results: [{ trackingNumber: '123456789012', status: '輸送中', messageLines: [], dateLines: [], shippedDate: '2026年12月01日', pickupOffice: null, deliveryOffice: null, packageCount: '1個', history: [{ status: '↓集荷', date: '12/01 16:37', office: '渋谷営業所' }] }] })}\n`;

/**
 * 運送会社の正しい答えは、どの会社も「荷物あり」（履歴つき）。「該当なし」が正しい答えだと、関係のないページを「該当なし」にする誤りが
 * 正しい回と同じ答えになって見えない（再監査 6 回目 M-2）。自動判別は、最初の組の 2 社がどちらも荷物ありの「競合」になり、1 社を壊すと残りの 1 社に決まる
 */
export function carriers(url: URL, init?: RequestInit): Answer {
  switch (url.hostname) {
    case 'toi.kuronekoyamato.co.jp':
      return html('<div class="tracking-invoice-block-state-title">輸送中</div><ul class="tracking-invoice-block-detail"><li><div class="item">荷物受付</div><div class="date">12月01日 10:00</div><div class="name">渋谷センター</div></li></ul>');
    case 'e-customer.sagawa-exp.co.jp':
      return new Response(SAGAWA_FLIGHT, { headers: { 'content-type': 'text/x-component' } });
    case 'trackings.post.japanpost.jp':
      return html('<table summary="照会結果"><tr><td>x</td></tr></table><table summary="履歴情報"><tr><th>状態発生日</th><th>配送履歴</th></tr><tr><td>2026/12/01 10:00</td><td>引受</td><td></td><td>東京中央郵便局</td><td>東京都</td></tr></table>');
    case 'track.seino.co.jp':
      return html('<table><tr><td class="col2">2026/12/01</td><td class="col4">発送</td><td class="col5">東京支店</td></tr></table>');
    case 'corp.fukutsu.co.jp':
      return html('<table><tr class="address_content"><td>123456789012</td><td>2026/12/01</td><td>2026/12/02</td><td>輸送中</td><td></td></tr></table>');
    case 'api-eu.dhl.com':
      return json({ shipments: [{ id: '1234567890', status: { statusCode: 'transit', description: 'In transit' }, events: [{ timestamp: '2026-12-01T10:00:00', description: 'Processed', location: { address: { addressLocality: 'Leipzig' } } }] }] });
    case 'apis.fedex.com':
      if (url.pathname === '/oauth/token') return json({ access_token: 'fixture-token', expires_in: 3600 });
      return json({ output: { completeTrackResults: [{ trackResults: [{ latestStatusDetail: { description: 'In transit' }, scanEvents: [{ date: '2026-12-01T10:00:00Z', eventDescription: 'Departed', scanLocation: { city: 'Memphis' } }] }] }] } });
    case 'onlinetools.ups.com':
      if (url.pathname.startsWith('/security/')) return json({ access_token: 'fixture-token' });
      return json({ trackResponse: { shipment: [{ package: [{ currentStatus: { description: 'In Transit' }, activity: [{ date: '20261201', time: '100000', status: { description: 'Departed' }, location: { address: { city: 'Louisville' } } }] }] }] } });
  }
  void init;
  return undefined;
}
