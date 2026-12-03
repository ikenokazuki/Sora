// Shared safe-transport primitives (RFC P0-SEC-03/04).
// Call sites must validate before fetching and must never buffer
// unbounded bodies: read them with readBodyWithLimit, readTextWithLimit, readJsonWithLimit or writeBodyToFileWithLimit.
import { rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { currentCaller } from '../security/caller.js';
import { incrementSecurityCounter } from '../security/metrics.js';
import { type BodyBudget, bodyBudget } from './body_budget.js';

export const DEFAULT_MAX_BODY_BYTES = 30 * 1024 * 1024;

/** 本文が、読む上限を超えた（読み込みの失敗と見分ける） */
export class BodyTooLargeError extends Error {}

/** 本文の読み込みが、時間の上限を超えた。文に「タイムアウト」を含める（REST で 408 に分類される） */
export class BodyTimeoutError extends Error {}

export interface BodyReadOptions {
  /** 読み始めからの時間の上限（ミリ秒） */
  timeoutMs: number;
  /** 中止されたら、読むのをやめて、その理由で失敗する（全体の時間の期限・クライアントの切断） */
  signal?: AbortSignal;
  /** 読み込み中の本文の量を数える予算（既定は、プロセスで 1 つの bodyBudget。試験が差し替える） */
  budget?: BodyBudget;
}

/**
 * 本文を、大きさと時間の上限つきで、chunk ごとに onChunk へ渡す（readBodyWithLimit・writeBodyToFileWithLimit の共通の部分）。渡した合計のバイト数を返す。
 * 取得に渡す中止の信号は、wreq-js では、ヘッダーを受けるまでしか効かない（受けると、信号の登録を外す。本文は wreq-js の内部の上限の 300 秒まで待つ）。
 * 本文が終わらない応答が、共有の枠（PDF の解析など）を握り続けないように、ここで切る。切ると読み込みを取り消し、イメージの wreq-js の native
 * （vendor/wreq-js/body-cancel.patch を当てたもの）は、その接続もすぐ閉じる（npm 版の native は、300 秒まで残す）。時間は読み始めから数える（順番を待った時間は含めない）。
 * onChunk が投げたら、読み込みを取り消して、そのまま投げる
 */
async function streamBodyWithLimit(
  response: Response,
  maxBytes: number,
  options: BodyReadOptions,
  onChunk: (chunk: Uint8Array) => unknown,
): Promise<number> {
  const reader = response.body?.getReader();
  if (!reader) return 0;
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const stop = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
  // 読み込みを中止すると、待っている read は done で返る（Streams の仕様）ので、下で、中止されたかを確かめる
  const cancel = () => { reader.cancel().catch(() => {}); };
  if (stop.aborted) cancel();
  else stop.addEventListener('abort', cancel, { once: true });
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (stop.aborted) {
        if (deadline.aborted && stop.reason === deadline.reason) throw new BodyTimeoutError(`本文の読み込みがタイムアウトしました（${options.timeoutMs}ms）`);
        throw stop.reason;
      }
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        incrementSecurityCounter('sora_response_size_abort_total');
        throw new BodyTooLargeError(`Response exceeds ${maxBytes} bytes`);
      }
      try {
        await onChunk(value);
      } catch (error) {
        try { await reader.cancel(); } catch {}
        throw error;
      }
    }
  } finally {
    stop.removeEventListener('abort', cancel);
    try { reader.releaseLock(); } catch {}
  }
  return total;
}

/**
 * Read a response body with a streaming byte cap (RFC P0-SEC-04) and a time limit（streamBodyWithLimit）。
 * 読んだ量は、いま呼んでいる利用者の分に予約し（net/body_budget.ts）、上限を超えたら、読むのをやめて ResourceBusyError。読み終えたら（失敗も）返す
 */
export async function readBodyWithLimit(
  response: Response,
  maxBytes: number,
  options: BodyReadOptions,
): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  const budget = options.budget ?? bodyBudget;
  const owner = currentCaller();
  let reserved = 0;
  let total: number;
  try {
    total = await streamBodyWithLimit(response, maxBytes, options, (chunk) => {
      budget.reserve(owner, chunk.byteLength);
      reserved += chunk.byteLength;
      chunks.push(chunk);
    });
  } finally {
    budget.release(owner, reserved);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * 本文の先頭だけを読む（中身で種類を決めるため）。headBytes に達するか、本文が終わるまで読む（読み込みの 1 回分なので、少し超えることがある）。
 * rest は、読んだ先頭から読み直せる応答（読み終わるまで、残りは読まない。頭は本文の予算に数えない）。読み込みには timeoutMs の上限がある
 */
export async function peekBody(response: Response, headBytes: number, options: BodyReadOptions): Promise<{ head: Uint8Array; rest: Response }> {
  const reader = response.body?.getReader();
  if (!reader) return { head: new Uint8Array(0), rest: response };
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const stop = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
  const cancel = () => { reader.cancel().catch(() => {}); };
  if (stop.aborted) cancel();
  else stop.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  let ended = false;
  try {
    while (size < headBytes) {
      const { done, value } = await reader.read();
      if (stop.aborted) {
        if (deadline.aborted && stop.reason === deadline.reason) throw new BodyTimeoutError(`本文の読み込みがタイムアウトしました（${options.timeoutMs}ms）`);
        throw stop.reason;
      }
      if (done) {
        ended = true;
        break;
      }
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    stop.removeEventListener('abort', cancel);
  }
  const head = Buffer.concat(chunks);
  const rest = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        if (ended) controller.close();
      },
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    }),
  );
  return { head, rest };
}

/** 本文を、大きさと時間の上限つきで、文字列（UTF-8）として読む。Response.text() の代わり（text() には、どちらの上限も無い） */
export async function readTextWithLimit(response: Response, maxBytes: number, options: BodyReadOptions): Promise<string> {
  return new TextDecoder().decode(await readBodyWithLimit(response, maxBytes, options));
}

/** 本文を、大きさと時間の上限つきで、JSON として読む。Response.json() の代わり */
export async function readJsonWithLimit(response: Response, maxBytes: number, options: BodyReadOptions): Promise<any> {
  return JSON.parse(await readTextWithLimit(response, maxBytes, options));
}

/**
 * 本文を、大きさと時間の上限つきで、ファイルに書く（全体をメモリに持たない。本文の予算は使わない）。書いたバイト数を返す。
 * 失敗したら（上限・時間切れ・書き込みの失敗）、書きかけのファイルを消して投げる
 */
export async function writeBodyToFileWithLimit(response: Response, path: string, maxBytes: number, options: BodyReadOptions): Promise<number> {
  const file = await open(path, 'w');
  try {
    const total = await streamBodyWithLimit(response, maxBytes, options, (chunk) => file.write(chunk));
    await file.close();
    return total;
  } catch (error) {
    await file.close().catch(() => {});
    rmSync(path, { force: true });
    throw error;
  }
}
