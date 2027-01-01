import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { zodToOpenApiSchema, ScrapeResponseSchema, IntegratedSearchResponseSchema, generateOpenApiDocument } from './openapi.js';
import { formatCompactScrapeResult } from './response_cleaner.js';

describe('OpenAPI schema conversion', () => {
  test('describes literals, nullable required values and unconstrained JSON accurately', () => {
    const schema = zodToOpenApiSchema(z.object({ source: z.literal('web'), elevation: z.number().nullable(), result: z.any() }));
    expect(schema.properties.source).toMatchObject({ type: 'string', enum: ['web'] });
    expect(schema.properties.elevation).toMatchObject({ type: 'number', nullable: true });
    expect(schema.required).toContain('elevation');
    expect(schema.properties.result.type).toBeUndefined();
  });

  test('retains string formats, lengths, patterns, array bounds and record value types', () => {
    const schema = zodToOpenApiSchema(z.object({
      urls: z.array(z.string().url()).min(1).max(20),
      code: z.string().min(2).max(8).regex(/^[A-Z]+$/),
      headers: z.record(z.string(), z.string()),
    }));
    expect(schema.properties.urls).toMatchObject({ minItems: 1, maxItems: 20, items: { type: 'string', format: 'uri' } });
    expect(schema.properties.code).toMatchObject({ minLength: 2, maxLength: 8, pattern: '^[A-Z]+$' });
    expect(schema.properties.headers.additionalProperties).toMatchObject({ type: 'string' });
  });

  test('documentation defaults do not change omission semantics', () => {
    const formats = z.array(z.string()).optional().meta({ default: ['markdown'] });
    expect(formats.parse(undefined)).toBeUndefined();
    expect(zodToOpenApiSchema(formats).default).toEqual(['markdown']);
  });
});

describe('public response schemas', () => {
  // 以前は、Web 検索が返す制限中・古い結果・失敗の印と、リアルタイム検索の誤りの応答が、仕様書に無かった
  test('/search/web declares the throttled, stale and failed markers; /search/realtime declares its error responses', () => {
    const doc: any = generateOpenApiDocument();
    const data = doc.paths['/search/web'].post.responses['200'].content['application/json'].schema.properties.data.properties;
    expect(Object.keys(data)).toEqual(expect.arrayContaining(['failed', 'throttled', 'stale', 'providerErrors']));
    expect(Object.keys(doc.paths['/search/realtime'].post.responses)).toEqual(expect.arrayContaining(['400', '429', '502']));
  });

  test('the compact scrape response satisfies its documented schema', () => {
    const compact = formatCompactScrapeResult({ url: 'https://example.com', title: 'Fixture', content: '# Fixture\n\nPage content', isTruncated: false, contentType: 'text/html', source: 'web', contentStatus: 'body' });
    expect(ScrapeResponseSchema.safeParse(compact).success).toBe(true);
  });

  test('integrated search documents markdown results and the realtime envelope', () => {
    const response = { query: 'Festival', source: 'integrated', count: 1, cached: false, responseMode: 'evidence',
      results: [{ title: 'Event', url: 'https://example.com/event', source: 'web', highlights: ['Live 15:20'], contentStatus: 'structured_data', events: [{ name: 'Festival' }] }],
      realtime: { source: 'x', sort: 'recent', count: 1, effectiveQuery: 'Festival', isFallback: false, items: [{ source: 'x', id: '123', text: 'Live 15:20', url: 'https://x.com/a/status/123', retrievalSources: ['web', 'realtime'] }] },
    };
    const parsed = IntegratedSearchResponseSchema.safeParse(response);
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data).toMatchObject(response);
  });
});
