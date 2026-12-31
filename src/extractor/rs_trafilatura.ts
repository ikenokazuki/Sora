/**
 * rs-trafilatura（https://github.com/Murrough-Foley/rs-trafilatura、MIT OR Apache-2.0）のコマンドで、
 * ページの本文の HTML とページの種類（article・listing・forum など）を得る。
 * --markdown を付けないと、本文の HTML からリンクの href が落ちる（include_links が既定で無効のため）。
 * コマンドは SORA_RS_TRAFILATURA_PATH（イメージでは /usr/local/bin/rs-trafilatura）。未設定・失敗・時間切れのときは
 * undefined を返し、呼び出し側は Readability の経路に戻る。評価は docs/evaluations/main-content/results.md。
 * rs-trafilatura の本文の HTML には img が入らないので、記事以外のページで画像があるときは、画像の後ろに目印を置いた HTML で
 * もう一度取り出し、本文が 1 回目と同じときだけ目印を画像に戻す（rs_images.ts）。
 * コマンドは信頼できない HTML を読むので、Sora 本体（root）とは別の uid に落として動かす（rs_uid.ts）。落とせない strict・uid が空かないときは動かさない。
 * 別の uid が使えなかったことは、onUnavailable で呼び出し側に伝える（呼び出し側が、取得の結果の warnings に書く）。
 */
import { existsSync } from 'node:fs';
import * as cheerio from 'cheerio';
import { type Env, envPath } from '../config.js';
import { childEnv } from '../security/child_env.js';
import { incrementSecurityCounter } from '../security/metrics.js';
import { questionButtonsAsText } from './main_content.js';
import { markImagesForRs, restoreRsImages } from './rs_images.js';
import { ChildDropError } from '../child_uid.js';
import { CONVERT_CHILD_MAX_OUTPUT_BYTES } from '../html_convert_protocol.js';
import { LAUNCHER_REFUSED_EXIT_CODE, type RsLaunch, rsLaunchRefused, withRsUid } from './rs_uid.js';

export interface RsMainContent {
  pageType?: string;
  contentHtml: string;
  /** stopAtArticle で、本文を待たずに止めた（contentHtml は空） */
  stopped?: true;
}

export interface RsExtractOptions {
  /** 渡す前に消す要素の CSS セレクタ（指定されたときだけ HTML を読み直す） */
  removeSelectors?: string[];
  /** false なら画像を戻さない（2 回目を走らせない） */
  includeMedia?: boolean;
  /** 別の uid が使えず、結果が変わるときに呼ぶ。content は本文の抽出が使えない、images は画像を戻す 2 回目だけが使えない */
  onUnavailable?: (missed: 'content' | 'images') => void;
  /** 1 回目のコマンドを起動した直後に、1 回だけ呼ぶ。コマンドが動いている間に、呼び出し側が先の仕事を進める（入力は起動のときに渡し終えている）。投げてはいけない */
  onStarted?: () => void;
  /**
   * 記事と分かった時点でコマンドを止め、本文なし（stopped）で返す。記事のページは、ふつう Readability の本文を使うので、抽出の本文を待たない。
   * 種類の行（PAGE_TYPE_LINE）を出さないコマンド（上流のまま）では、効かない
   */
  stopAtArticle?: boolean;
  /** uid の設定（SORA_RS_TRAFILATURA_UID）と水準を読む環境。省略すると、プロセスの環境。ページの変換の子は、自分と同じ uid のまま動かすため off を渡す */
  env?: Env;
}

/** 1 回の取り出しの上限。rs-trafilatura は 1 ページ数十 ms なので、これを超えるのは異常なページだけ */
const RS_TIMEOUT_MS = 5000;
/** コマンドが終わったあと、標準出力の読みが終わる（EOF）のを待つ時間。孫プロセスがパイプを握っていると EOF が来ないので、打ち切る */
const RS_DRAIN_GRACE_MS = 500;
/** 公開イメージのコマンドが、本文の抽出の前に出す、ページの種類の 1 行（vendor/rs-trafilatura/early-page-type.patch） */
const PAGE_TYPE_LINE = /^\{"page_type":"([a-z]+)"\}\n/;

/** 起動する。落とすときは起動用バイナリ経由の環境変数と作業ディレクトリ、落とさないときは、いつもの許可リストの環境変数 */
const spawnRs = (launch: RsLaunch, input: Uint8Array) =>
  Bun.spawn(launch.command, { stdin: input, stdout: 'pipe', stderr: 'ignore', env: launch.env ?? childEnv(), ...(launch.cwd ? { cwd: launch.cwd } : {}) });

/**
 * 子の標準出力を読み、子が終わるのを待つ。子が終わっても、孫がパイプを握り続けるときは、少し待って打ち切り、読めた分を返す。
 * 出力が上限（変換の子と同じ CONVERT_CHILD_MAX_OUTPUT_BYTES）を超えたら、子を止めて例外（破られた子が、本体のメモリを増やさないように。strict は変換の子の中なので、その上限が効く）
 * stopAtArticle なら、最初に届いた分が記事の行のとき、子を止めて stopped を返す（行が分かれて届いたら、止めずに最後まで読む）
 */
