// moduleStores の形（関数から書く置き場は見つかり、最上位だけで書く・書かない置き場は見つからないこと）
const memo = new Map<string, number>();
const seen = new Set<string>();
seen.add('top-level');
let counter = 0;
const list: string[] = [];
const byKey = {} as Record<string, number>;
const frozen = new Map<string, number>([['x', 1]]);
const alias = new Set<string>();

export function remember(key: string): number {
  memo.set(key, 1);
  counter++;
  list.push(key);
  byKey[key] = 1;
  const same = alias;
  same.add(key);
  return frozen.get(key) ?? seen.size;
}
export function read(key: string): number | undefined {
  return memo.get(key) ?? counter;
}

const viaHelper = new Map<string, number>();
const viaReturn = new Map<string, number>();
const table = { a: 1 };
function put(target: Map<string, number>, key: string): void {
  target.set(key, 1);
}
function storeOf(): Map<string, number> {
  return viaReturn;
}
export function indirect(key: string): number {
  put(viaHelper, key);
  const s = storeOf();
  s.delete(key);
  return Object.keys(table).length + describe(table).length;
}
function describe(value: object): string {
  return JSON.stringify(value);
}
