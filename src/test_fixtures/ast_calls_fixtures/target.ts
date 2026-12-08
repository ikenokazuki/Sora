// src/test_fixtures/ast_calls.ts の試験の部品（ast_calls.test.ts）。探される側の関数・クラス・置き場
export function setThing<T>(key: string, value: T): boolean {
  return key.length > 0 && value !== undefined;
}
export class Thing {
  constructor(readonly key: string) {}
}
export const shared = new Map<string, number>();
