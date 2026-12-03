/**
 * GitHub のリリースの本文（docker-publish.yml が、タグのビルドで作る）。RELEASE_NOTES.md の最初の版の節（次の `# ` の見出しの前まで）を出す。
 * GitHub は本文を 125,000 字までしか受けない（超えるとリリースを作れない）ので、超えるときは、その手前の最後の項目（`- ` の行）の区切りで切り、
 * 続きは RELEASE_NOTES.md へのリンクにする。リポジトリの中への相対のリンク（`[…](README.md#…)`）は、リリースのページでは /releases/tag/ の下に
 * 解決されて壊れるので、全文のリンクと同じ版の絶対の URL にする。
 * 使い方: bun scripts/release-body.ts <RELEASE_NOTES.md の URL> > body.md
 */
import { readFileSync } from 'node:fs';

export const RELEASE_BODY_LIMIT = 125_000;

export function releaseBody(notes: string, fullNotesUrl: string): string {
  const next = notes.indexOf('\n# ');
  const section = next === -1 ? notes : notes.slice(0, next + 1);
  // `#…`（本文の中）・scheme のある URL・`//` はそのまま。`` ` `` の直後の `[`（コードの中の `[x](y)`）も、リンクでないのでそのまま
  const body = section.replace(/(?<!`)(\[[^\]\n]*\]\()([^)\s]+)\)/g, (all, text: string, target: string) =>
    /^(#|[a-z][a-z\d+.-]*:|\/\/)/i.test(target) ? all : `${text}${new URL(target, fullNotesUrl).href})`);
  // JavaScript の length は UTF-16 の単位で数える。GitHub の字数（文字）より小さくはならないので、上限の中なら GitHub でも中
  if (body.length <= RELEASE_BODY_LIMIT) return body;
  const note = `\n（GitHub のリリースの本文は ${RELEASE_BODY_LIMIT.toLocaleString('en-US')} 字までなので、ここで切りました。続きは [RELEASE_NOTES.md](${fullNotesUrl}) にあります。）\n`;
  // 残すのは cut + 1 字（区切りの改行まで）。注と合わせて上限の中にするため、cut は上限 - 注 - 1 まで。項目の区切りが無ければ、行の区切りで切る
  const end = RELEASE_BODY_LIMIT - note.length - 1;
  const item = body.lastIndexOf('\n- ', end);
  const cut = item === -1 ? body.lastIndexOf('\n', end) : item;
  return `${body.slice(0, cut + 1)}${note}`;
}

if (import.meta.main) {
  const url = process.argv[2];
  if (!url) {
    console.error('usage: bun scripts/release-body.ts <URL of RELEASE_NOTES.md>');
    process.exit(2);
  }
  process.stdout.write(releaseBody(readFileSync(new URL('../RELEASE_NOTES.md', import.meta.url), 'utf8'), url));
}
