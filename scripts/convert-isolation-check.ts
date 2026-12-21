/**
 * イメージの中で動かす確認（scripts/verify-image.sh の 18）: ページの変換が、別プロセス（イメージの Sora の実行ファイル /app/sora を
 * --sora-child=html-convert で起動したもの。Containerfile の bun build --compile --aot）で、本体（root）と別の uid に落ちて動き、本体の中の変換と同じ結果を返し、
 * メモリの暴走を、その変換のプロセスだけで止めること。子の中の本文の抽出（イメージの rs-trafilatura）も動くこと。
 * コンテナのメモリを 1GB に絞って流す（--memory=1g）。止められなければ、大きいページの変換が、この確認ごとコンテナを落とす。
 * 使い方: docker run --rm --memory=1g --memory-swap=1g -e NODE_ENV=test -e SORA_DB_PATH=:memory: \
 *           -v "$PWD/src:/app/src:ro" -v "$PWD/scripts:/app/scripts:ro" --entrypoint /usr/local/bin/bun <確認用のイメージ（scripts/verify-image.sh が作る）> /app/scripts/convert-isolation-check.ts
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { missingDropCapabilities } from '../src/browser_launch_plan.js';
import { verifyStrictConvert } from '../src/browser_startup.js';
import { readChildRssMb } from '../src/child_runner.js';
import { extractMainContentWithRs } from '../src/extractor/rs_trafilatura.js';
import { DEFAULT_RS_UID, RS_UID_COUNT, withExtractionUid } from '../src/extractor/rs_uid.js';
import { ConvertLimitError, convertPage, convertSlots } from '../src/html_convert.js';
import { convertHtmlToMarkdown } from '../src/html_parser.js';
import { getSecurityMetrics } from '../src/security/metrics.js';

const failures: string[] = [];
const check = (ok: boolean, message: string) => {
  if (!ok) failures.push(message);
};
const URL_OF = 'https://x.example/page';
const BUNDLE_DIR = '/app';
const strictChild = (limits?: { memoryMb?: number; hardMs?: number }) => ({ level: 'strict' as const, entryDir: BUNDLE_DIR, ...(limits ? { limits } : {}) });

/** 動いている変換の別プロセス（コマンド行に --sora-child=html-convert を含む）の pid */
function childPids(): number[] {
  const pids: number[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      if (readFileSync(`/proc/${name}/cmdline`, 'utf8').includes('--sora-child=html-convert')) pids.push(Number(name));
    } catch {}
  }
  return pids;
}
const rssMb = (): number => Number(/^VmRSS:\s+(\d+)/m.exec(readFileSync('/proc/self/status', 'utf8'))?.[1] ?? 0) / 1024;

// 0. メモリの上限を効かせるための、/proc/<pid>/status の読み取りが、この運用（seccomp・capability）でできる。この確認は root で動かす
check(readChildRssMb(process.pid) !== undefined, 'プロセスのメモリ（RSS）を /proc/<pid>/status から読めない（メモリの上限が効かない）');
check(process.getuid?.() === 0, `この確認は root（Sora 本体と同じ）で動かす（uid=${process.getuid?.()}）`);

// 1. イメージに、Sora の実行ファイルがある（Containerfile の compile の段と COPY）
check(existsSync(`${BUNDLE_DIR}/sora`), `イメージに ${BUNDLE_DIR}/sora が無い（Containerfile の compile の段と COPY を確かめる）`);

// 2. 変換の子は、本文の抽出と同じ uid の範囲から借りた uid に落ちる（同じ経路で、自分の uid を返す台本を動かす）
const canDrop = missingDropCapabilities(readFileSync('/proc/self/status', 'utf8')).length === 0;
check(canDrop, 'uid を落とすのに要る capability が足りない（この確認は、既定と推奨の strict の運用で動かす）');
const childUid = await withExtractionUid([process.execPath, '-e', 'console.log(process.getuid())'], async (launch) => {
  const proc = Bun.spawn(launch.command, { stdout: 'pipe', stderr: 'pipe', ...(launch.env ? { env: launch.env } : {}), ...(launch.cwd ? { cwd: launch.cwd } : {}) });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return Number(out.trim());
});
check(childUid >= DEFAULT_RS_UID && childUid < DEFAULT_RS_UID + RS_UID_COUNT, `変換の子の uid が、本文の抽出の範囲（${DEFAULT_RS_UID}〜）に無い: ${childUid}`);

// 3. 同梱の入口で、本体の中の変換と同じ結果になる。子の中の本文の抽出（イメージの rs-trafilatura）も動く（使えなかった警告も、失敗の数えも無い）
const page = `<html><head><title>イメージの確認</title></head><body><main>${'<section><h2>見出し</h2><p>これはイメージの中の確認のための本文です。<a href="/next">次の記事</a>への案内と、ふつうの長さの文章が続きます。</p></section>'.repeat(30)}</main></body></html>`;
const failedBefore = getSecurityMetrics().sora_main_content_rs_failed_total ?? 0;
const viaChild = await convertPage({ html: page, url: URL_OF, maxChars: 30_000 }, { child: strictChild(), mainContent: {} });
const inline = convertHtmlToMarkdown(page, URL_OF, 30_000, false, true, undefined, undefined, undefined, false, await extractMainContentWithRs(page, URL_OF));
check(viaChild.parsed.markdown === inline.markdown, '同梱の入口の結果が、本体の中で変換した結果と違う');
check(viaChild.parsed.markdown.includes('これはイメージの中の確認のための本文です'), `同梱の入口で、本文を変換できない: ${JSON.stringify(viaChild.parsed.markdown.slice(0, 100))}`);
check(viaChild.warnings.length === 0, `子の中で本文の抽出が使えない: ${JSON.stringify(viaChild.warnings)}`);
check((getSecurityMetrics().sora_main_content_rs_failed_total ?? 0) === failedBefore, '子の中の本文の抽出が失敗した');

