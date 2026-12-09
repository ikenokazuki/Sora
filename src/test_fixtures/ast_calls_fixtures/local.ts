// src/test_fixtures/ast_calls.ts の試験の部品（ast_calls.test.ts）。export していない関数を宣言の節で指して数える
function local(key: string): string {
  return key;
}
const viaArrow = (key: string): string => local(key);
export function caller(): string {
  const alias = local;
  return viaArrow('arrow') + local('direct') + alias('alias');
}
// src/test_fixtures/ast_calls.ts の試験の部品（ast_calls.test.ts）。export していない最上位の関数を、ファイルの中で呼ぶ形
function closeEntry(key: string): boolean {
  return key.length > 0;
}
const viaTimer = () => setTimeout(() => void closeEntry('timer'), 0);
export function localShapes(): unknown[] {
  const alias = closeEntry;
  return [closeEntry('direct'), alias('alias'), closeEntry.call(undefined, 'call'), viaTimer];
}
