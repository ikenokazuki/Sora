/**
 * Chromium の起動の計画: root の Sora 本体から、別の uid に落として起動するか、Chromium 自身のサンドボックスを使うか。
 *
 * - 落とす: root のまま Chromium を動かすと、サンドボックスを使えず（--no-sandbox が要る）、ページの renderer が破られたとき、
 *   同じ uid の運用者の秘密（プロセスの環境・DB）に届く。そこで、起動用バイナリ（native/chromium-launcher）で、既定の uid 65532
 *   （distroless の nonroot）に落としてから Chromium を exec する。
 * - サンドボックス: 非 root なら、Chromium は自身のサンドボックスを使える。ただし、Docker の既定の seccomp などでは、ユーザー名前空間を
 *   作れず、起動に失敗する。auto（既定）は、試して、起動できなければ --no-sandbox に戻す。
 *
 * 設計: docs/superpowers/specs/2026-11-12-isolation-design.md（設計 2）
 */
import { chmodSync, chownSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envRaw, type Env } from './config.js';
import { withoutProxyCredentials } from './net/proxy_config.js';

/** 落とし先の既定の uid・gid。distroless の `nonroot` */
export const DEFAULT_BROWSER_UID = 65532;
/** 起動用バイナリの場所（Containerfile で置く） */
export const DEFAULT_LAUNCHER = '/usr/local/bin/sora-chromium-launch';

/** try = 試して、起動できなければ --no-sandbox に戻す。require = 起動できなければ失敗させる。none = --no-sandbox */
export type SandboxPolicy = 'try' | 'require' | 'none';

export interface LaunchPlan {
  /** 落とすときの uid・gid と起動用バイナリ。null なら、Sora と同じ uid で起動する */
  drop: { uid: number; gid: number; launcher: string } | null;
  sandbox: SandboxPolicy;
}

/** 4294967295 は、uid_t の -1（変更しない）の意味なので使えない */
export const MAX_UID = 4_294_967_294;

/** explicit = 数を明示した（auto・不正な値は、false） */
function parseUid(raw: string | undefined, warnings: string[]): { uid: number; explicit: boolean } | 'off' {
  const text = raw?.trim().toLowerCase();
  if (!text || text === 'auto') return { uid: DEFAULT_BROWSER_UID, explicit: false };
  if (text === 'off') return 'off';
  if (/^\d+$/.test(text)) {
    const uid = Number(text);
    if (uid >= 1 && uid <= MAX_UID) return { uid, explicit: true };
  }
  warnings.push(`SORA_BROWSER_UID=${JSON.stringify(raw)} は、1 以上の整数・auto・off のどれでもないので、auto（${DEFAULT_BROWSER_UID}）として扱う`);
  return { uid: DEFAULT_BROWSER_UID, explicit: false };
}

/**
 * Chromium が使う uid の範囲（SORA_BROWSER_UID の基準から、プロセスの数ぶん。両端を含む）。落とさない（off）なら null。
 * PDF の解析の別プロセスの uid（pdf_uid.ts）が、これと重ならないかを調べるのに使う。
 */
export function browserUidRange(env: Env, processMax: number): { first: number; last: number } | null {
  const uid = parseUid(envRaw('SORA_BROWSER_UID', env), []);
  return uid === 'off' ? null : { first: uid.uid, last: uid.uid + Math.max(processMax, 1) - 1 };
}

/**
 * uid を落とすのに要る capability: プロファイルを渡す chown、Chromium の終了後に、別 uid 所有の 0700 のプロファイルを消す DAC_OVERRIDE、
 * 別 uid の Chromium に信号を送る KILL（無いと、puppeteer の後始末の process.kill が EPERM になり、プロセスが異常終了する）、
 * 起動用バイナリの setgroups・setgid・setuid。Docker の既定にはあるが、--cap-drop=ALL では無い。
 */
const DROP_CAPABILITIES = [
  ['CAP_CHOWN', 0],
  ['CAP_DAC_OVERRIDE', 1],
  ['CAP_KILL', 5],
  ['CAP_SETGID', 6],
  ['CAP_SETUID', 7],
] as const;

/**
 * /proc/self/status の CapEff（いまの実効 capability）から、uid を落とすのに足りない capability を返す。
 * 読めなければ（Linux 以外など）、足りているとみなす: 試して、失敗すれば、起動のエラーになる。
 */
