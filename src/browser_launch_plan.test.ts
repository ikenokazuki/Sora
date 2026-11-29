import { describe, expect, test } from 'bun:test';
import {
  browserUidRange,
  DEFAULT_BROWSER_UID,
  DEFAULT_LAUNCHER,
  browserProxyArgs,
  createProfileDir,
  missingDropCapabilities,
  planBrowserLaunch,
  removeProfileDir,
  SandboxFallback,
  withoutNoSandbox,
} from './browser_launch_plan.js';

const base = { env: {}, currentUid: 0 as number | undefined, launcherExists: true, nodeEnv: 'production' as string | undefined };

describe('planBrowserLaunch（別 uid で起動するか・サンドボックスを使うか）', () => {
  test('root で、起動用バイナリがあれば、既定の uid（65532）に落として起動し、サンドボックスは試す', () => {
    const { plan, warnings } = planBrowserLaunch(base);
    expect(plan).toEqual({ drop: { uid: DEFAULT_BROWSER_UID, gid: DEFAULT_BROWSER_UID, launcher: DEFAULT_LAUNCHER }, sandbox: 'try' });
    expect(DEFAULT_BROWSER_UID).toBe(65532);
    expect(warnings).toEqual([]);
  });

  test('root で、起動用バイナリがなければ、落とせない。root の Chromium はサンドボックスを使えないので、従来どおり（--no-sandbox）', () => {
    expect(planBrowserLaunch({ ...base, launcherExists: false }).plan).toEqual({ drop: null, sandbox: 'none' });
  });

  test('SORA_BROWSER_UID=off（大文字小文字・前後の空白は問わない）で、落とさない（従来どおり root・--no-sandbox）', () => {
    expect(planBrowserLaunch({ ...base, env: { SORA_BROWSER_UID: ' OFF ' } }).plan).toEqual({ drop: null, sandbox: 'none' });
  });

  test('SORA_BROWSER_UID に数を入れると、その uid・gid に落とす', () => {
    expect(planBrowserLaunch({ ...base, env: { SORA_BROWSER_UID: '10001' } }).plan.drop).toEqual({ uid: 10001, gid: 10001, launcher: DEFAULT_LAUNCHER });
  });

  test('不正な SORA_BROWSER_UID（数でない・0・負・大きすぎる）は、既定に戻して警告する', () => {
    for (const bad of ['abc', '0', '-5', '4294967295', '1.5', '65532x']) {
      const { plan, warnings } = planBrowserLaunch({ ...base, env: { SORA_BROWSER_UID: bad } });
      expect(plan.drop?.uid, bad).toBe(DEFAULT_BROWSER_UID);
      expect(warnings.join('\n'), bad).toContain('SORA_BROWSER_UID');
    }
  });

  test('root でなければ、落とさず、サンドボックスを試す', () => {
    expect(planBrowserLaunch({ ...base, currentUid: 1000 }).plan).toEqual({ drop: null, sandbox: 'try' });
    expect(planBrowserLaunch({ ...base, currentUid: 1000, launcherExists: false }).plan).toEqual({ drop: null, sandbox: 'try' });
  });

  test('uid が分からない環境（Windows など）は、落とさず、サンドボックスを試す', () => {
    expect(planBrowserLaunch({ ...base, currentUid: undefined }).plan).toEqual({ drop: null, sandbox: 'try' });
  });

  test('SORA_BROWSER_SANDBOX=off で、サンドボックスを使わない（落とす設定はそのまま）', () => {
    expect(planBrowserLaunch({ ...base, env: { SORA_BROWSER_SANDBOX: 'off' } }).plan).toEqual({
      drop: { uid: 65532, gid: 65532, launcher: DEFAULT_LAUNCHER },
      sandbox: 'none',
    });
  });

  test('SORA_BROWSER_SANDBOX=on は、使えなければ起動を失敗させる。root のまま（落とせない）なら、有効にできないので、計画の時点で例外', () => {
    expect(planBrowserLaunch({ ...base, env: { SORA_BROWSER_SANDBOX: 'on' } }).plan.sandbox).toBe('require');
    expect(planBrowserLaunch({ ...base, currentUid: 1000, env: { SORA_BROWSER_SANDBOX: 'on' } }).plan.sandbox).toBe('require');
    expect(() => planBrowserLaunch({ ...base, launcherExists: false, env: { SORA_BROWSER_SANDBOX: 'on' } })).toThrow('SORA_BROWSER_SANDBOX=on');
    expect(() => planBrowserLaunch({ ...base, env: { SORA_BROWSER_SANDBOX: 'on', SORA_BROWSER_UID: 'off' } })).toThrow('SORA_BROWSER_SANDBOX=on');
  });

  test('SORA_BROWSER_SANDBOX の不正な値は、auto として警告する。未設定は auto', () => {
    const { plan, warnings } = planBrowserLaunch({ ...base, env: { SORA_BROWSER_SANDBOX: 'maybe' } });
    expect(plan.sandbox).toBe('try');
    expect(warnings.join('\n')).toContain('SORA_BROWSER_SANDBOX');
    expect(planBrowserLaunch({ ...base, env: { SORA_BROWSER_SANDBOX: 'auto' } }).plan.sandbox).toBe('try');
  });

  test('テスト（NODE_ENV=test）の既定はサンドボックスなし（全テストの挙動を変えない）。明示すれば、テストでも試せる', () => {
    expect(planBrowserLaunch({ ...base, nodeEnv: 'test', currentUid: 1000 }).plan.sandbox).toBe('none');
    expect(planBrowserLaunch({ ...base, nodeEnv: 'test', currentUid: 1000, env: { SORA_BROWSER_SANDBOX: 'auto' } }).plan.sandbox).toBe('try');
  });

  test('root でも、uid を落とすのに要る capability（CHOWN・DAC_OVERRIDE・KILL・SETGID・SETUID）が足りなければ（--cap-drop=ALL）、既定（auto）は、落とさず、警告して、従来どおり起動する', () => {
    const { plan, warnings } = planBrowserLaunch({ ...base, missingCapabilities: ['CAP_CHOWN', 'CAP_SETUID'] });
    expect(plan).toEqual({ drop: null, sandbox: 'none' });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('CAP_CHOWN, CAP_SETUID');
    expect(warnings[0]).toContain('--cap-add=CHOWN --cap-add=SETUID');
    expect(warnings[0]).toContain('SORA_BROWSER_UID=off');
  });

  test('capability が足りなくても、落とす気がない（SORA_BROWSER_UID=off・root でない・起動用バイナリがない）なら、警告しない', () => {
    const missingCapabilities = ['CAP_SETUID'];
    expect(planBrowserLaunch({ ...base, env: { SORA_BROWSER_UID: 'off' }, missingCapabilities }).warnings).toEqual([]);
    expect(planBrowserLaunch({ ...base, currentUid: 1000, missingCapabilities })).toEqual({ plan: { drop: null, sandbox: 'try' }, warnings: [] });
    expect(planBrowserLaunch({ ...base, launcherExists: false, missingCapabilities }).warnings).toEqual([]);
  });

  test('SORA_BROWSER_UID に数を明示したのに、capability が足りなければ、起動を失敗させる（明示した設定を、黙って捨てない）', () => {
    expect(() => planBrowserLaunch({ ...base, env: { SORA_BROWSER_UID: '10001' }, missingCapabilities: ['CAP_CHOWN', 'CAP_SETGID'] })).toThrow('CAP_CHOWN, CAP_SETGID');
  });

  test('capability が足りず、root のまま起動するなら、SORA_BROWSER_SANDBOX=on は、有効にできないので、計画の時点で例外', () => {
    expect(() => planBrowserLaunch({ ...base, env: { SORA_BROWSER_SANDBOX: 'on' }, missingCapabilities: ['CAP_SETUID'] })).toThrow('capability');
  });
});

