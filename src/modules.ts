/** Sora のモジュール名（`SORA_MODULES` で選ぶ単位）。依存の無い葉のファイル（設定の登録簿と MCP の登録の両方が読む）。 */
export const MODULE_NAMES = ['web', 'browser', 'yahoo', 'life', 'disaster', 'watch', 'music', 'gov', 'trade', 'media', 'intel', 'lyrics', 'youtube', 'shazam'] as const;
export type SoraModule = (typeof MODULE_NAMES)[number];

/** `all` や未設定では有効にならず、名前を挙げたときだけ有効になるモジュール（自己責任で使う機能）。 */
export const EXPLICIT_ONLY_MODULES: readonly SoraModule[] = ['lyrics', 'shazam'];

/** 無くしたモジュール。`SORA_MODULES` に残っていても、警告して無視する（それだけを挙げていたら、起動を止める）。 */
export const REMOVED_MODULES: readonly string[] = ['hts-archive'];