export function missingDropCapabilities(procStatus: string | undefined): string[] {
  const hex = procStatus?.match(/^CapEff:\s*([0-9a-fA-F]+)\s*$/m)?.[1];
  if (!hex) return [];
  const effective = BigInt(`0x${hex}`);
  return DROP_CAPABILITIES.filter(([, bit]) => ((effective >> BigInt(bit)) & 1n) === 0n).map(([name]) => name);
}

function parseSandbox(raw: string | undefined, nodeEnv: string | undefined, warnings: string[]): 'auto' | 'on' | 'off' {
  const text = raw?.trim().toLowerCase();
  // テストの既定は、サンドボックスなし（全テストの挙動を変えない）。明示すれば、テストでも試せる
  if (!text) return nodeEnv === 'test' ? 'off' : 'auto';
  if (text === 'auto' || text === 'on' || text === 'off') return text;
  warnings.push(`SORA_BROWSER_SANDBOX=${JSON.stringify(raw)} は、auto・on・off のどれでもないので、auto として扱う`);
  return 'auto';
}

/**
 * 起動の計画を決める。
 * - SORA_BROWSER_UID: auto（既定: 65532）・off・数。root で、起動用バイナリがあるときだけ、落とす。
 *   落とすのに要る capability が足りなければ（--cap-drop=ALL）、auto は、警告して、落とさずに従来どおり起動する（既定の挙動を壊さない）。数を明示したときは、失敗させる
 * - SORA_BROWSER_SANDBOX: auto（既定）・on・off。root のまま（落とせない）の Chromium は、サンドボックスを使えない
 */
export function planBrowserLaunch(options: {
  /** 読む環境（テスト用。省略すると、プロセスの環境） */
  env?: Env;
  /** Sora 本体の uid。分からなければ undefined */
  currentUid: number | undefined;
  launcherExists: boolean;
  nodeEnv: string | undefined;
  launcher?: string;
  /** uid を落とすのに足りない capability（missingDropCapabilities）。既定は、足りている */
  missingCapabilities?: readonly string[];
  /** tenant ごとのブラウザの番号（browser_slots.ts）。落とす uid は、基準の uid + この番号（別の tenant のプロセスが、同じ uid にならない）。省略は 0 */
  slot?: number;
}): { plan: LaunchPlan; warnings: string[] } {
  const warnings: string[] = [];
  const uid = parseUid(envRaw('SORA_BROWSER_UID', options.env), warnings);
  const mode = parseSandbox(envRaw('SORA_BROWSER_SANDBOX', options.env), options.nodeEnv, warnings);
  const isRoot = options.currentUid === 0;
  const wantsDrop = isRoot && uid !== 'off' && options.launcherExists;
  const missing = wantsDrop ? (options.missingCapabilities ?? []) : [];
  if (uid !== 'off' && missing.length > 0) {
    const list = missing.join(', ');
    if (uid.explicit) {
      throw new Error(`SORA_BROWSER_UID=${uid.uid} を指定したが、uid を落とすのに要る capability が足りない（${list}）。コンテナに足すか（--cap-add）、SORA_BROWSER_UID=auto・off にする`);
    }
    warnings.push(
      `Chromium を別の uid に落とせない: capability が足りない（${list}。--cap-drop=ALL など）。Sora と同じ uid（root）で起動する。落とすには、${missing.map((name) => `--cap-add=${name.slice(4)}`).join(' ')} を足す。落とさないなら、SORA_BROWSER_UID=off で、この警告を消せる`,
    );
  }
  const baseUid = uid === 'off' ? 0 : uid.uid;
  const dropUid = baseUid + (options.slot ?? 0);
  if (wantsDrop && missing.length === 0 && dropUid > MAX_UID) {
    throw new Error(`SORA_BROWSER_UID=${baseUid} に、tenant ごとのブラウザの番号（${options.slot}）を足した uid（${dropUid}）が、uid の最大（${MAX_UID}）を超える。SORA_BROWSER_UID を小さくする`);
  }
  const drop = wantsDrop && missing.length === 0 ? { uid: dropUid, gid: dropUid, launcher: options.launcher ?? DEFAULT_LAUNCHER } : null;
  const canUseSandbox = !isRoot || drop !== null;

  let sandbox: SandboxPolicy;
  if (mode === 'off') sandbox = 'none';
  else if (mode === 'on') {
    if (!canUseSandbox) {
      throw new Error('SORA_BROWSER_SANDBOX=on だが、Chromium を root のまま起動する（起動用バイナリがない、SORA_BROWSER_UID=off、または uid を落とす capability が足りない）ので、サンドボックスを有効にできない');
    }
    sandbox = 'require';
  } else sandbox = canUseSandbox ? 'try' : 'none';
  return { plan: { drop, sandbox }, warnings };
}

