import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { REPO_ROOT } from './ast_calls.js';
import { statusFromText } from '../services/tracking/carriers/browser_track.js';
import { ALL_CARRIER_ADAPTERS } from '../services/tracking/index.js';

/**
 * 描いた追跡ページの状態の語を、コードから数える（status_phrases_class・unreadable_page_class が使う）。
 * browser_track.ts の正規表現と文字列の literal を | で切り、字だけの語のうち statusFromText が状態に数える（unknown にしない）もの。
 * 語を足すと、ここで数える語も増える。数えないもの: 正規表現の記法を含む語（at (local )?facility など）と、ほかのファイルに置いた語
 */
export interface StatusTerm { term: string; status: string; lang: string }

const FILE = 'src/services/tracking/carriers/browser_track.ts';
/** 字の言語（漢字・かなを含めば ja、ほかは en）。2 言語だけを分ける（ほかの言語の語を足したら、ここも分ける） */
const termLang = (text: string): string => (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text) ? 'ja' : 'en');

export function trackingStatusTerms(): StatusTerm[] {
  const sf = ts.createSourceFile(FILE, readFileSync(`${REPO_ROOT}/${FILE}`, 'utf8'), ts.ScriptTarget.Latest, true);
  const pieces = new Set<string>();
  const visit = (node: ts.Node) => {
    const text = ts.isRegularExpressionLiteral(node) ? node.text.slice(1, node.text.lastIndexOf('/')) : ts.isStringLiteralLike(node) ? node.text : '';
    for (const p of text.split('|')) pieces.add(p);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...pieces]
    .filter((p) => /^[\p{L}\p{N}][\p{L}\p{N} '-]*$/u.test(p))
    .map((term) => ({ term, status: statusFromText(term), lang: termLang(term) }))
    .filter((t) => t.status !== 'unknown');
}

/** 運送会社の公式ページの URL（trackingUrl）が求める言語（loc・locale・lang などの引数と、/us-en/ のような道の段）。どれも無い会社は en とみなす */
export function trackingPageLangs(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const adapter of ALL_CARRIER_ADAPTERS) {
    const url = new URL(adapter.trackingUrl('123456789012'));
    const langs = [...url.searchParams].filter(([k]) => /^(?:loc|locale|lang|language|hl)$/i.test(k)).map(([, v]) => v.slice(0, 2).toLowerCase());
    for (const seg of url.pathname.split('/')) {
      const m = /^[a-z]{2}[-_]([a-z]{2})$/i.exec(seg);
      if (m) langs.push(m[1].toLowerCase());
    }
    out[adapter.code] = langs.length > 0 ? langs : ['en'];
  }
  return out;
}
