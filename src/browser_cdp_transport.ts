import type { Readable, Writable } from 'node:stream';
import type { ConnectionTransport } from 'puppeteer-core';
import { Connection } from 'puppeteer-core/internal/cdp/Connection.js';
import { BrowserLauncher } from 'puppeteer-core/internal/node/BrowserLauncher.js';
import { NodeWebSocketTransport } from 'puppeteer-core/internal/node/NodeWebSocketTransport.js';
import { incrementSecurityCounter } from './security/metrics.js';

/**
 * CDP（Chromium を操作する口）の通知（event）と返事の大きさの上限（バイト）。ページの JavaScript は、通知に入る値（POST の本文・要求のヘッダー・
 * WebSocket で送る文・Worker の console など）と、ページで動かした処理の返事（ページが作り替えた関数が返す・投げる値。puppeteer の中の呼び出しも）の
 * 大きさを決められ、puppeteer は、届いたものをすべて本体で JSON として読む。上限を超えたものは、読まずに（パイプでは、先頭と末尾のほかはメモリに溜めずに）
 * 捨て、返事なら、その命令を失敗にする。大きさを先に確かめた命令（largeReplies）の返事だけは、その上限まで読む。
 * ふつうのページの通知は、URL（Chromium の上限 2MB）を入れても、これより小さい。試験が小さくする
 */
export const cdpEventSettings = { maxBytes: 4 * 1024 * 1024 };

/**
 * 返事の上限を広げる命令（送るメッセージの先頭 → 返事の上限のバイト数）。大きさを先に確かめた命令だけ（browser_engine.ts が登録する。
 * スクリーンショットは撮る前に画素の予算を、描画した HTML は別の世界で大きさを確かめる）。先頭は、puppeteer が書く命令の名前と、最初の引数
 */
export const largeReplies = new Map<string, () => number>();

/** 上限を超えた返事を捨てて、失敗にした命令の誤りの文 */
export const CDP_REPLY_TOO_LARGE = 'CDP の返事が上限を超えたので、本体で読まずに捨てました';

/** 上限を超えた通知・返事のうち、覚える先頭と末尾のバイト数（先頭に通知の名前と最初の ID・返事の id、末尾に sessionId がある） */
const EDGE_BYTES = 512;
/** 通知・返事の末尾の sessionId（Chromium は最後に足す。ブラウザ全体のものは空） */
const sessionIdOf = (tail: string): string => /,"sessionId":"([^"]+)"\}$/.exec(tail)?.[1] ?? '';
/** Sora が自分で送る命令の ID（puppeteer は、セッションごとに 1 から数える。CDP の ID は 32 ビットの整数）。この返事は puppeteer に渡さない */
const OWN_ID_BASE = 2_000_000_000;
/**
 * 返事の上限を広げた命令に付け直す ID（OWN_ID_BASE の手前まで）。puppeteer の ID はセッションごとなので、別のページの同じ ID の返事が、
 * 広げた上限を借りないよう、ブラウザ全体で 1 つの ID にしてから送り、返事の ID を元に戻して puppeteer に渡す
 */
const LARGE_ID_BASE = 1_500_000_000;

/** パイプが 1 つのメッセージのために溜めた大きさの最大（バイト。試験が、上限を超える返事を溜めていないことを確かめる） */
export const cdpBufferStats = { highWater: 0 };
/** 覚えておく要求の数（古いものから忘れる） */
const REMEMBERED = 1024;

function remember<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > REMEMBERED) map.delete(map.keys().next().value as string);
}

/**
 * 上限を超えた通知と返事を捨てる。返事を捨てた命令は、puppeteer に誤りの返事を渡して失敗にする（待ったままにしない）。
 * 止まって答えを待つ通知（要求の割り込み）を捨てたら、こちらで失敗にする（宛先を確かめていない要求を通さず、
 * 止まったままにもしない）。puppeteer は、要求の割り込み（Fetch.requestPaused）と Network.requestWillBeSent の両方が届いてから要求を渡すので、
 * 後者だけを捨てたときも、対になる割り込みを失敗にする（届く順は決まっていない）
 */
