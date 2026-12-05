import type { Readable, Writable } from 'node:stream';
import type { ConnectionTransport } from 'puppeteer-core';
import { Connection } from 'puppeteer-core/internal/cdp/Connection.js';
import { BrowserLauncher } from 'puppeteer-core/internal/node/BrowserLauncher.js';
import { NodeWebSocketTransport } from 'puppeteer-core/internal/node/NodeWebSocketTransport.js';
import { incrementSecurityCounter } from './security/metrics.js';

/**
 * CDP（Chromium を操作する口）の通知（event）の大きさの上限（バイト）。ページの JavaScript は、通知に入る値（POST の本文・要求のヘッダー・
 * WebSocket で送る文・Worker の console など）の大きさを決められ、puppeteer は、使うかどうかに関係なく、届いた通知をすべて本体で JSON として読む。
 * 上限を超えた通知は、読まずに（先頭と末尾のほかはメモリに溜めずに）捨てる。ふつうのページの通知は、URL（Chromium の上限 2MB）を入れても、これより小さい。
 * 返事（Sora が頼んだ命令の答え。描画した HTML・スクリーンショット）は、大きさをそれぞれの経路で確かめるので、ここでは捨てない。試験が小さくする
 */
export const cdpEventSettings = { maxBytes: 4 * 1024 * 1024 };

/** 上限を超えた通知のうち、覚える先頭と末尾のバイト数（先頭に通知の名前と最初の ID、末尾に sessionId がある） */
const EDGE_BYTES = 512;
/** Sora が自分で送る命令の ID（puppeteer は、セッションごとに 1 から数える。CDP の ID は 32 ビットの整数）。この返事は puppeteer に渡さない */
const OWN_ID_BASE = 2_000_000_000;
/** 覚えておく要求の数（古いものから忘れる） */
const REMEMBERED = 1024;

function remember<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > REMEMBERED) map.delete(map.keys().next().value as string);
}

/**
 * 上限を超えた通知を捨てる。止まって答えを待つ通知（要求の割り込み）を捨てたら、こちらで失敗にする（宛先を確かめていない要求を通さず、
 * 止まったままにもしない）。puppeteer は、要求の割り込み（Fetch.requestPaused）と Network.requestWillBeSent の両方が届いてから要求を渡すので、
 * 後者だけを捨てたときも、対になる割り込みを失敗にする（届く順は決まっていない）
 */
class CdpEventGuard {
  #ownId = OWN_ID_BASE;
  /** 届いた割り込み（`sessionId|networkId` → Fetch の requestId。Network.requestWillBeSent を待っているものを含む） */
  #paused = new Map<string, string>();
  /** Network.requestWillBeSent を捨てた要求（`sessionId|networkId`） */
  #dropped = new Map<string, true>();

  constructor(
    private readonly send: (message: string) => void,
    private readonly deliver: (message: string) => void,
  ) {}

  /** 上限の内の通知と、すべての返事 */
  accept(message: string): void {
    if (message.startsWith('{"id":')) {
      if (Number(/^\{"id":(\d+)/.exec(message)?.[1]) >= OWN_ID_BASE) return; // 自分の命令の返事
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

  /** 上限を超えた通知（先頭と末尾だけ） */
  drop(head: string, tail: string): void {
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

  /** 通知の最初の引数の requestId（先頭）と sessionId（末尾。Chromium は最後に足す） */
  #ids(head: string, tail: string): { requestId?: string; sessionId: string } {
    return {
      requestId: /^\{"method":"[^"]+","params":\{"requestId":"([^"]+)"/.exec(head)?.[1],
      sessionId: /,"sessionId":"([^"]+)"\}$/.exec(tail)?.[1] ?? '',
    };
  }

  #fail(sessionId: string, requestId: string): void {
    if (this.#ownId >= 2 ** 31 - 1) this.#ownId = OWN_ID_BASE;
    const command = { id: this.#ownId++, method: 'Fetch.failRequest', params: { requestId, errorReason: 'BlockedByClient' } };
    this.send(JSON.stringify(sessionId ? { ...command, sessionId } : command));
  }
}

/**
 * パイプの CDP（puppeteer の PipeTransport の代わり）。メッセージを \0 で区切り、上限を超えた通知は、先頭と末尾のほかを溜めずに読み飛ばす
 * （PipeTransport は、メッセージ全体を文字列に溜めてから渡す）
 */
class BoundedPipeTransport implements ConnectionTransport {
  onmessage?: (message: string) => void;
  onclose?: () => void;
  readonly #guard = new CdpEventGuard((message) => this.send(message), (message) => this.onmessage?.(message));
  #chunks: Buffer[] = [];
  #size = 0;
  #reply = false;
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
    this.pipeWrite.write(message);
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
    if (this.#reply || this.#size <= cdpEventSettings.maxBytes) return;
    const all = Buffer.concat(this.#chunks);
    if (all.subarray(0, 6).toString() === '{"id":') {
      this.#reply = true; // 返事は捨てない
      this.#chunks = [all];
      return;
    }
    this.#head = Buffer.from(all.subarray(0, EDGE_BYTES));
    this.#tail = Buffer.from(all.subarray(-EDGE_BYTES));
    this.#chunks = [];
  }

  #finish(): void {
    if (this.#head) this.#guard.drop(this.#head.toString(), this.#tail.toString());
    else if (this.#size > 0) this.#guard.accept(Buffer.concat(this.#chunks).toString());
    this.#chunks = [];
    this.#size = 0;
    this.#reply = false;
    this.#head = undefined;
    this.#tail = Buffer.alloc(0);
  }
}

/** ポートの CDP（WebSocket。メッセージは丸ごと届く。ws の上限は 256MB）にも、同じ上限を当てる */
function boundedSocketTransport(inner: ConnectionTransport): ConnectionTransport {
  const outer: ConnectionTransport = { send: (message) => inner.send(message), close: () => inner.close() };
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
