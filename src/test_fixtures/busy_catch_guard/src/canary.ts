// busy_catch_guard.test.ts の検査そのものの試験に使う（本体のコードではない。検査は src/test_fixtures/ を見ないので、ここだけで読む。動かさない）
import { ResourceBusyError } from '../../../errors.js';
import { SimpleSemaphore } from '../../../security/fair_queue.js';
import { AddressBusyError } from '../../../services/address_errors.js';

export async function comment(url: string): Promise<string> {
  try {
    return await (await fetch(url)).text();
  } catch {
    // ResourceBusyError も、ここで握る
    return '';
  }
}

export async function otherType(url: string): Promise<string> {
  try {
    return await (await fetch(url)).text();
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    return '';
  }
}

export async function twoCatches(url: string): Promise<string> {
  try {
    await fetch(url);
  } catch {
    return 'fallback a';
  }
  try {
    return await (await fetch(url)).text();
  } catch {
    return 'fallback b';
  }
}

/** 混み合いを投げ直す（報告しない） */
export async function handled(url: string): Promise<string> {
  try {
    return await (await fetch(url)).text();
  } catch (e) {
    if (e instanceof ResourceBusyError) throw e;
    return '';
  }
}

/** 6 回目の再監査 G1: 混み合いに触れるが、記録するだけで、既定の値を返す */
export async function markOnly(url: string): Promise<string | null> {
  try {
    return await (await fetch(url)).text();
  } catch (e) {
    if (e instanceof ResourceBusyError) console.warn('busy', e.message);
    return null;
  }
}

/** G2: 取得がクラスの欄の矢印関数の中にある */
export class Loader {
  load = async (url: string) => (await fetch(url)).text();
  async safe(url: string): Promise<string> {
    try {
      return await this.load(url);
    } catch {
      return '';
    }
  }
}

/** G3: 最後の文は throw だが、その前の continue で飛ばす */
export async function skipOnContinue(urls: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const url of urls) {
    try {
      out.push(await (await fetch(url)).text());
    } catch (e) {
      if (urls.length > 1) continue;
      throw e;
    }
  }
  return out;
}

/** G4: `if (!(e instanceof X)) throw e` の X が混み合いの子のクラス（ちょうどその混み合いを握る） */
export async function subclassGuard(url: string): Promise<string> {
  try {
    return await (await fetch(url)).text();
  } catch (e) {
    if (!(e instanceof AddressBusyError)) throw e;
    return 'fallback';
  }
}

/** G5: 別名・.call を通した取得 */
const get = globalThis.fetch;
export async function viaAlias(url: string): Promise<string | null> {
  try {
    return await (await get(url)).text();
  } catch {
    return null;
  }
}
export async function viaCall(url: string): Promise<Response | null> {
  try {
    return await fetch.call(globalThis, url);
  } catch {
    return null;
  }
}

/** G6: 三項演算子で、混み合いを既定の値にする */
export async function ternary(url: string): Promise<string | null> {
  return fetch(url).then((r) => r.text()).catch((e) => (e instanceof ResourceBusyError ? null : ''));
}

/** 6 回目の S2 の形: .then の第 2 引数で握る */
export async function thenSecond(url: string): Promise<number> {
  return fetch(url).then((r) => r.status, () => 0);
}

/** S3 の形: 枠（SimpleSemaphore）を取る関数を、.catch で既定の値にする */
const slots = new SimpleSemaphore(1, { resource: 'convert' });
async function convert(html: string): Promise<string> {
  const release = await slots.acquire();
  try {
    return html;
  } finally {
    release();
  }
}
export async function slotCatch(html: string): Promise<string> {
  return convert(html).catch(() => '');
}

/** 許可の付け替え: 同じ関数への 2 つの .catch(() => null)。許可は、守る呼び出しの書き出しで 1 つだけを指す */
async function fetchText(o: { url: string; part?: string }): Promise<string> {
  return (await fetch(o.url)).text();
}
export async function retarget(url: string): Promise<Array<string | null>> {
  const a = await fetchText({ url, part: 'a' }).catch(() => null);
  const b = await fetchText({ url: `x${url}` }).catch(() => null);
  return [a, b];
}

/** 扱う形（報告しない）: MCP の isError・Promise.reject・混み合いの子のクラスで付け替えて投げる */
export async function handledShapes(url: string): Promise<unknown> {
  try {
    await fetch(url);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: String(err) }] };
  }
  await fetch(url).catch((e) => Promise.reject(e));
  try {
    return await fetch(url);
  } catch (e) {
    if (e instanceof ResourceBusyError) throw new AddressBusyError(e.message, e.reason, e.retryAfterSec, 'x');
    return null;
  }
}