class CdpEventGuard {
  #ownId = OWN_ID_BASE;
  /** 届いた割り込み（`sessionId|networkId` → Fetch の requestId。Network.requestWillBeSent を待っているものを含む） */
  #paused = new Map<string, string>();
  /** Network.requestWillBeSent を捨てた要求（`sessionId|networkId`） */
  #dropped = new Map<string, true>();
  #largeId = LARGE_ID_BASE;
  /** 返事の上限を広げた命令（付け直した ID → 元の ID・sessionId と、返事の上限） */
  #large = new Map<string, { id: number; sessionId: string; limit: number }>();

  constructor(
    private readonly send: (message: string) => void,
    private readonly deliver: (message: string) => void,
  ) {}

  /**
   * 送る命令。返事の上限を広げる命令なら、ブラウザ全体で 1 つの ID に付け直して覚え、付け直した命令を返す（id と sessionId は、puppeteer が末尾に書く）
   */
  sent(message: string): string {
    for (const [prefix, limit] of largeReplies) {
      if (!message.startsWith(prefix)) continue;
      const tail = message.slice(-EDGE_BYTES);
      const ids = /,"id":(\d+)(,"sessionId":"([^"]+)")?\}$/.exec(tail);
      if (!ids) return message;
      if (this.#largeId >= OWN_ID_BASE) this.#largeId = LARGE_ID_BASE;
      const id = this.#largeId++;
      remember(this.#large, String(id), { id: Number(ids[1]), sessionId: ids[3] ?? '', limit: limit() });
      return `${message.slice(0, message.length - tail.length + ids.index)},"id":${id}${ids[2] ?? ''}}`;
    }
    return message;
  }

  /** 上限を超えた返事を、どこまで読むか（先頭の id から決める。上限を広げた命令の返事だけ、その上限まで） */
  replyLimit(head: string): number {
    return this.#large.get(/^\{"id":(\d+)/.exec(head)?.[1] ?? '')?.limit ?? cdpEventSettings.maxBytes;
  }

  /** 上限の内の通知と返事（ポートの接続では、すべての返事） */
  accept(message: string): void {
    if (message.startsWith('{"id":')) {
      const idText = /^\{"id":(\d+)/.exec(message)?.[1] ?? '';
      const id = Number(idText);
      const large = this.#large.get(idText);
      if (large) {
        this.#large.delete(idText);
        if (message.length > large.limit) this.#tooLarge(large.id, large.sessionId);
        else this.deliver(`{"id":${large.id}${message.slice(6 + idText.length)}`); // 元の ID に戻す
        return;
      }
      if (id >= LARGE_ID_BASE) return; // 自分の命令の返事（と、忘れた付け直しの ID）
      if (message.length > cdpEventSettings.maxBytes) {
        this.#tooLarge(id, sessionIdOf(message.slice(-EDGE_BYTES)));
        return;
      }
    } else if (message.startsWith('{"method":"Fetch.requestPaused"') && this.#failedPaused(message)) {
      return;
    }
    this.deliver(message);
  }

  /** 上限の内の割り込みを覚える。対の Network.requestWillBeSent を捨てていれば、失敗にして true（読めない形は、puppeteer にそのまま渡す） */
  #failedPaused(message: string): boolean {
    let event: { params: { requestId: string; networkId?: string }; sessionId?: string };
    try {
      event = JSON.parse(message);
    } catch {
      return false;
    }
    const { params, sessionId = '' } = event;
    if (!params?.networkId) return false;
    const key = `${sessionId}|${params.networkId}`;
    if (!this.#dropped.delete(key)) {
      remember(this.#paused, key, params.requestId);
      return false;
    }
    this.#fail(sessionId, params.requestId);
    return true;
  }

  /** 上限を超えた通知と返事（先頭と末尾だけ） */
  drop(head: string, tail: string): void {
    if (head.startsWith('{"id":')) {
      const idText = /^\{"id":(\d+)/.exec(head)?.[1] ?? '';
      const large = this.#large.get(idText);
      this.#large.delete(idText);
      if (large) this.#tooLarge(large.id, large.sessionId);
      else if (Number(idText) < LARGE_ID_BASE) this.#tooLarge(Number(idText), sessionIdOf(tail));
      return;
    }
    incrementSecurityCounter('sora_response_size_abort_total');
    const method = /^\{"method":"([^"]+)"/.exec(head)?.[1];
    const { requestId, sessionId } = this.#ids(head, tail);
    if (!requestId) return;
    if (method === 'Fetch.requestPaused') this.#fail(sessionId, requestId);
    else if (method === 'Network.requestWillBeSent') {
      // 割り込みが先に届いていれば、それを失敗にする（覚えているのが転送の前の段の、済んだ割り込みでも、失敗にするのが空振りするだけ）。
      // あとから届く割り込み（転送の次の段も、同じ networkId）は、accept で失敗にする
      const key = `${sessionId}|${requestId}`;
      const paused = this.#paused.get(key);
      if (paused) this.#fail(sessionId, paused);
      this.#paused.delete(key);
      remember(this.#dropped, key, true);
    }
  }

  /** 通知の最初の引数の requestId（先頭）と sessionId（末尾） */
  #ids(head: string, tail: string): { requestId?: string; sessionId: string } {
    return { requestId: /^\{"method":"[^"]+","params":\{"requestId":"([^"]+)"/.exec(head)?.[1], sessionId: sessionIdOf(tail) };
  }

  /** 返事を捨てた命令を、誤りの返事で失敗にする（puppeteer は、待っている命令を、id と sessionId で探す） */
  #tooLarge(id: number, sessionId: string): void {
    incrementSecurityCounter('sora_response_size_abort_total');
    const reply = { id, error: { code: -32000, message: CDP_REPLY_TOO_LARGE } };
    this.deliver(JSON.stringify(sessionId ? { ...reply, sessionId } : reply));
  }

  #fail(sessionId: string, requestId: string): void {
    if (this.#ownId >= 2 ** 31 - 1) this.#ownId = OWN_ID_BASE;
    const command = { id: this.#ownId++, method: 'Fetch.failRequest', params: { requestId, errorReason: 'BlockedByClient' } };
    this.send(JSON.stringify(sessionId ? { ...command, sessionId } : command));
  }
}

/**
 * パイプの CDP（puppeteer の PipeTransport の代わり）。メッセージを \0 で区切り、上限を超えた通知と返事は、先頭と末尾のほかを溜めずに読み飛ばす
 * （PipeTransport は、メッセージ全体を文字列に溜めてから渡す）
 */
export class BoundedPipeTransport implements ConnectionTransport {
  onmessage?: (message: string) => void;
  onclose?: () => void;
  readonly #guard = new CdpEventGuard((message) => this.send(message), (message) => this.onmessage?.(message));
  #chunks: Buffer[] = [];
  #size = 0;
  /** いま読んでいるメッセージの上限（返事の上限を広げた命令の返事なら、その上限。0 は、まだ上限を超えていない） */
  #limit = 0;
  #head?: Buffer;
  #tail = Buffer.alloc(0);
  readonly #onData = (buffer: Buffer) => this.#read(buffer);
  readonly #onClose = () => this.onclose?.();
  readonly #ignore = () => {};

  constructor(
    private readonly pipeWrite: Writable,
    private readonly pipeRead: Readable,
  ) {
    pipeRead.on('data', this.#onData);
    pipeRead.on('close', this.#onClose);
    pipeRead.on('error', this.#ignore);
    pipeWrite.on('error', this.#ignore);
  }

  send(message: string): void {
    this.pipeWrite.write(this.#guard.sent(message));
    this.pipeWrite.write('\0');
  }

  close(): void {
    this.pipeRead.off('data', this.#onData);
    this.pipeRead.off('close', this.#onClose);
  }

  #read(buffer: Buffer): void {
    let start = 0;
    for (let end = buffer.indexOf(0); end !== -1; end = buffer.indexOf(0, start)) {
      this.#append(buffer.subarray(start, end));
      this.#finish();
      start = end + 1;
    }
    this.#append(buffer.subarray(start));
  }

  #append(part: Buffer): void {
    if (part.length === 0) return;
    this.#size += part.length;
    if (this.#head) {
      this.#tail = Buffer.concat([this.#tail, part]).subarray(-EDGE_BYTES);
      return;
    }
    this.#chunks.push(part);
    if (this.#size <= (this.#limit || cdpEventSettings.maxBytes)) {
      this.#keep();
      return;
    }
    const all = Buffer.concat(this.#chunks);
    if (!this.#limit && all.subarray(0, 6).toString() === '{"id":') {
      // 返事は、上限を広げた命令のものなら、その上限まで読む
      this.#limit = this.#guard.replyLimit(all.subarray(0, EDGE_BYTES).toString());
      if (this.#size <= this.#limit) {
        this.#chunks = [all];
        this.#keep();
        return;
      }
    }
    this.#head = Buffer.from(all.subarray(0, EDGE_BYTES));
    this.#tail = Buffer.from(all.subarray(-EDGE_BYTES));
    this.#chunks = [];
  }

  /** 溜めたまま次の塊を待つ（溜めた大きさの最大を覚える） */
  #keep(): void {
    if (this.#size > cdpBufferStats.highWater) cdpBufferStats.highWater = this.#size;
  }

  #finish(): void {
    if (this.#head) this.#guard.drop(this.#head.toString(), this.#tail.toString());
    else if (this.#size > 0) this.#guard.accept(Buffer.concat(this.#chunks).toString());
    this.#chunks = [];
    this.#size = 0;
    this.#limit = 0;
    this.#head = undefined;
    this.#tail = Buffer.alloc(0);
  }
}

/**
 * ポートの CDP（WebSocket）にも、同じ上限を当てる。ただし、メッセージは丸ごと届く（ws の上限は 256MB）ので、上限を超えたものも、
 * 本体のメモリには一度入る（JSON として読まず、puppeteer に渡さないだけ）。溜めないのは、パイプの接続（既定。strict は必須）だけ
 */
function boundedSocketTransport(inner: ConnectionTransport): ConnectionTransport {
  const outer: ConnectionTransport = {
    send: (message) => inner.send(guard.sent(message)),
    close: () => inner.close(),
  };
  const guard = new CdpEventGuard((message) => inner.send(message), (message) => outer.onmessage?.(message));
  inner.onmessage = (message) =>
    message.length > cdpEventSettings.maxBytes && message.startsWith('{"method":') ? guard.drop(message.slice(0, EDGE_BYTES), message.slice(-EDGE_BYTES)) : guard.accept(message);
  inner.onclose = () => outer.onclose?.();
  return outer;
}

// puppeteer.launch が CDP の接続を作るところを、上の transport に差し替える（puppeteer の起動の手順は、そのまま使う）
type LaunchedProcess = { nodeProcess: { stdio: unknown[] }; waitForLineOutput(regex: RegExp, timeout?: number): Promise<string> };
type ConnectionOptions = { timeout: number; protocolTimeout?: number; slowMo: number };
const launcher = BrowserLauncher.prototype as unknown as {
  createCdpPipeConnection(process: LaunchedProcess, opts: ConnectionOptions): Promise<Connection>;
  createCdpSocketConnection(process: LaunchedProcess, opts: ConnectionOptions): Promise<Connection>;
};
launcher.createCdpPipeConnection = async (process, opts) => {
  const { 3: pipeWrite, 4: pipeRead } = process.nodeProcess.stdio as [unknown, unknown, unknown, Writable, Readable];
  return new Connection('', new BoundedPipeTransport(pipeWrite, pipeRead), opts.slowMo, opts.protocolTimeout);
};
launcher.createCdpSocketConnection = async (process, opts) => {
  const url = await process.waitForLineOutput(/^DevTools listening on (ws:\/\/.*)$/, opts.timeout);
  return new Connection(url, boundedSocketTransport(await NodeWebSocketTransport.create(url)), opts.slowMo, opts.protocolTimeout);
};