describe('planBrowserLaunch: tenant ごとのブラウザの番号（slot）は、uid を 1 つずつずらす（別の tenant のプロセスが、同じ uid にならない）', () => {
  test('slot なしは、これまでどおり、基準の uid', () => {
    expect(planBrowserLaunch(base).plan.drop).toMatchObject({ uid: 65532, gid: 65532 });
  });

  test('slot n は、基準の uid + n（uid・gid とも）。既定の基準は 65532', () => {
    for (const slot of [0, 1, 3]) {
      expect(planBrowserLaunch({ ...base, slot }).plan.drop, String(slot)).toMatchObject({ uid: 65532 + slot, gid: 65532 + slot, launcher: DEFAULT_LAUNCHER });
    }
  });

  test('SORA_BROWSER_UID に数を明示したときは、その数が基準', () => {
    expect(planBrowserLaunch({ ...base, env: { SORA_BROWSER_UID: '10001' }, slot: 2 }).plan.drop).toMatchObject({ uid: 10003, gid: 10003 });
  });

  test('SORA_BROWSER_UID=off なら、slot があっても、落とさない', () => {
    expect(planBrowserLaunch({ ...base, env: { SORA_BROWSER_UID: 'off' }, slot: 2 }).plan.drop).toBeNull();
  });

  test('root でない・起動用バイナリが無いなら、slot があっても、落とさない', () => {
    expect(planBrowserLaunch({ ...base, currentUid: 1000, slot: 1 }).plan.drop).toBeNull();
    expect(planBrowserLaunch({ ...base, launcherExists: false, slot: 1 }).plan.drop).toBeNull();
  });

  test('基準 + slot が uid の最大（4294967294）を超えるなら、起動を失敗させる（uid_t の -1 に化けない）', () => {
    expect(() => planBrowserLaunch({ ...base, env: { SORA_BROWSER_UID: '4294967294' }, slot: 1 })).toThrow('SORA_BROWSER_UID');
    expect(planBrowserLaunch({ ...base, env: { SORA_BROWSER_UID: '4294967294' }, slot: 0 }).plan.drop?.uid).toBe(4294967294);
  });

  test('capability が足りないとき（auto）は、slot があっても、落とさず警告する', () => {
    const { plan, warnings } = planBrowserLaunch({ ...base, slot: 1, missingCapabilities: ['CAP_SETUID'] });
    expect(plan.drop).toBeNull();
    expect(warnings.join('\n')).toContain('CAP_SETUID');
  });
});

