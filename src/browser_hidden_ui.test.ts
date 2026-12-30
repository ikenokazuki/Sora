import { afterAll, describe, expect, test } from 'bun:test';
import { closeSharedBrowser, getBrowser, newBrowserContext, resolveChromiumPath } from './browser_engine.js';

afterAll(closeSharedBrowser);

/**
 * Sora が起動する Chromium は、タブを作るたびに、人が見ないブラウザ自身の画面（アドレスバーの候補など。chrome://….top-chrome/）を裏で読み込まない。
 * 読み込むと、描画のプロセスが 1 つ増え、1 ページあたり CPU を約 1 秒使う（Chromium 156）。止める機能名は版で変わりうるので、
 * scripts/verify-image.sh が、イメージの Chromium でも走らせる
 */
describe.skipIf(!resolveChromiumPath())('本物の Chromium', () => {
  test('タブを作っても、ブラウザ自身の画面（browser_ui）を裏で読み込まない', async () => {
    const { browser } = await getBrowser();
    const context = await newBrowserContext(browser);
    try {
      await context.newPage();
      await new Promise((resolve) => setTimeout(resolve, 500));
      const session = await browser.target().createCDPSession();
      const { targetInfos } = await session.send('Target.getTargets', { filter: [{}] });
      expect(targetInfos.some((target) => target.type === 'page')).toBe(true);
      expect(targetInfos.filter((target) => target.type === 'browser_ui' || target.url.includes('.top-chrome')).map((target) => target.url)).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
});
