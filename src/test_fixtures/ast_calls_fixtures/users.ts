// setThing を、5 回目の検査が字で探すと見落とす形で呼ぶ（どれも見つかること）
import dput from './barrel.js';
import { storeThing, setThing as viaStar } from './barrel.js';
import { setThing, setThing as put, shared, Thing } from './target.js';
import * as t from './target.js';

export function aliasImport(): void {
  put('alias-import', 1);
}
export function namespaceImport(): void {
  t.setThing('namespace', 1);
}
export function reexported(): void {
  storeThing('reexport-as', 1);
  viaStar('reexport-star', 1);
  dput('default-import', 1);
}
export function localAlias(): void {
  const g = setThing;
  g('local-alias', 1);
}
export async function elementAccess(): Promise<void> {
  const mod = await import('./target.js');
  mod['setThing']('element-access', 1);
}
export function bindCallApply(): void {
  const bound = setThing.bind(null, 'bind');
  bound(1);
  setThing.call(null, 'call', 1);
  setThing.apply(null, ['apply', 1]);
}
export function passedAsValue(): void {
  ['a', 'b'].forEach(setThing);
}
export function generic(): void {
  setThing<number>('generic', 1);
}
export async function dynamicImport(): Promise<void> {
  const { setThing: dyn } = await import('./target.js');
  dyn('dynamic', 1);
}
export function objectProperty(): void {
  const store = { save: setThing };
  store.save('object-property', 1);
}
export class Loader {
  save = (value: number) => setThing('class-field-arrow', value);
  direct = setThing('class-field-call', 1);
  keep = setThing;
  constructor() {
    setThing('constructor', 1);
  }
  get value(): boolean {
    return setThing('getter', 1);
  }
  run(): void {
    this.keep('class-field-alias', 1);
  }
}
export function construct(): Thing {
  shared.set('from-another-file', 1);
  return new Thing('new');
}

const get = globalThis.fetch;
export function fetchShapes(url: string): Array<Promise<Response>> {
  return [fetch(url), get(url), fetch.call(globalThis, url)];
}
