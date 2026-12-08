// 出し直し（export * from・export { … as … } from・export default）
export * from './target.js';
export { setThing as storeThing } from './target.js';
import { setThing } from './target.js';
export default setThing;