describe('browserUidRange（Chromium が使う uid の範囲。PDF の解析の uid と重ならないかの検査に使う）', () => {
  test('既定は 65532 から、プロセスの数ぶん（両端を含む）', () => {
    expect(browserUidRange({}, 4)).toEqual({ first: 65532, last: 65535 });
    expect(browserUidRange({ SORA_BROWSER_UID: 'auto' }, 1)).toEqual({ first: 65532, last: 65532 });
  });

  test('SORA_BROWSER_UID の数が基準になる', () => {
    expect(browserUidRange({ SORA_BROWSER_UID: '10001' }, 3)).toEqual({ first: 10001, last: 10003 });
  });

  test('off（落とさない）は null。不正な値は、既定と同じ', () => {
    expect(browserUidRange({ SORA_BROWSER_UID: ' OFF ' }, 4)).toBeNull();
    expect(browserUidRange({ SORA_BROWSER_UID: 'abc' }, 2)).toEqual({ first: 65532, last: 65533 });
  });

  test('数が 1 未満でも、少なくとも 1 つ分', () => {
    expect(browserUidRange({}, 0)).toEqual({ first: 65532, last: 65532 });
  });
});

describe('missingDropCapabilities（/proc/self/status の CapEff から、uid を落とすのに足りない capability）', () => {
  const status = (capEff: string) => `Name:\tbun\nCapInh:\t0000000000000000\nCapPrm:\t${capEff}\nCapEff:\t${capEff}\nCapBnd:\t${capEff}\n`;

  test('Docker の既定の capability（a80425fb）には、5 つとも入っている', () => {
    expect(missingDropCapabilities(status('00000000a80425fb'))).toEqual([]);
    expect(missingDropCapabilities(status('000001ffffffffff'))).toEqual([]);
    expect(missingDropCapabilities(status('00000000000000e3'))).toEqual([]);
  });

  test('--cap-drop=ALL（0）では 5 つとも足りない。1 つだけ足りないときは、その 1 つ', () => {
    expect(missingDropCapabilities(status('0000000000000000'))).toEqual(['CAP_CHOWN', 'CAP_DAC_OVERRIDE', 'CAP_KILL', 'CAP_SETGID', 'CAP_SETUID']);
    expect(missingDropCapabilities(status('00000000000000e2'))).toEqual(['CAP_CHOWN']);
    expect(missingDropCapabilities(status('00000000000000e1'))).toEqual(['CAP_DAC_OVERRIDE']);
    expect(missingDropCapabilities(status('00000000000000c3'))).toEqual(['CAP_KILL']);
    expect(missingDropCapabilities(status('00000000000000a3'))).toEqual(['CAP_SETGID']);
    expect(missingDropCapabilities(status('0000000000000063'))).toEqual(['CAP_SETUID']);
  });

  test('読めない・CapEff の行がなければ、足りているとみなす（試して、失敗すれば、起動のエラーになる）', () => {
    expect(missingDropCapabilities(undefined)).toEqual([]);
    expect(missingDropCapabilities('Name:\tbun\n')).toEqual([]);
  });
});

