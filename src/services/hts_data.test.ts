import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { Database } from 'bun:sqlite';
import { buildHtsDatabase, getHtsLine, hasEnglishWords, htsDataInfo, htsLinesUnder, queryTerms, resetHtsDataForTest } from './hts_data.js';
import { egressBusyError } from '../net/egress.js';
import { installExternalApiFixtures } from '../test_fixtures/external_apis.js';

// 取得・保存・検索のロジックを調べるテスト。USITC の応答は固定データ（実際の関税率表の抜粋）で、実 API との突き合わせは tool-health で行う。
describe('HTS local data (hts_data)', () => {
  let restoreFetch: (() => void) | undefined;
  let exportFetches = 0;
  /** USITC の取得の失敗（busy: Sora の側の混み合い。down: 上流の 503） */
  let exportFailure: 'busy' | 'down' | undefined;
  beforeAll(() => {
    const restoreFixtures = installExternalApiFixtures();
    const wrapped = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (raw.includes('hts.usitc.gov/reststop/exportList')) {
        exportFetches++;
        if (exportFailure === 'busy') throw egressBusyError();
        if (exportFailure === 'down') return new Response('down', { status: 503 });
      }
      return wrapped(input as never, init);
    }) as typeof fetch;
    restoreFetch = () => {
      globalThis.fetch = wrapped;
      restoreFixtures();
    };
  });
  afterAll(() => restoreFetch?.());
  beforeEach(() => {
    resetHtsDataForTest();
    exportFetches = 0;
  });

  describe('buildHtsDatabase', () => {
    // 説明だけの中間行（htsno なし）、率の継承、字下げの飛びを含む小さな木
    const rows = [
      { htsno: '1111.11', indent: '0', description: 'Widgets of a kind used for tables:', general: '' },
      { htsno: '', indent: '1', description: 'Large widgets:', general: '' },
      { htsno: '1111.11.10', indent: '2', description: 'Of wood', general: '5%', special: 'Free (AU)', other: '25%' },
      { htsno: '1111.11.10.10', indent: '3', description: 'Carved', general: '' },
      { htsno: '1111.11.10.90', indent: '3', description: 'Other', general: '' },
      { htsno: '', indent: '2', description: 'Other:', general: '' },
      { htsno: '1111.11.50.00', indent: '3', description: 'Of metal', general: 'Free' },
      { htsno: '1111.11.90.00', indent: '3', description: 'Other', general: '' },
      { htsno: '9903.88.01', indent: '0', description: 'Special additional duties', general: '25%' },
    ];

    function build(): Database {
      const db = new Database(':memory:');
      buildHtsDatabase(rows, db, new Date('2026-10-15T00:00:00Z'));
      return db;
    }
    const lineOf = (db: Database, digits: string) =>
      db.query('SELECT code, indent, general, special, other, rate_from, leaf, path FROM lines WHERE digits = ?').get(digits) as Record<string, string | number>;

    it('inherits the nearest ancestor rate and records where it came from', () => {
      const db = build();
      const carved = lineOf(db, '1111111010');
      expect(carved.general).toBe('5%');
      expect(carved.special).toBe('Free (AU)');
      expect(carved.other).toBe('25%');
      expect(carved.rate_from).toBe('1111.11.10');
      // 自分の行に率があれば、継承元は空
      expect(lineOf(db, '1111115000').general).toBe('Free');
      expect(lineOf(db, '1111115000').rate_from).toBe('');
      // 別の枝（Other:）の率を、前の枝の率と取り違えない
      expect(lineOf(db, '1111119000').general).toBe('');
    });

    it('keeps the official path of ancestors, including description-only rows', () => {
      const db = build();
      const path = (lineOf(db, '1111111010').path as string).split('\u001f');
      expect(path).toEqual(['Widgets of a kind used for tables:', 'Large widgets:', 'Of wood']);
    });

    it('marks leaves (no finer rows)', () => {
      const db = build();
      expect(lineOf(db, '11111110').leaf).toBe(0);
      expect(lineOf(db, '1111111010').leaf).toBe(1);
      expect(lineOf(db, '1111119000').leaf).toBe(1);
      // 全文検索の索引（lines_fts）は作らない（読むものが無いため）
      expect(db.query("SELECT name FROM sqlite_master WHERE name = 'lines_fts'").get()).toBeNull();
      expect((db.query('SELECT value FROM meta WHERE key = ?').get('fetched_at') as { value: string }).value).toBe('2026-10-15T00:00:00.000Z');
    });
  });

  describe('indent depth', () => {
    // USITC の indent は、中間の字下げを飛ばすことがある（6109.10: "T-shirts:" [3] の下の "Women's (339)" [5]）。
    // 親は「それより前の行のうち、字下げが自分より浅い一番近い行」、深さは祖先の数にする
    function pathsOf(rows: { htsno: string; indent: string; description: string }[]): Record<string, string> {
      const db = new Database(':memory:');
      buildHtsDatabase(rows, db);
      const out: Record<string, string> = {};
      for (const r of db.query('SELECT code, indent, path FROM lines').all() as { code: string; indent: number; path: string }[]) {
        out[r.code || '(mid)'] = `[${r.indent}] ${r.path.split('\u001f').join(' > ')}`;
      }
      return out;
    }

    it('treats a row deeper than the previous one as its child, even when the indent jumps', () => {
      const paths = pathsOf([
        { htsno: '6109.10.00', indent: '1', description: 'Of cotton' },
        { htsno: '', indent: '3', description: 'T-shirts:' },
        { htsno: '6109.10.00.40', indent: '5', description: "Women's (339)" },
      ]);
      // [5] のままでは [3] の配下にならず、直前の兄弟行が祖先に入ってしまう
      expect(paths['6109.10.00.40']).toContain('T-shirts:');
      expect(paths['6109.10.00.40']).toMatch(/^\[2\]/);
    });

    it('reads rows after an indent jump as siblings, and keeps a line with only a codeless heading below it as a leaf', () => {
      // 2026 年の export の抜粋。2826.90.90 [2] の下の .10 と .90 はどちらも [4]（字下げ 3 が飛んでいる）。
      // 2716.00.00.00 の直後には、コードの無い題の行（第 28 類の部の見出し）が [1] で来る
      const rows = [
        { htsno: '2716.00.00.00', indent: '0', description: 'Electrical energy' },
        { htsno: '', indent: '1', description: 'I. CHEMICAL ELEMENTS' },
        { htsno: '2826', indent: '0', description: 'Fluorides; fluorosilicates, fluoroaluminates and other complex fluorine salts:' },
        { htsno: '2826.90', indent: '1', description: 'Other:' },
        { htsno: '2826.90.90', indent: '2', description: 'Other' },
        { htsno: '2826.90.90.10', indent: '4', description: 'Lithium hexafluorophosphate' },
        { htsno: '2826.90.90.90', indent: '4', description: 'Other' },
      ];
      const paths = pathsOf(rows);
      expect(paths['2826.90.90.10']).toBe('[3] Fluorides; fluorosilicates, fluoroaluminates and other complex fluorine salts: > Other: > Other');
      expect(paths['2826.90.90.90']).toBe(paths['2826.90.90.10']); // .10 の子ではなく兄弟
      const db = new Database(':memory:');
      buildHtsDatabase(rows, db);
      const leafOf = (d: string) => (db.query('SELECT leaf FROM lines WHERE digits = ?').get(d) as { leaf: number }).leaf;
      expect(leafOf('2826909010')).toBe(1);
      expect(leafOf('2826909090')).toBe(1);
      expect(leafOf('28269090')).toBe(0);
      expect(leafOf('2716000000')).toBe(1); // 下にあるのはコードの無い題の行だけ
    });

    it('keeps the real export hierarchy for the cotton T-shirt rows', async () => {
      const line = await getHtsLine('6109.10.00.40');
      expect(line?.path).toContain('T-shirts:');
      expect(line?.path).not.toContain('T-shirts, all white');
      expect(line?.path).toContain("Women's or girls':");
    });
  });

  describe('search over the downloaded tree (fixture excerpt of the real export)', () => {
    it('downloads the export once, even for concurrent first calls', async () => {
      await Promise.all([getHtsLine('6912.00.44.00'), getHtsLine('0902.10.10.15'), htsLinesUnder('6912')]);
      await htsLinesUnder('0902');
      expect(exportFetches).toBe(1);
      const info = await htsDataInfo();
      expect(info.lines).toBeGreaterThan(500);
      expect(Date.parse(info.fetchedAt)).toBeGreaterThan(Date.now() - 60_000);
    });

    it('inherits the parent rate for a 10-digit line (6912.00.35.10 takes 9.8% from 6912.00.35, not the heading)', async () => {
      const line = await getHtsLine('6912.00.35.10');
      expect(line?.leaf).toBe(true);
      expect(line?.general).toBe('9.8%');
      expect(line?.rateFrom).toBe('6912.00.35');
      // 見出し行（6912.00）には率が無い。以前の実装はここで 'Free' を返していた
      expect((await getHtsLine('6912.00'))?.general).toBe('');
    });

    it('returns the official hierarchy so that "Other" lines can be told apart', async () => {
      const line = await getHtsLine('6912.00.44.00');
      expect(line?.description).toBe('Mugs and other steins');
      expect(line?.path.length).toBeGreaterThanOrEqual(3);
      expect(line?.path[0]).toContain('Ceramic tableware');
    });

    it('lists lines under a prefix, optionally only the leaves that can be declared', async () => {
      const all = await htsLinesUnder('691200');
      const leaves = await htsLinesUnder('691200', { leafOnly: true });
      expect(all.length).toBeGreaterThan(leaves.length);
      expect(leaves.every((l) => l.leaf && l.digits.length >= 8)).toBe(true);
      expect(await htsLinesUnder('12')).toEqual([]); // 4桁未満は対象外
    });

    it('treats unknown codes as missing', async () => {
      expect(await getHtsLine('9999.99.99.99')).toBeUndefined();
      expect(await getHtsLine('12')).toBeUndefined();
    });
  });

  describe('裏の更新（7 日を過ぎたデータ）', () => {
    afterEach(() => {
      exportFailure = undefined;
      setSystemTime();
    });
    /** 古いデータで答えさせ（裏の更新が始まる）、更新が終わるまで待つ。取得した回数を返す */
    async function lookupWhileStale(failure?: 'busy' | 'down'): Promise<number> {
      exportFailure = failure;
      const before = exportFetches;
      const { fetchedAt } = await htsDataInfo();
      for (let i = 0; i < 200 && !failure && (await htsDataInfo()).fetchedAt === fetchedAt; i++) await Bun.sleep(5);
      await Bun.sleep(20);
      exportFailure = undefined;
      return exportFetches - before;
    }

    it('Sora の側の混み合いで断られても、次の更新を 1 時間待たせない（上流の失敗は、これまでどおり 1 時間待つ）', async () => {
      await htsDataInfo();
      setSystemTime(new Date(Date.now() + 8 * 86_400_000));
      expect(await lookupWhileStale('busy')).toBe(1);
      expect(await lookupWhileStale()).toBe(1); // 混み合いは覚えない。次の呼び出しで取り直す
      setSystemTime(new Date(Date.now() + 8 * 86_400_000));
      expect(await lookupWhileStale('down')).toBe(1);
      expect(await lookupWhileStale()).toBe(0);
    });
  });

  describe('query terms', () => {
    it('drops quantity units, stopwords and non-Latin text', () => {
      expect(queryTerms('Stoneware Coffee Mug 500ml, 10-inch 65W for the kitchen')).toEqual(['stoneware', 'coffee', 'mug', 'inch', 'kitchen']);
    });

    it('detects whether a text has any English word to match against the English tariff', () => {
      expect(hasEnglishWords('陶器のマグカップ')).toBe(false);
      expect(hasEnglishWords('500ml 65W')).toBe(false);
      expect(hasEnglishWords('陶器のマグカップ ceramic mug')).toBe(true);
    });
  });
});
