// methodCalls の形（evaluate を、名前・literal のキー・定数のキー・bind/call・値・分割代入で）
export interface FakePage {
  evaluate(fn: () => unknown): Promise<unknown>;
  evaluated: boolean;
}
const KEY = 'evaluate';

export async function shapes(page: FakePage, key: string): Promise<void> {
  await page.evaluate(() => 'property');
  await page['evaluate'](() => 'literal-key');
  await page[KEY](() => 'constant-key');
  const run = page.evaluate.bind(page);
  await run(() => 'bound');
  await page.evaluate.call(page, () => 'call');
  await (page as unknown as Record<string, (fn: () => unknown) => Promise<unknown>>)[key]!(() => 'computed');
  [() => 'value'].map(page.evaluate);
  const { evaluate } = page;
  await evaluate(() => 'destructured');
  if (page.evaluated) await evaluate(() => 'control');
}
export class FieldUser {
  run = async (page: FakePage) => page.evaluate(() => 'class-field');
}
