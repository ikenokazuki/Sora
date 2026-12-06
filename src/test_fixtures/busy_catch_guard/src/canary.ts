// busy_catch_guard.test.ts の検査そのものの試験に使う（本体のコードではない。検査は src/test_fixtures/ を見ないので、ここだけで読む）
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

export async function handled(url: string): Promise<string> {
  try {
    return await (await fetch(url)).text();
  } catch (e) {
    if (e instanceof ResourceBusyError) throw e;
    return '';
  }
}

class ResourceBusyError extends Error {}