async function readUntilExit(proc: ReturnType<typeof spawnRs>, stopAtArticle = false): Promise<{ stdout: string; code: number; stopped: boolean }> {
  const reader = proc.stdout.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let tooLarge = false;
  let stopped = false;
  const reading = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > CONVERT_CHILD_MAX_OUTPUT_BYTES) {
          tooLarge = true;
          proc.kill('SIGKILL');
          break;
        }
        if (stopAtArticle && chunks.length === 0 && PAGE_TYPE_LINE.exec(new TextDecoder().decode(value.subarray(0, 64)))?.[1] === 'article') {
          stopped = true;
          proc.kill('SIGKILL');
          break;
        }
        chunks.push(value);
      }
    } catch {}
  })();
  const code = await proc.exited;
  let grace: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([reading, new Promise<void>((resolve) => (grace = setTimeout(resolve, RS_DRAIN_GRACE_MS)))]);
  if (grace) clearTimeout(grace);
  reader.cancel().catch(() => {});
  await reading;
  if (tooLarge) throw new Error(`rs-trafilatura の出力が上限（${CONVERT_CHILD_MAX_OUTPUT_BYTES} バイト）を超えました`);
  return { stdout: new TextDecoder().decode(Buffer.concat(chunks)), code, stopped };
}

/** コマンドを 1 回走らせる。本文が空なら undefined。起動の失敗・壊れた出力は例外。別の uid が使えないときは ChildDropError（動かさない） */
async function runRs(
  bin: string,
  html: string,
  url: string,
  { pageType, env, onStarted, stopAtArticle }: { pageType?: string } & Pick<RsExtractOptions, 'env' | 'onStarted' | 'stopAtArticle'>,
): Promise<RsMainContent | undefined> {
  const args = [bin, '--url', url, '--hybrid', '--markdown', ...(pageType ? ['--page-type', pageType] : [])];
  return withRsUid(args, async (launch) => {
    const proc = spawnRs(launch, new TextEncoder().encode(html));
    onStarted?.(); // 時間切れを数え始める前に呼ぶ（その間は出力を読めないので、呼び出し側の時間を数えない）
    // 時間切れは SIGKILL（破られた子は、SIGTERM を無視できる）
    const timer = setTimeout(() => proc.kill('SIGKILL'), RS_TIMEOUT_MS);
    try {
      const { stdout, code, stopped } = await readUntilExit(proc, stopAtArticle);
      if (stopped) return { pageType: 'article', contentHtml: '', stopped };
      // 落とすとき（env がある）の 126 は、起動用バイナリが断った
      if (launch.env && code === LAUNCHER_REFUSED_EXIT_CODE) throw rsLaunchRefused();
      const out = code === 0 ? JSON.parse(stdout.replace(PAGE_TYPE_LINE, '') || '{}') : {};
      if (typeof out.content_html !== 'string' || !out.content_html.trim()) return undefined;
      return { contentHtml: out.content_html, ...(typeof out.page_type === 'string' ? { pageType: out.page_type } : {}) };
    } finally {
      clearTimeout(timer);
    }
  }, env);
}

export async function extractMainContentWithRs(
  html: string,
  url: string,
  bin: string | undefined = envPath('SORA_RS_TRAFILATURA_PATH'),
  options: RsExtractOptions = {},
): Promise<RsMainContent | undefined> {
  if (!bin || !html || !existsSync(bin)) return undefined;
  let input = html;
  if (options.removeSelectors && options.removeSelectors.length > 0) {
    // 正しくないセレクタは、今までどおりエラーにする（scrape の失敗として返る）
    const $ = cheerio.load(html);
    $(options.removeSelectors.join(', ')).remove();
    input = $.html();
  }
  input = questionButtonsAsText(input);
  let first: RsMainContent | undefined;
  try {
    first = await runRs(bin, input, url, options);
  } catch (error) {
    // 別の uid が使えないときは、rs_uid.ts が数えて知らせる。失敗とは数えない
    if (error instanceof ChildDropError) options.onUnavailable?.('content');
    else {
      try { incrementSecurityCounter('sora_main_content_rs_failed_total'); } catch {}
    }
    return undefined;
  }
  if (!first) {
    try { incrementSecurityCounter('sora_main_content_rs_empty_total'); } catch {}
    return undefined;
  }
  // 記事のページは Readability の本文を使うので、画像を戻さない
  if (options.includeMedia === false || !first.pageType || first.pageType === 'article' || !/<img\b/i.test(input)) return first;
  try {
    const marked = markImagesForRs(input, url);
    if (marked.images.length === 0) return first;
    const second = await runRs(bin, marked.html, url, { pageType: first.pageType, env: options.env });
    const restored = second ? restoreRsImages(first.contentHtml, second.contentHtml, marked.images) : undefined;
    return restored ? { ...first, contentHtml: restored } : first;
  } catch (error) {
    if (error instanceof ChildDropError) options.onUnavailable?.('images');
    return first;
  }
}
