import type { Database } from 'bun:sqlite';
import { statSync } from 'fs';
import { applyCountryIntelMigrations, countWriteFailure, getDb } from '../../db.js';
import { currentCaller } from '../../security/caller.js';
import { type Limits, limits } from '../../security/limits.js';
import { isBaselineEligible } from '../intelligence/observations.js';
import type { MetricKind, ObservationOrigin } from '../intelligence/types.js';
import type { ContextChange, ContextUpdates, EvidenceDetail, EvidencePage } from './detail.js';
import { EvidenceDetailSchema } from './detail.js';
import type { CountryContextReport } from './types.js';

const DAY = 86_400_000;
/** 報告と、その根拠の詳細を持つ期間（保存した時刻から）。根拠の詳細は、それを使う報告がすべて消えたときに消す */
const REPORT_RETENTION = 90 * DAY;

/**
 * 読まない表。前の版は、報告の JSON と同じ中身（根拠・出来事・世論調査・日程・日ごとの指標・提供元ごとの実行）や、
 * 見つけた候補の情報源（読むのは確認済みだけで、候補は読まない）を、報告のたびに書いていた。いまは書かない。
 * 表は残し、前の版が書いた行を、保存のたびの掃除で消す（子の表から順に）
 */
const UNREAD_TABLES = [
  'intel_event_evidence', 'intel_events', 'intel_poll_observations', 'intel_calendar_events',
  'intel_evidence', 'intel_provider_runs', 'intel_daily_metrics', 'country_sources',
] as const;

export interface CountryIntelPruneResult {
  /** 消した報告の数 */
  reports: number;
  /** 消した根拠の詳細の数 */
  details: number;
}

type StoreLimits = Pick<Limits, 'countryIntelStoreMaxBytes' | 'countryIntelStoreTenantSharePercent'>;

export interface SaveCountryContextOptions {
  /** 報告の持ち主（容量の割り当てに数える）。既定は、いま呼んでいる利用者 */
  tenantId?: string;
  /** 保存した時刻（期限と、古い順の基準）。既定は今 */
  savedAt?: number;
  /** 容量の上限。既定は、SORA_ISOLATION の水準の値 */
  limits?: StoreLimits;
}

export interface CountryIntelDbMetrics {
  path: string;
  mainBytes: number;
  walBytes: number;
  shmBytes: number;
  totalBytes: number;
}

function epoch(value: string | number | undefined): number | null {
  if (value === undefined) return null;
  const timestamp = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isSafeInteger(timestamp) || Number.isNaN(new Date(timestamp).getTime())) {
    throw new TypeError(`Invalid epoch milliseconds: ${value}`);
  }
  return timestamp;
}

function json(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value);
}

export function runMigrations(db: Database): void {
  applyCountryIntelMigrations(db);
}

