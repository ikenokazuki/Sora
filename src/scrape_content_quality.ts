import { splitFrontMatter } from './front_matter.js';

/** 先へ進む先（「続ける」「このサイトを見る」。空港や会場の「ゲートに進む」は含めない） */
const SITE_ACCESS = String.raw`(?:continue|proceed|(?:access|view)\s+(?:this|the\s+(?:web\s?)?(?:site|page)|[\w-]+\.[\w.-]+))`;

/**
 * 読む人に、ボットかどうかの確認を求める文。セキュリティチェックは会場や空港にもあるので、サイトを見るための条件として書いた文だけ。
 * 問い合わせの欄の「私はロボットではありません」、仕組みの説明、引用（「…ください」と表示）は含めない
 */
const VERIFICATION_REQUEST = new RegExp(
  [
    String.raw`\bplease\s+(?:complete|solve|pass)\s+(?:the|a|this)\s+(?:verification\s+(?:test|challenge|puzzle)|captcha)\b`,
    String.raw`\bto\s+${SITE_ACCESS}[^.\n]{0,60}?\b(?:complete|solve|pass)\s+(?:the|a|this)\s+(?:verification|captcha|security\s+(?:check|verification|challenge))\b`,
    String.raw`\b(?:complete|solve|pass)\s+(?:the|a|this)\s+security\s+(?:check|verification|challenge)\s+(?:below|to\s+${SITE_ACCESS})`,
    String.raw`\b(?:verify|confirm|make\s+sure|prove|know)\s+(?:that\s+)?you(?:['’]re|\s+are)\s+(?:(?:a\s+)?human|not\s+a\s+(?:ro)?bot)\b`,
    String.raw`\bunusual\s+traffic\s+from\s+your\b`,
    String.raw`(?:ボットで(?:は)?ないこと|人間であること)[のを]\s*(?:確認(?:して(?:い|ください)|させて|します|中|するには)|証明してください)`,
    String.raw`(?:(?:画像|パズル|文字)認証|CAPTCHA|(?:続行|続ける|アクセス|閲覧|表示)[^\n。]{0,40}セキュリティ\s*(?:チェック|確認|認証))\s*を\s*(?:完了して|行って|解いて)ください(?![^\n。]{0,10}[」』])`,
  ].join('|'),
  'i',
);

/** 確認の文が先頭にあり、くり返しを除いた中身が短いページ（確認画面）。記事や、本文のあとに確認の欄があるページは違う */
function isVerificationScreen(body: string): boolean {
  if (!VERIFICATION_REQUEST.test(body.slice(0, 120))) return false;
  return body.length < 500 || (body.length < 5000 && [...new Set(body.split(/(?<=[.。!?！？])\s*|\n+/))].join('').length < 500);
}

/** Ignore generated metadata, loading messages, verification screens and empty calendar grids. */
export function hasMeaningfulPageContent(markdown: string): boolean {
  const body = splitFrontMatter(markdown).body
    .replace(/^>\s*(?:📅|📍).*$/gm, '')
    .trim();
  if (!body) return false;
  if (body.length < 500 && /javascript\s+(?:is\s+)?(?:disabled|required|needed|must be enabled)|please\s+enable\s+(?:your\s+)?javascript|javascript\s*(?:を\s*(?:有効|オン)|が\s*無効)|^(?:loading\.*|読み込み中\.*|now loading\.*)$/im.test(body)) {
    return false;
  }
  if (isVerificationScreen(body)) return false;
  const tokens = body.replace(/[#|>*_]/g, ' ').split(/\s+/).filter(Boolean);
  const weekday = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|[月火水木金土日](?:曜日)?)$/i;
  const calendarToken = /^(?:\d{1,4}|\d{4}[-/]\d{1,2}|\d{4}年\d{1,2}月|January|February|March|April|May|June|July|August|September|October|November|December)$/i;
  return !(tokens.some((token) => weekday.test(token)) && tokens.every((token) => weekday.test(token) || calendarToken.test(token)));
}
