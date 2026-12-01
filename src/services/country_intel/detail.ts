import { z } from 'zod';

export const EvidenceContentKindSchema = z.enum(['title_only', 'excerpt', 'extracted_text', 'structured_record']);
export type EvidenceContentKind = z.infer<typeof EvidenceContentKindSchema>;

export const EvidenceSourceStatusSchema = z.enum(['unverified', 'verified', 'corrected', 'retracted', 'deleted']);
export type EvidenceSourceStatus = z.infer<typeof EvidenceSourceStatusSchema>;

export interface EvidenceTextBlock {
  index: number;
  text: string;
}

export const EvidenceTextBlockSchema = z.object({ index: z.number(), text: z.string() });

export interface EvidenceDetail {
  evidenceId: string;
  providerId: string;
  providerItemId: string;
  sourceRecordUrl: string;
  contentKind: EvidenceContentKind;
  /** 本文取得で判明した記事題名。見出しなしレコードの表示に使う。 */
  resolvedTitle?: string;
  language?: string;
  blocks: EvidenceTextBlock[];
  structuredData?: Record<string, unknown>;
  occurredAt?: string;
  publishedAt?: string;
  updatedAt?: string;
  retrievedAt: string;
  validFrom?: string;
  validUntil?: string;
  timeBasis: string;
  geographyBasis: string;
  sourceStatus: EvidenceSourceStatus;
  contentTruncated: boolean;
}

export const EvidenceDetailSchema = z.object({
  evidenceId: z.string(),
  providerId: z.string(),
  providerItemId: z.string(),
  sourceRecordUrl: z.string(),
  contentKind: EvidenceContentKindSchema,
  resolvedTitle: z.string().optional(),
  language: z.string().optional(),
  blocks: z.array(EvidenceTextBlockSchema),
  structuredData: z.record(z.string(), z.unknown()).optional(),
  occurredAt: z.string().optional(),
  publishedAt: z.string().optional(),
  updatedAt: z.string().optional(),
  retrievedAt: z.string(),
  validFrom: z.string().optional(),
  validUntil: z.string().optional(),
  timeBasis: z.string(),
  geographyBasis: z.string(),
  sourceStatus: EvidenceSourceStatusSchema,
  contentTruncated: z.boolean(),
});

export interface EvidencePage {
  contextId: string;
  items: EvidenceDetail[];
  totalStored: number;
  /** ids 指定で、この報告に無かった ID。 */
  missingIds?: string[];
  nextCursor?: string;
}

export const EvidencePageSchema = z.object({
  contextId: z.string(),
  items: z.array(EvidenceDetailSchema),
  totalStored: z.number(),
  missingIds: z.array(z.string()).optional().describe('ids 指定で、この報告に無かった ID'),
  nextCursor: z.string().optional(),
});
