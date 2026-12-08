// 対照: 名前が同じでも、探される関数とは別のもの（どれも見つからないこと）
function setThing(key: string): string {
  return key;
}
const other = { setThing: (key: string) => key.length };
export function control(): number {
  return setThing('local').length + other.setThing('property');
}
