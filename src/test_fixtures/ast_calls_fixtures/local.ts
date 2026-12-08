// src/test_fixtures/ast_calls.ts の試験の部品（ast_calls.test.ts）。export していない関数を宣言の節で指して数える
function local(key: string): string {
  return key;
}
const viaArrow = (key: string): string => local(key);
export function caller(): string {
  const alias = local;
  return viaArrow('arrow') + local('direct') + alias('alias');
}
