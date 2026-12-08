// exportedFunctions の形（どれも /^parse[A-Z]/ で見つかること。対照は見つからないこと）
function parseHidden(body: string): string[] {
  return [body];
}
export { parseHidden };
export const parseFrozen = Object.freeze((body: string) => [body]);
export class Parsers {
  static parseStatic(body: string): string[] {
    return [body];
  }
  parseInstance(body: string): string[] {
    return [body];
  }
}
export function parsePlain(body: string): string[] {
  return [body, parseLocal(body)];
}
function parseLocal(body: string): string {
  return body;
}
export const parseCount = 3;
export function readThing(body: string): string {
  return body;
}