describe('withoutNoSandbox', () => {
  test('--no-sandbox と --disable-setuid-sandbox だけを外す。元の配列は書き換えない', () => {
    const args = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--window-size=1920,1080'];
    expect(withoutNoSandbox(args)).toEqual(['--disable-dev-shm-usage', '--window-size=1920,1080']);
    expect(args).toHaveLength(4);
  });
});

describe('プロファイルのディレクトリ（別 uid の Chromium が書ける場所）', () => {
  test('一時ディレクトリを作り、自分の所有のうちに 0700 にしてから、落とし先の uid・gid に chown する（chown のあとの chmod は、所有者でなくなるので CAP_FOWNER が要る）', () => {
    const calls: string[] = [];
    const dir = createProfileDir(
      { uid: 65532, gid: 65532 },
      {
        mkdtemp: (prefix) => {
          calls.push(`mkdtemp ${prefix}`);
          return `${prefix}ABC123`;
        },
        chown: (path, uid, gid) => calls.push(`chown ${path} ${uid}:${gid}`),
        chmod: (path, mode) => calls.push(`chmod ${path} ${mode.toString(8)}`),
      },
    );
    expect(dir).toMatch(/sora-chromium-ABC123$/);
    expect(calls).toEqual([expect.stringMatching(/^mkdtemp .*sora-chromium-$/), `chmod ${dir} 700`, `chown ${dir} 65532:65532`]);
  });

  test('chown が失敗したら、作ったディレクトリを消して、例外を投げる', () => {
    const removed: string[] = [];
    expect(() =>
      createProfileDir(
        { uid: 65532, gid: 65532 },
        {
          mkdtemp: (prefix) => `${prefix}X`,
          chown: () => {
            throw new Error('EPERM');
          },
          chmod: () => {},
          remove: (path) => removed.push(path),
        },
      ),
    ).toThrow('EPERM');
    expect(removed).toEqual([expect.stringMatching(/sora-chromium-X$/)]);
  });

  test('removeProfileDir は、無いディレクトリでも例外にしない', () => {
    expect(() => removeProfileDir('/tmp/sora-chromium-does-not-exist-xyz')).not.toThrow();
  });
});