/**
 * strict の起動のとき、tenant ごとの Chromium を別の uid に落とせない理由（設計 2。段階 8）。落とせるなら空。
 * 入力は planBrowserLaunch と同じ。理由ごとに 1 つずつ返す（root でなければ、バイナリ・capability は重ねない。root にすれば、そのとき分かる）。
 * SORA_BROWSER_UID=off は、設定の検査（security/strict_config.ts）が言うので、ここでは扱わない。
 */
export function strictLaunchProblems(options: {
  /** 読む環境。必須（呼ぶ側が渡す。browser_engine.ts の strictBrowserLaunchProblems が、プロセスの環境を既定にする） */
  env: Env;
  currentUid: number | undefined;
  launcherExists: boolean;
  nodeEnv: string | undefined;
  missingCapabilities?: readonly string[];
  /** 同時に持てるプロセスの数（番号 0〜processMax-1） */
  processMax: number;
}): string[] {
  const strict = (need: string) => `SORA_ISOLATION=strict では、${need}`;
  if (options.currentUid !== 0) {
    const who = options.currentUid === undefined ? '不明' : `uid ${options.currentUid}`;
    return [
      strict(
        `Sora を root で起動する必要があります（いまは ${who}）。tenant ごとの Chromium を、別の uid に落として動かすためです。コンテナの user:・runAsUser・USER で root 以外を指定していないか確かめてください（公開イメージの既定は root で、Chromium だけが別の uid に落ちます）`,
      ),
    ];
  }
  const problems: string[] = [];
  if (!options.launcherExists) {
    problems.push(
      strict(`Chromium を別の uid に落とす起動用バイナリ（${DEFAULT_LAUNCHER}）がありません。公開イメージには入っています。自分でイメージを作るなら、Containerfile の chromium-launcher の段階で作るファイルを、この場所に置いてください`),
    );
  }
  const missing = options.missingCapabilities ?? [];
  if (missing.length > 0) {
    problems.push(
      strict(
        `Chromium を別の uid に落とすのに要る capability が足りません（${missing.join(', ')}）。${missing.map((name) => `--cap-add=${name.slice(4)}`).join(' ')} を足してください（--cap-drop=ALL の運用は、CHOWN・DAC_OVERRIDE・KILL・SETGID・SETUID の 5 つを足します）`,
      ),
    );
  }
  if (problems.length === 0) {
    try {
      // いちばん大きい番号の uid が、uid の最大を超えないか（番号が増えるほど、基準の uid に足される）。サンドボックスの設定は外して計画を組む:
      // SORA_BROWSER_UID=off のとき、on の計画は「root のまま起動するので、サンドボックスを有効にできない」と投げるが、それは設定の検査が言うこと（同じ原因を 2 回言わない）
      planBrowserLaunch({ ...options, env: { ...options.env, SORA_BROWSER_SANDBOX: 'off' }, slot: Math.max(options.processMax - 1, 0) });
    } catch (error) {
      problems.push(strict(error instanceof Error ? error.message : String(error)));
    }
  }
  return problems;
}

/**
 * Chromium の、プロキシまわりの起動引数。
 * ゲートウェイを使うときは、すべての通信をゲートウェイに通す（--proxy-server。ループバックも、--proxy-bypass-list=<-loopback> で通す）。
 * ブラウザ自身の名前解決は、ゲートウェイ以外を全部失敗させ（直接の接続の抜け道を塞ぐ）、UDP（QUIC）の直接の通信も止める。
 * 運用者のプロキシと NO_PROXY は、ゲートウェイの上流の設定として使うので、ブラウザには渡さない。
 * 使わないときは、運用者のプロキシ（資格情報は外す。withoutProxyCredentials）と NO_PROXY を渡す。資格情報の要るプロキシには、ゲートウェイを使う（起動時に警告する）。
 */
