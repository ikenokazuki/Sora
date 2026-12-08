import { promises as dnsPromises } from 'dns';
import { BlockedDestinationError } from '../errors.js';
import { envBool } from '../config.js';
import { trimMap } from '../security/bounded_map.js';
import { limits } from '../security/limits.js';
import { incrementSecurityCounter } from '../security/metrics.js';
import type { DenyReason } from './egress_gateway.js';
import { isBlockedHostname, isPrivateIp } from './ip_policy.js';

/**
 * URL の事前検査（取得の前に、内部・遮断する宛先を断る検査）が断った理由。出口のゲートウェイの `DenyReason` の部分集合で、
 * 同じ名前を使う: ゲートウェイは `sora_egress_denied_<理由>_total`、事前検査は `sora_precheck_denied_<理由>_total`
 */
export type PrecheckReason = Extract<DenyReason, 'private_ip' | 'blocked_host' | 'dns'>;

/** 内部・遮断する宛先の理由。IP が先、次に名前（ゲートウェイと同じ見分け方）。通す宛先は undefined */
export function hostDenyReason(host: string): 'private_ip' | 'blocked_host' | undefined {
  if (isPrivateIp(host)) return 'private_ip';
  return isBlockedHostname(host) ? 'blocked_host' : undefined;
}

/** 事前検査が断った回数を数える（断った 1 回につき 1 つ） */
export function countPrecheckDenied(reason: PrecheckReason): void {
  incrementSecurityCounter(`sora_precheck_denied_${reason}_total`);
}

/** 内部・遮断する宛先なら、断った回数を数えて true。通す宛先は false（数えない） */
export function deniesHost(host: string): boolean {
  const reason = hostDenyReason(host);
  if (reason) countPrecheckDenied(reason);
  return reason !== undefined;
}

const dnsValidationCache = new Map<string, { addresses: string[]; expiresAt: number }>();
const DNS_CACHE_TTL_MS = 60_000;

/**
 * DNS の検証結果を覚える。別々のホストが来るたびに増えるので、上限（hostMapMaxEntries）で押さえる（設計 6。穴 24）。
 * 超えたら、期限（60 秒）を過ぎた項目を先に、次に入れた順に古い方から外す（外れたホストは、次に来たとき、名前を引き直すだけ）。
 * 書き直す項目は、入れた順の最後に動かす
 */
export function rememberDnsValidation(host: string, addresses: string[], now: number, maxHosts: number = limits().hostMapMaxEntries): void {
  dnsValidationCache.delete(host);
  dnsValidationCache.set(host, { addresses, expiresAt: now + DNS_CACHE_TTL_MS });
  trimMap(dnsValidationCache, maxHosts, (entry) => entry.expiresAt <= now);
}

/** 覚えている検証結果の数（テストと確認用） */
export function dnsValidationCacheSize(): number {
  return dnsValidationCache.size;
}

/** 覚えている検証結果を空にする（テスト用） */
export function clearDnsValidationCache(): void {
  dnsValidationCache.clear();
}

/** host の検証結果を、期限の内で覚えているか（ブラウザの副要求の検査が、名前を引き直さずに通すため） */
export function dnsValidated(host: string, now: number): boolean {
  const cached = dnsValidationCache.get(host);
  return cached !== undefined && cached.expiresAt > now;
}

/**
 * DNS 解決後の実 IP アドレスを検証（DNS Rebinding 攻撃対策＋インメモリキャッシュ）。
 * 名前を解決できないとき（失敗か、答えが空）は、これまでどおり、空を返して通す（接続のときの解決に任せる）。failClosed: true なら、遮断する。
 * Sora の手元で名前を引いて接続するとき（プロキシもゲートウェイも通さないとき）は、true にする。攻撃者が、自分の DNS で、検査のときだけ失敗させ、
 * 接続のときに内部の IP を答えると、検査を抜けられるため。名前を相手（運用者のプロキシ・出口のゲートウェイ）が解決するときは、手元の DNS が失敗するのは普通なので、通す。
 */
export async function validateHostIpDns(hostname: string, options: { failClosed?: boolean } = {}): Promise<string[]> {
  if (envBool('SORA_FETCH_ALLOW_PRIVATE_NETWORK')) return [];

  const cleanHost = hostname.toLowerCase().trim().replace(/^\[|\]$/g, '');
  if (deniesHost(cleanHost)) {
    throw new BlockedDestinationError(`プライベートネットワークまたは安全でないホストへのアクセスは遮断されています: ${hostname}`);
  }

  const now = Date.now();
  const cached = dnsValidationCache.get(cleanHost);
  if (cached && cached.expiresAt > now) {
    return cached.addresses;
  }

  const addresses = await dnsPromises.lookup(cleanHost, { all: true }).catch(() => []);
  if (addresses.length === 0) {
    if (options.failClosed) {
      countPrecheckDenied('dns');
      throw new BlockedDestinationError(`名前を解決できないため、宛先の IP を確かめられず、遮断されました: ${hostname}`);
    }
    return [];
  }
  for (const addr of addresses) {
    if (deniesHost(addr.address)) {
      // 解決した IP は、呼び出し側に返さない（Sora を使って、内部の名前を引けないように）。運用者が見られるよう、サーバーのログにだけ書く
      console.warn(`[Sora] 内部の IP に解決された宛先を遮断しました: ${hostname} -> ${addr.address}`);
      throw new BlockedDestinationError(`DNS Rebinding 攻撃（プライベート IP への解決）が検知されたため遮断されました: ${hostname}`);
    }
  }
  const result = addresses.map((a) => a.address);
  rememberDnsValidation(cleanHost, result, now);
  return result;
}