describe('SandboxFallback（サンドボックスを試して、起動できなければ戻す）', () => {
  const failure = new Error('No usable sandbox!');

  test('none: サンドボックスなしで 1 回だけ起動する', async () => {
    const fallback = new SandboxFallback();
    const calls: boolean[] = [];
    const launch = async (sandbox: boolean) => {
      calls.push(sandbox);
      return 'browser';
    };
    expect(await fallback.launch('none', launch, () => {})).toBe('browser');
    expect(calls).toEqual([false]);
    expect(fallback.status()).toBe('off');
  });

  test('require: サンドボックスありで起動する。失敗はそのまま投げ、戻さない', async () => {
    const fallback = new SandboxFallback();
    const calls: boolean[] = [];
    const launch = async (sandbox: boolean): Promise<string> => {
      calls.push(sandbox);
      throw failure;
    };
    const error = await fallback.launch('require', launch, () => {}).catch((e: unknown) => e);
    // 元の文も、SORA_BROWSER_SANDBOX=on のせいだという説明も、読める
    expect((error as Error).message).toContain('SORA_BROWSER_SANDBOX=on');
    expect((error as Error).message).toContain('deploy/seccomp-sora.json');
    expect((error as Error).message).toContain('No usable sandbox');
    expect(((error as Error).cause as Error).message).toBe('No usable sandbox!');
    expect(calls).toEqual([true]);
  });

  test('try で起動できたら、サンドボックスあり。次からは、試さずに、そのまま使う', async () => {
    const fallback = new SandboxFallback();
    const calls: boolean[] = [];
    const launch = async (sandbox: boolean) => {
      calls.push(sandbox);
      return 'browser';
    };
    await fallback.launch('try', launch, () => {});
    await fallback.launch('try', launch, () => {});
    expect(calls).toEqual([true, true]);
    expect(fallback.status()).toBe('on');
  });

  test('try で起動できなければ、警告して、サンドボックスなしで起動し直す。次からは、試さずに、なしで起動する', async () => {
    const fallback = new SandboxFallback();
    const calls: boolean[] = [];
    const warnings: string[] = [];
    const launch = async (sandbox: boolean) => {
      calls.push(sandbox);
      if (sandbox) throw failure;
      return 'browser';
    };
    expect(await fallback.launch('try', launch, (message) => warnings.push(message))).toBe('browser');
    expect(await fallback.launch('try', launch, (message) => warnings.push(message))).toBe('browser');
    expect(calls).toEqual([true, false, false]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('No usable sandbox');
    expect(warnings[0]).toContain('deploy/seccomp-sora.json');
    expect(fallback.status()).toBe('off');
  });

  test('try で、サンドボックスなしでも起動できなければ、その例外を投げる。戻すとは決めず、警告も出さず、次の起動で、もう一度サンドボックスから試す', async () => {
    const fallback = new SandboxFallback();
    const calls: boolean[] = [];
    const warnings: string[] = [];
    let broken = true;
    const launch = async (sandbox: boolean) => {
      calls.push(sandbox);
      if (broken) throw new Error('missing library');
      return 'browser';
    };
    await expect(fallback.launch('try', launch, (message) => warnings.push(message))).rejects.toThrow('missing library');
    expect(calls).toEqual([true, false]);
    expect(warnings).toEqual([]);
    expect(fallback.status()).toBe('unknown');
    broken = false;
    expect(await fallback.launch('try', launch, (message) => warnings.push(message))).toBe('browser');
    expect(calls).toEqual([true, false, true]);
    expect(fallback.status()).toBe('on');
  });

  test('起動する前の status は unknown', () => {
    expect(new SandboxFallback().status()).toBe('unknown');
  });
});

describe('browserProxyArgs（Chromium の、プロキシまわりの起動引数）', () => {
  test('ゲートウェイを使うときは、すべての通信をゲートウェイに通し、ブラウザ自身の名前解決と UDP（QUIC）の直接の通信を止める', () => {
    expect(browserProxyArgs({ gateway: { host: '127.0.0.1', url: 'http://127.0.0.1:4567' } })).toEqual([
      '--proxy-server=http://127.0.0.1:4567',
      '--proxy-bypass-list=<-loopback>', // 付けないと、Chromium は、ループバックだけ、プロキシを使わない
      '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1', // ゲートウェイ以外の名前は、解決させない（直接の接続の抜け道を塞ぐ）
      '--disable-quic',
    ]);
  });

  test('ゲートウェイを使うときは、運用者のプロキシ・NO_PROXY の指定は、ブラウザには渡さない（ゲートウェイの上流として使う）', () => {
    const args = browserProxyArgs({ gateway: { host: '127.0.0.1', url: 'http://127.0.0.1:4567' }, proxy: 'socks5://proxy.example:1080', bypass: 'localhost,.corp.example' });
    expect(args.join(' ')).not.toContain('proxy.example');
    expect(args.join(' ')).not.toContain('.corp.example');
  });

  test('ゲートウェイを使わないときは、これまでどおり（運用者のプロキシと NO_PROXY を、そのまま渡す）', () => {
    expect(browserProxyArgs({ proxy: 'http://proxy.example:8080' })).toEqual(['--proxy-server=http://proxy.example:8080']);
    expect(browserProxyArgs({ proxy: 'http://proxy.example:8080', bypass: 'localhost,.local' })).toEqual([
      '--proxy-server=http://proxy.example:8080',
      '--proxy-bypass-list=localhost,.local',
    ]);
    expect(browserProxyArgs({})).toEqual([]);
    expect(browserProxyArgs({ bypass: 'localhost' })).toEqual([]); // プロキシが無ければ、除外の指定だけでは、何もしない（これまでと同じ）
  });

  test('運用者のプロキシの資格情報は、起動引数に入れない（Chromium は資格情報つきのプロキシを使えず、起動引数は ps で誰からも見える）', () => {
    expect(browserProxyArgs({ proxy: 'http://op:SECRET_9f@proxy.example:3128' })).toEqual(['--proxy-server=http://proxy.example:3128']);
    expect(browserProxyArgs({ proxy: 'socks5://op@proxy.example:1080' })).toEqual(['--proxy-server=socks5://proxy.example:1080']);
    expect(browserProxyArgs({ proxy: 'op:SECRET_9f@proxy.example:3128' })).toEqual(['--proxy-server=proxy.example:3128']); // scheme の無い書き方
    expect(browserProxyArgs({ proxy: 'http://op:p%40ss@word@proxy.example:3128' })).toEqual(['--proxy-server=http://proxy.example:3128']); // 最後の @ までが資格情報
    expect(browserProxyArgs({ proxy: 'http://proxy.example:3128/a@b' })).toEqual(['--proxy-server=http://proxy.example:3128/a@b']); // パスの @ は資格情報ではない
  });
});