export function browserProxyArgs(options: { gateway?: { host: string; url: string }; proxy?: string; bypass?: string }): string[] {
  if (options.gateway) {
    return [
      `--proxy-server=${options.gateway.url}`,
      '--proxy-bypass-list=<-loopback>',
      `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE ${options.gateway.host}`,
      '--disable-quic',
    ];
  }
  if (!options.proxy) return [];
  return [`--proxy-server=${withoutProxyCredentials(options.proxy)}`, ...(options.bypass ? [`--proxy-bypass-list=${options.bypass}`] : [])];
}

/** サンドボックスを有効にするために、起動の引数から --no-sandbox と --disable-setuid-sandbox を外す（元の配列は書き換えない）。 */
export function withoutNoSandbox(args: readonly string[]): string[] {
  return args.filter((arg) => arg !== '--no-sandbox' && arg !== '--disable-setuid-sandbox');
}

export function removeProfileDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // 後始末の失敗で、呼び出し側を止めない
  }
}

export interface ProfileDirDeps {
  mkdtemp(prefix: string): string;
  chown(path: string, uid: number, gid: number): void;
  chmod(path: string, mode: number): void;
  remove?(path: string): void;
}

const realProfileDirDeps: ProfileDirDeps = { mkdtemp: mkdtempSync, chown: chownSync, chmod: chmodSync };

/**
 * 別 uid の Chromium が書ける、プロファイルのディレクトリを作る（その uid だけが読み書きできる 0700）。
 * puppeteer は、userDataDir を渡さないと、起動した側（root）の所有で作るので、落とした Chromium は書けない。
 */
export function createProfileDir(owner: { uid: number; gid: number }, deps: ProfileDirDeps = realProfileDirDeps): string {
  const dir = deps.mkdtemp(join(tmpdir(), 'sora-chromium-'));
  try {
    // 先に 0700 にする: chown のあとは所有者でなくなるので、chmod に CAP_FOWNER が要る（--cap-drop=ALL では無い）
    deps.chmod(dir, 0o700);
    deps.chown(dir, owner.uid, owner.gid);
  } catch (error) {
    (deps.remove ?? removeProfileDir)(dir);
    throw error;
  }
  return dir;
}

/**
 * サンドボックスを試して、起動できなければ戻す。試した結果は、このインスタンス（プロセス）で 1 回だけ決める
 * （毎回試すと、使えない環境で、起動のたびに 1 回余計に失敗する）。サンドボックスで起動できたあとの失敗は、戻さずに投げる（一時的な失敗かもしれない）。
 */
export class SandboxFallback {
  private decision: boolean | undefined;
  private used: boolean | undefined;

  /** 直近に起動したときの状態。起動する前は unknown */
  status(): 'on' | 'off' | 'unknown' {
    return this.used === undefined ? 'unknown' : this.used ? 'on' : 'off';
  }

  async launch<T>(policy: SandboxPolicy, launch: (sandbox: boolean) => Promise<T>, warn: (message: string) => void): Promise<T> {
    const run = async (sandbox: boolean): Promise<T> => {
      const result = await launch(sandbox);
      this.used = sandbox;
      return result;
    };
    if (policy === 'none') return run(false);
    if (policy === 'require') {
      try {
        return await run(true);
      } catch (error) {
        // 起動の失敗の文（Target closed など）だけでは、サンドボックスのせいだと分からない
        throw new Error(`SORA_BROWSER_SANDBOX=on だが、サンドボックスを有効にして Chromium を起動できなかった（ユーザー名前空間を作れない環境では、auto にするか、docs/reference.md 4.5 の seccomp プロファイル deploy/seccomp-sora.json を渡す。AppArmor は unconfined にしない）:${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    }
    if (this.decision !== undefined) return run(this.decision);
    try {
      const result = await run(true);
      this.decision = true;
      return result;
    } catch (error) {
      // なしでも起動できなかったら、サンドボックスのせいではない（一時的な失敗かもしれない）ので、決めずに投げる。次の起動で、もう一度サンドボックスから試す
      const result = await run(false);
      this.decision = false;
      warn(`Chromium のサンドボックスを有効にして起動できなかったので、サンドボックスなし（--no-sandbox）で起動する（ユーザー名前空間を作れない環境。Docker の既定の seccomp なら、docs/reference.md 4.5 の deploy/seccomp-sora.json を --security-opt seccomp= で渡すと、使える）: ${error instanceof Error ? error.message : String(error)}`);
      return result;
    }
  }
}
