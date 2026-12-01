import { describe, expect, test } from 'bun:test';
import { createBlueskyProvider } from './bluesky.js';

describe('bluesky', () => {

  test('omitted social stays silent without failure', async () => {
    const provider = createBlueskyProvider();
    const region = { id: 'country:CN', name: 'China', countryCode: 'CN' as string, languages: [] as string[], aliases: [] as string[], confidence: 'high' as const };
    const quiet = await provider.run({ request: { region: 'CN' } as never, region, queries: [] }, new AbortController().signal);
    expect(quiet.items).toEqual([]);
    expect(quiet.status).toBeUndefined();
  });
});

describe("bluesky search", () => {
  const region = { id: "country:CN", name: "China", countryCode: "CN" as string, languages: ["zh"] as string[], aliases: [] as string[], confidence: "high" as const };
  const inputFor = (includeSocial: boolean) => ({
    request: { region: "China", includeSocial } as never, region,
    queries: [{ pass: 1 as const, providerId: "bluesky", query: "China", topics: [], maxItems: 25 }],
  });
  const post = (did: string, text: string) => ({
    uri: "at://" + did + "/app.bsky.feed.post/abc123",
    author: { did, handle: "user.example" },
    record: { text, createdAt: "2026-09-21T00:00:00Z", langs: ["en"] },
  });
  const fetchOk = (posts: unknown[]) => (async () => Response.json({ posts })) as (url: string, init?: RequestInit) => Promise<Response>;

  test("search posts become social evidence with excerpts", async () => {
    const provider = createBlueskyProvider(fetchOk([post("did:plc:a", "Shanghai flood update")]));
    const result = await provider.run(inputFor(true), AbortSignal.timeout(2000));
    expect(result.items).toHaveLength(1);
    expect(result.items[0].evidence?.sourceType).toBe("social");
    expect(result.items[0].evidence?.publisher).toBe("user.example");
    expect(result.items[0].detail?.contentKind).toBe("excerpt");
    expect(result.items[0].detail?.blocks[0].text).toContain("Shanghai");
  });

  test("did allowlist filters authors", async () => {
    const previous = process.env.SORA_INTEL_BLUESKY_DIDS;
    process.env.SORA_INTEL_BLUESKY_DIDS = "did:plc:keep";
    try {
      const provider = createBlueskyProvider(fetchOk([post("did:plc:drop", "dropped"), post("did:plc:keep", "kept")]));
      const result = await provider.run(inputFor(true), AbortSignal.timeout(2000));
      expect(result.items).toHaveLength(1);
      expect(result.items[0].detail?.blocks[0].text).toBe("kept");
    } finally {
      if (previous === undefined) delete process.env.SORA_INTEL_BLUESKY_DIDS;
      else process.env.SORA_INTEL_BLUESKY_DIDS = previous;
    }
  });

  test("empty results succeed and http errors propagate", async () => {
    const empty = createBlueskyProvider(fetchOk([]));
    const result = await empty.run(inputFor(true), AbortSignal.timeout(2000));
    expect(result.items).toEqual([]);
    expect(result.status).toBeUndefined();
    const failing = createBlueskyProvider((async () => new Response("denied", { status: 401 })) as (url: string, init?: RequestInit) => Promise<Response>);
    await expect(failing.run(inputFor(true), AbortSignal.timeout(2000))).rejects.toThrow();
  });
});