// 4. strict の起動の確認と同じ試しが、同梱の入口で通る
const probe = await verifyStrictConvert((input, options) => convertPage(input, { ...options, child: { ...options?.child, entryDir: BUNDLE_DIR } }));
check(probe.status === 'ok', `strict の起動の確認と同じ試しが通らない: ${JSON.stringify(probe)}`);

/** リンクと画像の多いページ（chars 字）。変換の子は、読んだ要素を最後まで持つので、GC で減らない（100 万字で約 380MB 要る） */
function densePage(chars: number): string {
  let dense = '';
  for (let i = 0; dense.length < chars; i++) dense += `<li><a href="/item/${i}">商品 ${i}</a> <img src="/img/${i}.jpg" alt="写真"></li>`;
  return `<html><head><title>t</title></head><body><main><ul>${dense}</ul></main></body></html>`;
}

// 5. メモリの上限（ここでは 150MB に絞る）を超えるページ（リンクと画像の多い 100 万字）は、その変換のプロセスだけが止まり、失敗する
const memoryError = await convertPage({ html: densePage(1_000_000), url: URL_OF, maxChars: 30_000 }, { child: strictChild({ memoryMb: 150 }) }).catch((e: unknown) => e);
check(memoryError instanceof ConvertLimitError && memoryError.reason === 'memory', `メモリの上限で止まらない: ${String(memoryError)}`);

// 6. 監視を外しても（上限を巨大にしても）、コンテナのメモリが尽きたとき、カーネルが選ぶのは変換の子で、この確認は生き残る。
//    リンクと画像の多い 2,000 万字を、1GB のコンテナで変換する（AOT の子は約 30 秒で尽きる）。1,000 万字では、AOT の子は 1GB の手前（約 940MB）で
//    GC が回り続け、尽きずに時間の上限まで粘った（JIT の子は 3GB ほど要った。AOT のほうが少ない）。文章だけの記事は、子の中の GC で 1GB に収まる回があり、
//    尽きずに変換が終わって、この確認が時々落ちた。止めた理由は crashed だけを通す
//    止めたのはカーネル（メモリが尽きたときの OOM killer は SIGKILL を送る）で、ほかの異常終了（ページに固有の落ち方・終了コード・起動の失敗）では
//    ないことも確かめる。止め方は、本体の記録（html_convert.ts の logKilled が書く、child_runner.ts の crashed の detail）にしか無いので、その行を見る
//    （文言は src/html_convert.test.ts が、本物の子を SIGKILL で止めて確かめる）
const KERNEL_KILLED = 'crashed: done の前にシグナル SIGKILL で終わりました';
const warned: string[] = [];
const realWarn = console.warn;
console.warn = (...args: unknown[]) => {
  warned.push(args.map(String).join(' '));
  realWarn(...args);
};
let backstop: unknown;
try {
  backstop = await convertPage({ html: densePage(20_000_000), url: URL_OF, maxChars: 30_000 }, { child: strictChild({ memoryMb: 100_000, hardMs: 120_000 }) }).catch((e: unknown) => e);
} finally {
  console.warn = realWarn;
}
check(backstop instanceof ConvertLimitError && backstop.reason === 'crashed', `カーネルに止められた変換の子が、勝手に終わったものとして扱われない: ${backstop instanceof Error ? String(backstop) : '変換が終わった（コンテナのメモリが尽きなかった）'}`);
check(warned.some((line) => line.includes(KERNEL_KILLED)), `変換の子が、カーネル（SIGKILL）でなく別の理由で終わった: ${warned.filter((line) => line.includes('[Sora/変換]')).at(-1) ?? '止めた記録が無い'}`);

// 7. 止めたあと: 子が残らず、順番は手放され、本体のメモリは小さいまま、次の変換が動く
await Bun.sleep(300);
check(childPids().length === 0, `変換の子が残っている: ${childPids().join(', ')}`);
check(convertSlots.activeCount === 0, `変換の順番を手放していない: ${convertSlots.activeCount}`);
check(rssMb() < 600, `本体のメモリが大きい（${Math.round(rssMb())} MB）`);
const after = await convertPage({ html: page, url: URL_OF, maxChars: 30_000 }, { child: strictChild() });
check(after.parsed.markdown.includes('これはイメージの中の確認のための本文です'), '止めたあと、次の変換が動かない');

if (failures.length > 0) {
  for (const failure of failures) console.error(`NG: ${failure}`);
  process.exit(1);
}
console.log(`OK: ページの変換は同梱の別プロセス（uid ${childUid}）で動き、本体の中の変換と同じ結果で、メモリの暴走は、その変換のプロセスだけが止まった（本体のメモリ ${Math.round(rssMb())} MB）`);
