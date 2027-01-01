import { z } from 'zod';
import { CHILD_COUNTER_MAX, CHILD_COUNTER_NAME } from './html_convert_protocol.js';
import { EventItemSchema, FieldEvidenceSchema, ImageItemSchema, MediaInfoSchema, ScrapeContentStatusSchema, TableDataSchema } from './types.js';

// HTML の変換の別プロセスが標準出力に返す行を、親（html_convert.ts）が検査する形。約束は html_convert_protocol.ts

const optionalText = z.string().optional();

/** 変換の結果（html_parser.ts の convertHtmlToMarkdown の戻り値）の形。子が返した結果を、親がこれで検査する（知らない欄は捨てる） */
export const ConvertResultSchema = z.object({
  title: z.string(),
  markdown: z.string(),
  fullMarkdown: z.string(),
  contentStatus: ScrapeContentStatusSchema,
  ogImage: optionalText,
  description: optionalText,
  publishedTime: optionalText,
  author: optionalText,
  siteName: optionalText,
  twitterHandle: optionalText,
  socialLinks: z.record(z.string(), z.string()).optional(),
  availability: optionalText,
  price: optionalText,
  priceCurrency: optionalText,
  brand: optionalText,
  sku: optionalText,
  isTruncated: z.boolean(),
  links: z.array(z.string()),
  images: z.array(ImageItemSchema).optional(),
  jsonLd: z.array(z.unknown()).optional(),
  tables: z.array(TableDataSchema).optional(),
  events: z.array(EventItemSchema).optional(),
  breadcrumb: z.array(z.string()).optional(),
  extracted: z.record(z.string(), z.string().nullable()).optional(),
  media: MediaInfoSchema.optional(),
  html: optionalText,
  estimatedTokens: z.number(),
  quality: z.number().optional(),
  completeness: z.number().optional(),
  pageType: z.enum(['article', 'product', 'qa', 'generic']).optional(),
  qualityReasons: z.array(z.string()).optional(),
  missingFields: z.array(z.string()).optional(),
  evidence: z.record(z.string(), FieldEvidenceSchema).optional(),
});

export const ConvertDoneSchema = z.object({
  t: z.literal('done'),
  result: ConvertResultSchema,
  rsUnavailable: z.array(z.enum(['content', 'images'])).max(2),
  counters: z.record(z.string().regex(CHILD_COUNTER_NAME), z.number().int().min(1).max(CHILD_COUNTER_MAX)),
});

export const ConvertErrorSchema = z.object({
  t: z.literal('error'),
  name: z.string(),
  message: z.string(),
});