/** 根拠の詳細を書き、報告とのつながりを付ける。書いた本文（blocks）と構造化データの UTF-8 のバイト数を返す（報告の大きさに数える） */
function writeEvidenceDetails(db: Database, contextId: string, details: readonly EvidenceDetail[], expiresAt: number): number {
  let bytes = 0;
  details.forEach((raw, index) => {
    const detail = EvidenceDetailSchema.parse(raw);
    const retrievedAt = epoch(detail.retrievedAt);
    if (retrievedAt === null) throw new TypeError('Invalid retrievedAt');
    const blocks = JSON.stringify(detail.blocks);
    const structured = detail.structuredData ? JSON.stringify(detail.structuredData) : null;
    bytes += Buffer.byteLength(blocks) + (structured === null ? 0 : Buffer.byteLength(structured));
    db.query('INSERT INTO intel_evidence_details(' + 'evidence_id, provider_id, provider_item_id, source_record_url, content_kind, language, blocks_json, structured_json, occurred_at, published_at, updated_at, retrieved_at, valid_from, valid_until, time_basis, geography_basis, source_status, content_truncated, expires_at' + ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(evidence_id) DO UPDATE SET provider_id = excluded.provider_id, provider_item_id = excluded.provider_item_id, source_record_url = excluded.source_record_url, content_kind = excluded.content_kind, language = excluded.language, blocks_json = excluded.blocks_json, structured_json = excluded.structured_json, occurred_at = excluded.occurred_at, published_at = excluded.published_at, updated_at = excluded.updated_at, retrieved_at = excluded.retrieved_at, valid_from = excluded.valid_from, valid_until = excluded.valid_until, time_basis = excluded.time_basis, geography_basis = excluded.geography_basis, source_status = excluded.source_status, content_truncated = excluded.content_truncated, expires_at = excluded.expires_at').run(detail.evidenceId, detail.providerId, detail.providerItemId, detail.sourceRecordUrl, detail.contentKind, detail.language ?? null, blocks, structured, epoch(detail.occurredAt), epoch(detail.publishedAt), epoch(detail.updatedAt), retrievedAt, epoch(detail.validFrom), epoch(detail.validUntil), detail.timeBasis, detail.geographyBasis, detail.sourceStatus, detail.contentTruncated ? 1 : 0, expiresAt);
    db.query('INSERT INTO intel_context_evidence(context_id, evidence_id, sort_key) VALUES (?, ?, ?) ON CONFLICT(context_id, evidence_id) DO UPDATE SET sort_key = excluded.sort_key').run(contextId, detail.evidenceId, String(index).padStart(6, '0'));
  });
  return bytes;
}

/**
 * 報告と、その根拠の詳細を、1 つのトランザクションで保存する。期限は、保存した時刻から 90 日（報告の asOf ではない）。
 * 保存のあと、期限切れの報告と、読まない表の行を消し、容量の上限（1 人の割合と全体）を超えていれば、作った時刻の古い報告から、
 * その根拠ごと消す。掃除の失敗は、保存を巻き込まない（DB の書き込みの失敗として数える。sora_db_write_failures_total）
 */
export function saveCountryContext(
  report: CountryContextReport,
  details: readonly EvidenceDetail[] = [],
  options: SaveCountryContextOptions = {},
): void {
  const db = getDb();
  const savedAt = options.savedAt ?? Date.now();
  const tenantId = options.tenantId ?? currentCaller();
  const expiresAt = savedAt + REPORT_RETENTION;
  const reportJson = JSON.stringify(report);
  db.transaction(() => {
    const detailBytes = writeEvidenceDetails(db, report.contextId, details, expiresAt);
    db.query(`INSERT INTO intel_reports(
      context_id, region_id, as_of, report_json, created_at, expires_at, tenant_id, size
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(context_id) DO UPDATE SET
      region_id = excluded.region_id,
      as_of = excluded.as_of,
      report_json = excluded.report_json,
      created_at = excluded.created_at,
      expires_at = excluded.expires_at,
      tenant_id = excluded.tenant_id,
      size = excluded.size`)
      .run(
        report.contextId,
        report.region.id,
        epoch(report.asOf)!,
        reportJson,
        savedAt,
        expiresAt,
        tenantId,
        Buffer.byteLength(reportJson) + detailBytes,
      );
  })();
  try {
    pruneCountryIntel(savedAt);
    trimCountryReports(db, tenantId, report.contextId, options.limits ?? limits());
  } catch {
    countWriteFailure();
  }
}

/** 持ち主（tenantId）の、期限内の報告か。根拠の読み出しの前に 1 回だけ見る */
function isLiveContext(contextId: string, tenantId: string, now: number): boolean {
  return getDb().query('SELECT 1 FROM intel_reports WHERE context_id = ? AND tenant_id = ? AND expires_at > ?').get(contextId, tenantId, now) !== null;
}

/**
 * 保存した報告。読めるのは、持ち主（保存した利用者。入口が、認証の tenant を渡す）だけ。ほかの利用者の報告と、期限の過ぎた報告は、
 * 無い報告と同じに見える（報告があるかどうかも分からない）。前の版の報告の持ち主は legacy（マイグレーション 5）
 */
export function getCountryContext(contextId: string, tenantId: string, now = Date.now()): CountryContextReport | undefined {
  const row = getDb().query<{ report_json: string }, [string, string, number]>(
    'SELECT report_json FROM intel_reports WHERE context_id = ? AND tenant_id = ? AND expires_at > ?',
  ).get(contextId, tenantId, now);
  return row ? JSON.parse(row.report_json) as CountryContextReport : undefined;
}

/** 報告を、その根拠ごと消す（ほかの報告も使う根拠の詳細は残す）。消した根拠の詳細の数を返す */
function deleteReport(db: Database, contextId: string): number {
  const details = db.query(`DELETE FROM intel_evidence_details
    WHERE evidence_id IN (SELECT evidence_id FROM intel_context_evidence WHERE context_id = ?1)
      AND NOT EXISTS (
        SELECT 1 FROM intel_context_evidence AS other
        WHERE other.evidence_id = intel_evidence_details.evidence_id AND other.context_id <> ?1
      )`).run(contextId);
  db.query('DELETE FROM intel_context_evidence WHERE context_id = ?').run(contextId);
  db.query('DELETE FROM intel_reports WHERE context_id = ?').run(contextId);
  return Number(details.changes ?? 0);
}

/**
 * 容量の上限を超えた分を、作った時刻の古い報告から、その根拠ごと消す。tenantId を渡すと、その tenant の報告だけを数え、消す。
 * いま保存した報告（keep）は消さない。合計と古い順は、索引（マイグレーション 5）だけで読む
 */
function evictOldest(db: Database, cap: number, keep: string, tenantId?: string): void {
  const args = tenantId === undefined ? [] : [tenantId];
  const total = db.query<{ bytes: number }, string[]>(
    `SELECT COALESCE(SUM(size), 0) AS bytes FROM intel_reports${tenantId === undefined ? '' : ' WHERE tenant_id = ?'}`,
  ).get(...args)!.bytes;
  let over = total - cap;
  const oldest = db.query<{ context_id: string; size: number }, string[]>(
    `SELECT context_id, size FROM intel_reports WHERE ${tenantId === undefined ? '' : 'tenant_id = ? AND '}context_id <> ? ORDER BY created_at LIMIT 100`,
  );
  while (over > 0) {
    const batch = oldest.all(...args, keep);
    if (batch.length === 0) return;
    for (const row of batch) {
      if (over <= 0) return;
      deleteReport(db, row.context_id);
      over -= row.size;
    }
  }
}

/** 1 人の割合（100 未満のとき）、次に全体の上限を超えていれば、古い報告から消す */
function trimCountryReports(db: Database, tenantId: string, keep: string, lim: StoreLimits): void {
  db.transaction(() => {
    if (lim.countryIntelStoreTenantSharePercent < 100) {
      evictOldest(db, Math.floor(lim.countryIntelStoreMaxBytes * lim.countryIntelStoreTenantSharePercent / 100), keep, tenantId);
    }
    evictOldest(db, lim.countryIntelStoreMaxBytes, keep);
  })();
}

export interface MetricObservationInput {
  regionId: string;
  metricKey: string;
  metricKind: MetricKind;
  window: string;
  bucketStart?: string | number;
  bucketEnd?: string | number;
  observedAt: string | number;
  currentValue: number;
  origin: ObservationOrigin;
  providerIds?: readonly string[];
  evidenceIds?: readonly string[];
  expiresAt?: number;
}

export interface StoredMetricObservation extends MetricObservationInput {
  baselineEligible: boolean;
  expiresAt: number;
}

function epochOrDay(value: string | number | undefined): number | null {
  if (value === undefined) return null;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
  const asDay = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (asDay) return Date.parse(`${asDay[1]}-${asDay[2]}-${asDay[3]}T00:00:00Z`);
  return epoch(value);
}

const OBSERVATION_RETENTION = 2 * 365 * DAY;

/** 観測を保存する。同一次元の再送は置換し、sample を水増ししない。 */
export function saveMetricObservations(inputs: readonly MetricObservationInput[]): void {
  const db = getDb();
  const save = db.transaction(() => {
    for (const input of inputs) {
      const observedAt = epoch(input.observedAt);
      if (observedAt === null) throw new TypeError(`Invalid observedAt: ${input.observedAt}`);
      db.query(`INSERT INTO intel_metric_observations(
        region_id, metric_key, metric_kind, window, bucket_start, bucket_end,
        observed_at, current_value, origin, baseline_eligible,
        provider_ids_json, evidence_ids_json, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(region_id, metric_key, window, bucket_end, origin, observed_at) DO UPDATE SET
        metric_kind = excluded.metric_kind, current_value = excluded.current_value,
        baseline_eligible = excluded.baseline_eligible,
        provider_ids_json = excluded.provider_ids_json, evidence_ids_json = excluded.evidence_ids_json,
        expires_at = excluded.expires_at`)
        .run(
          input.regionId, input.metricKey, input.metricKind, input.window,
          epochOrDay(input.bucketStart), epochOrDay(input.bucketEnd), observedAt, input.currentValue,
          input.origin, isBaselineEligible(input.origin) ? 1 : 0,
          json(input.providerIds ?? []), json(input.evidenceIds ?? []),
          input.expiresAt ?? observedAt + OBSERVATION_RETENTION,
        );
    }
  });
  save();
}

interface MetricObservationRow {
  region_id: string;
  metric_key: string;
  metric_kind: MetricKind;
  window: string;
  bucket_start: number | null;
  bucket_end: number | null;
  observed_at: number;
  current_value: number;
  origin: ObservationOrigin;
  baseline_eligible: number;
  provider_ids_json: string | null;
  evidence_ids_json: string | null;
  expires_at: number;
}

/** baseline 対象の観測だけを bucket 順に返す。ad-hoc は除外する。 */
export function queryBaselineObservations(
  regionId: string,
  metricKey: string,
  window: string,
  now = Date.now(),
): StoredMetricObservation[] {
  const rows = getDb().query<MetricObservationRow, [string, string, string, number]>(
    `SELECT region_id, metric_key, metric_kind, window, bucket_start, bucket_end,
      observed_at, current_value, origin, baseline_eligible,
      provider_ids_json, evidence_ids_json, expires_at
     FROM intel_metric_observations
     WHERE region_id = ? AND metric_key = ? AND window = ? AND baseline_eligible = 1 AND expires_at > ?
     ORDER BY bucket_end ASC, observed_at ASC`,
  ).all(regionId, metricKey, window, now);
  return rows.map((row) => ({
    regionId: row.region_id,
    metricKey: row.metric_key,
    metricKind: row.metric_kind,
    window: row.window,
    ...(row.bucket_start !== null ? { bucketStart: row.bucket_start } : {}),
    ...(row.bucket_end !== null ? { bucketEnd: row.bucket_end } : {}),
    observedAt: row.observed_at,
    currentValue: row.current_value,
    origin: row.origin,
    providerIds: row.provider_ids_json ? JSON.parse(row.provider_ids_json) : [],
    evidenceIds: row.evidence_ids_json ? JSON.parse(row.evidence_ids_json) : [],
    baselineEligible: row.baseline_eligible === 1,
    expiresAt: row.expires_at,
  }));
}

/** 期限切れの観測を削除する。有効な履歴 baseline は残す。 */
export function pruneMetricObservations(now = Date.now()): number {
  const result = getDb().query(`DELETE FROM intel_metric_observations WHERE expires_at < ?`).run(now);
  return Number(result.changes ?? 0);
}

/**
 * 期限（保存から 90 日）の過ぎた報告を、その根拠ごと消し、読まない表の行と、基準に使わない指標の観測（問い合わせのたびの ad_hoc）・
 * 期限の過ぎた観測を消す。報告の保存のたびに呼ぶ（報告を使わない利用者の分は、何も動かない）
 */
export function pruneCountryIntel(now = Date.now()): CountryIntelPruneResult {
  const db = getDb();
  return db.transaction(() => {
    for (const table of UNREAD_TABLES) db.run(`DELETE FROM ${table}`);
    db.query('DELETE FROM intel_metric_observations WHERE baseline_eligible = 0 OR expires_at <= ?').run(now);
    const expired = db.query<{ context_id: string }, [number]>('SELECT context_id FROM intel_reports WHERE expires_at <= ?').all(now);
    let details = 0;
    for (const { context_id } of expired) details += deleteReport(db, context_id);
    return { reports: expired.length, details };
  })();
}

export function checkpointCountryIntel(): number {
  const row = getDb().query<{ checkpointed: number }, []>('PRAGMA wal_checkpoint(PASSIVE)').get();
  return row?.checkpointed ?? 0;
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

export function getCountryIntelDbMetrics(): CountryIntelDbMetrics {
  const path = getDb().filename;
  const mainBytes = path === ':memory:' ? 0 : fileSize(path);
  const walBytes = path === ':memory:' ? 0 : fileSize(`${path}-wal`);
  const shmBytes = path === ':memory:' ? 0 : fileSize(`${path}-shm`);
  return { path, mainBytes, walBytes, shmBytes, totalBytes: mainBytes + walBytes + shmBytes };
}

interface EvidenceDetailRow {
  evidence_id: string;
  provider_id: string;
  provider_item_id: string;
  source_record_url: string;
  content_kind: EvidenceDetail['contentKind'];
  language: string | null;
  blocks_json: string;
  structured_json: string | null;
  occurred_at: number | null;
  published_at: number | null;
  updated_at: number | null;
  retrieved_at: number;
  valid_from: number | null;
  valid_until: number | null;
  time_basis: string;
  geography_basis: string;
  source_status: EvidenceDetail['sourceStatus'];
  content_truncated: number;
}

function toEvidenceDetail(row: EvidenceDetailRow): EvidenceDetail {
  const asIso = (value: number | null): string | undefined => (value === null ? undefined : new Date(value).toISOString());
  return {
    evidenceId: row.evidence_id,
    providerId: row.provider_id,
    providerItemId: row.provider_item_id,
    sourceRecordUrl: row.source_record_url,
    contentKind: row.content_kind,
    ...(row.language ? { language: row.language } : {}),
    blocks: JSON.parse(row.blocks_json),
    ...(row.structured_json ? { structuredData: JSON.parse(row.structured_json) } : {}),
    ...(asIso(row.occurred_at) ? { occurredAt: asIso(row.occurred_at) } : {}),
    ...(asIso(row.published_at) ? { publishedAt: asIso(row.published_at) } : {}),
    ...(asIso(row.updated_at) ? { updatedAt: asIso(row.updated_at) } : {}),
    retrievedAt: new Date(row.retrieved_at).toISOString(),
    ...(asIso(row.valid_from) ? { validFrom: asIso(row.valid_from) } : {}),
    ...(asIso(row.valid_until) ? { validUntil: asIso(row.valid_until) } : {}),
    timeBasis: row.time_basis,
    geographyBasis: row.geography_basis,
    sourceStatus: row.source_status,
    contentTruncated: row.content_truncated === 1,
  };
}

/** 報告の根拠の詳細を、ids の順に読む（期限は呼ぶ側で見る） */
function detailsOf(contextId: string, ids: readonly string[]): EvidenceDetail[] {
  if (ids.length === 0) return [];
  const db = getDb();
  const out: EvidenceDetail[] = [];
  for (const id of ids) {
    const row = db.query<EvidenceDetailRow, [string, string]>('SELECT d.evidence_id, d.provider_id, d.provider_item_id, d.source_record_url, d.content_kind, d.language, d.blocks_json, d.structured_json, d.occurred_at, d.published_at, d.updated_at, d.retrieved_at, d.valid_from, d.valid_until, d.time_basis, d.geography_basis, d.source_status, d.content_truncated FROM intel_evidence_details d INNER JOIN intel_context_evidence c ON c.evidence_id = d.evidence_id WHERE c.context_id = ? AND d.evidence_id = ?').get(contextId, id);
    if (row) out.push(toEvidenceDetail(row));
  }
  return out;
}

/** 報告の根拠の詳細。ほかの利用者の報告と、期限の過ぎた報告の根拠は返さない */
export function getEvidenceDetails(contextId: string, tenantId: string, ids: readonly string[], now = Date.now()): EvidenceDetail[] {
  if (ids.length === 0 || !isLiveContext(contextId, tenantId, now)) return [];
  return detailsOf(contextId, ids);
}

const PAGE_CURSOR_TTL_MS = 24 * 60 * 60 * 1000;

/** ids 指定の続きは ids の指紋 (k) を持ち、別の ids や通常の走査には使えない。 */
function encodePageCursor(contextId: string, offset: number, now: number, k?: string): string {
  return Buffer.from(JSON.stringify({ v: 1, contextId, offset, exp: now + PAGE_CURSOR_TTL_MS, ...(k ? { k } : {}) }), 'utf8').toString('base64url');
}

function decodePageCursor(contextId: string, cursor: string, now: number, k?: string): number {
  let payload: { v?: unknown; contextId?: unknown; offset?: unknown; exp?: unknown; k?: unknown };
  try {
    payload = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new RangeError('Invalid evidence page cursor');
  }
  if (payload.v !== 1 || payload.contextId !== contextId || payload.k !== k || typeof payload.offset !== 'number' || payload.offset < 0 || !(typeof payload.exp === 'number' && payload.exp > now)) {
    throw new RangeError('Invalid evidence page cursor');
  }
  return Math.floor(payload.offset);
}

function countContextEvidence(contextId: string): number {
  const row = getDb().query<{ count: number }, [string]>('SELECT count(*) AS count FROM intel_context_evidence WHERE context_id = ?').get(contextId);
  return row?.count ?? 0;
}

/** 報告の根拠のページ。ほかの利用者の報告と、期限の過ぎた報告は、根拠の無い報告と同じに見える（items は空、ids の分は missingIds） */
export function getEvidencePage(contextId: string, tenantId: string, options: { ids?: readonly string[]; cursor?: string; limit?: number; now?: number } = {}): EvidencePage {
  const now = options.now ?? Date.now();
  const limit = Math.min(Math.max(options.limit ?? 40, 1), 100);
  const live = isLiveContext(contextId, tenantId, now);
  const totalStored = live ? countContextEvidence(contextId) : 0;
  if (options.ids) {
    // limit 件ずつ ids の窓を進める。窓の中でこの報告に無い ID は missingIds で返す。
    const ids = [...new Set(options.ids)];
    const k = Bun.hash(ids.join('\n')).toString(36);
    const offset = options.cursor ? decodePageCursor(contextId, options.cursor, now, k) : 0;
    const batch = ids.slice(offset, offset + limit);
    const items = live ? detailsOf(contextId, batch) : [];
    const found = new Set(items.map((detail) => detail.evidenceId));
    const missingIds = batch.filter((id) => !found.has(id));
    return {
      contextId, items, totalStored,
      ...(missingIds.length > 0 ? { missingIds } : {}),
      ...(offset + limit < ids.length ? { nextCursor: encodePageCursor(contextId, offset + limit, now, k) } : {}),
    };
  }
  const offset = options.cursor ? decodePageCursor(contextId, options.cursor, now) : 0;
  const rows = live ? getDb().query<{ evidence_id: string }, [string, number, number]>('SELECT evidence_id FROM intel_context_evidence WHERE context_id = ? ORDER BY sort_key ASC, evidence_id ASC LIMIT ? OFFSET ?').all(contextId, limit + 1, offset) : [];
  const pageIds = rows.slice(0, limit).map((row) => row.evidence_id);
  const byId = new Map(detailsOf(contextId, pageIds).map((detail) => [detail.evidenceId, detail]));
  return {
    contextId,
    items: pageIds.flatMap((id) => { const detail = byId.get(id); return detail ? [detail] : []; }),
    totalStored,
    ...(rows.length > limit ? { nextCursor: encodePageCursor(contextId, offset + limit, now) } : {}),
  };
}

interface ContextChangeRow {
  id: string;
  context_id: string;
  observed_at: number;
  change_kind: string;
  evidence_id: string | null;
  summary_json: string | null;
}

export function getContextUpdates(contextId: string, cursor?: string): ContextUpdates {
  const since = cursor ? Date.parse(cursor) : 0;
  if (cursor && !Number.isFinite(since)) throw new RangeError('Invalid updates cursor');
  const rows = getDb().query<ContextChangeRow, [string, number]>('SELECT id, context_id, observed_at, change_kind, evidence_id, summary_json FROM intel_context_changes WHERE context_id = ? AND observed_at > ? ORDER BY observed_at ASC LIMIT 100').all(contextId, Number.isFinite(since) ? since : 0);
  const changes: ContextChange[] = rows.map((row) => ({
    id: row.id,
    contextId: row.context_id,
    observedAt: new Date(row.observed_at).toISOString(),
    changeKind: row.change_kind,
    ...(row.evidence_id ? { evidenceId: row.evidence_id } : {}),
    ...(row.summary_json ? { summary: JSON.parse(row.summary_json) } : {}),
  }));
  const last = changes.at(-1);
  return { contextId, changes, ...(last ? { nextCursor: last.observedAt } : {}) };
}

/** 熱榜スナップショット保持。問い合わせ時保存のため最新2件あれば足りる。7日で打ち切る。 */
const HOT_OBSERVATION_RETENTION = 7 * DAY;

export interface HotObservationInput {
  sourceId: string;
  topicId: string;
  regionId: string;
  observedAt: string | number;
  rank?: number | null;
  hot?: string;
  pinned?: boolean;
  title: string;
  url: string;
  upstreamUpdatedAt?: string | number;
}

export interface HotObservation {
  sourceId: string;
  topicId: string;
  regionId: string;
  observedAt: string;
  rank?: number;
  hot?: string;
  pinned: boolean;
  title: string;
  url: string;
  upstreamUpdatedAt?: string;
}

/** 熱榜の観測履歴を保存する。同一次元の再送は置換する。 */
export function saveHotObservations(inputs: readonly HotObservationInput[]): void {
  const db = getDb();
  const save = db.transaction(() => {
    for (const input of inputs) {
      const observedAt = epoch(input.observedAt);
      if (observedAt === null) throw new TypeError('Invalid observedAt: ' + String(input.observedAt));
      const upstream = input.upstreamUpdatedAt === undefined ? null : epoch(input.upstreamUpdatedAt);
      if (input.upstreamUpdatedAt !== undefined && upstream === null) throw new TypeError('Invalid upstreamUpdatedAt');
      db.query('INSERT INTO intel_hot_observations(source_id, topic_id, region_id, observed_at, rank, hot, pinned, title, url, upstream_updated_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(source_id, topic_id, observed_at) DO UPDATE SET region_id = excluded.region_id, rank = excluded.rank, hot = excluded.hot, pinned = excluded.pinned, title = excluded.title, url = excluded.url, upstream_updated_at = excluded.upstream_updated_at, expires_at = excluded.expires_at')
        .run(input.sourceId, input.topicId, input.regionId, observedAt, input.rank ?? null, input.hot ?? null, input.pinned ? 1 : 0, input.title, input.url, upstream, observedAt + HOT_OBSERVATION_RETENTION);
    }
  });
  save();
}

interface HotObservationRow {
  source_id: string;
  topic_id: string;
  region_id: string;
  observed_at: number;
  rank: number | null;
  hot: string | null;
  pinned: number;
  title: string;
  url: string;
  upstream_updated_at: number | null;
}

function toHotObservation(row: HotObservationRow): HotObservation {
  return {
    sourceId: row.source_id,
    topicId: row.topic_id,
    regionId: row.region_id,
    observedAt: new Date(row.observed_at).toISOString(),
    ...(row.rank !== null ? { rank: row.rank } : {}),
    ...(row.hot ? { hot: row.hot } : {}),
    pinned: row.pinned === 1,
    title: row.title,
    url: row.url,
    ...(row.upstream_updated_at !== null ? { upstreamUpdatedAt: new Date(row.upstream_updated_at).toISOString() } : {}),
  };
}

function hotSnapshotAt(sourceId: string, observedAt: number): HotObservation[] {
  const rows = getDb().query<HotObservationRow, [string, number]>('SELECT source_id, topic_id, region_id, observed_at, rank, hot, pinned, title, url, upstream_updated_at FROM intel_hot_observations WHERE source_id = ? AND observed_at = ? ORDER BY rank ASC, topic_id ASC').all(sourceId, observedAt);
  return rows.map(toHotObservation);
}

/** 最新と直前の観測スナップショットを返す。差分計算用。 */
export function latestHotSnapshots(sourceId: string): { latest: HotObservation[]; previous: HotObservation[] } {
  const stamps = getDb().query<{ observed_at: number }, [string]>('SELECT DISTINCT observed_at FROM intel_hot_observations WHERE source_id = ? ORDER BY observed_at DESC LIMIT 2').all(sourceId);
  const latest = stamps[0] ? hotSnapshotAt(sourceId, stamps[0].observed_at) : [];
  const previous = stamps[1] ? hotSnapshotAt(sourceId, stamps[1].observed_at) : [];
  return { latest, previous };
}

/**
 * 期限切れの熱榜観測と、出どころごとに新しい 2 回より前の観測を削除する。消した行数を返す。
 * 問い合わせのたびに 1 回分を保存するので、期限（7 日）だけでは、その間に問い合わせの回数だけ増える。読むのは新しい 2 回だけ
 */
export function pruneHotObservations(now = Date.now()): number {
  const db = getDb();
  let removed = Number(db.query('DELETE FROM intel_hot_observations WHERE expires_at < ?').run(now).changes ?? 0);
  for (const { source_id } of db.query<{ source_id: string }, []>('SELECT DISTINCT source_id FROM intel_hot_observations').all()) {
    const second = db.query<{ observed_at: number }, [string]>('SELECT DISTINCT observed_at FROM intel_hot_observations WHERE source_id = ? ORDER BY observed_at DESC LIMIT 1 OFFSET 1').get(source_id);
    if (second) removed += Number(db.query('DELETE FROM intel_hot_observations WHERE source_id = ? AND observed_at < ?').run(source_id, second.observed_at).changes ?? 0);
  }
  return removed;
}
