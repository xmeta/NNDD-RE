import { buildDefaultHeaders, NicoApi } from '@shared/constants';
import { CookieStore } from './auth/CookieStore';
import { createLogger } from '../util/Logger';
import fs from 'node:fs';
import path from 'node:path';
import type { NicoApiErrorBody } from './apiTypes';
import { MaintenanceMonitor } from './MaintenanceMonitor';

const log = createLogger('NicoHttp');

/** 再試行までの待ち時間 */
const RETRY_DELAY_MS = 500;

/**
 * 本文の受信が途切れてから中止するまでの既定時間。
 * 合計時間やサイズの上限ではないので、細くてもデータが届き続けるダウンロードは打ち切らない。
 */
const BODY_IDLE_TIMEOUT_MS = 30_000;

/** 取得系 (GET/HEAD) だけ再試行する。POST/PATCH/DELETE は二重実行を避けるため対象外 */
function isRetryableMethod(method?: string): boolean {
  const m = (method ?? 'GET').toUpperCase();
  return m === 'GET' || m === 'HEAD';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 本文の受信が idleMs 途切れたら読み取りを中止する Response を返す。
 * ヘッダー到着でタイマーを止めているため、本文が止まったままの通信をここで打ち切る。
 */
function guardBody(res: Response, idleMs: number): Response {
  if (!res.body || idleMs <= 0) return res;
  const reader = res.body.getReader();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stopTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let stalled = false;
      timer = setTimeout(() => {
        stalled = true;
        void reader.cancel().catch(() => {});
      }, idleMs);
      try {
        const { done, value } = await reader.read();
        stopTimer();
        if (stalled) {
          controller.error(new Error(`本文の受信が ${idleMs}ms 途切れたため中止しました`));
        } else if (done) {
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (e) {
        stopTimer();
        controller.error(e);
      }
    },
    cancel(reason) {
      stopTimer();
      return reader.cancel(reason);
    }
  });
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

/**
 * HTTPエラー時、bodyのJSONから読み取れた errorCode 等を保持する例外。
 * 動画の「非公開/削除済み/ログイン必要」等を呼び出し元で区別するために使う。
 */
export class NicoApiError extends Error {
  constructor(
    message: string,
    public readonly httpStatus: number,
    public readonly errorCode?: string,
    public readonly errorMessage?: string
  ) {
    super(message);
    this.name = 'NicoApiError';
  }
}

/** !res.ok 時、bodyをJSONとして読み取れれば errorCode 等を含む NicoApiError を返す */
async function buildApiError(url: string, res: Response, method = 'GET'): Promise<NicoApiError> {
  const text = await res.text().catch(() => '');
  let errorCode: string | undefined;
  let errorMessage: string | undefined;
  try {
    const body = JSON.parse(text) as NicoApiErrorBody;
    errorCode = body.meta?.errorCode;
    errorMessage = body.meta?.errorMessage;
  } catch {
    // bodyがJSONでない (HTMLエラーページ等) 場合はerrorCode無しで進める
  }
  log.warn(
    `${method} ${url} failed: HTTP ${res.status} errorCode=${errorCode ?? '(none)'} errorMessage=${errorMessage ?? '(none)'}`
  );
  return new NicoApiError(
    `${method} ${url} failed: HTTP ${res.status}${errorCode ? ` errorCode=${errorCode}` : ''}`,
    res.status,
    errorCode,
    errorMessage
  );
}

export interface NicoHttpOptions extends Omit<RequestInit, 'headers'> {
  headers?: Record<string, string>;
  /** Cookieを送らない場合 true */
  noCookie?: boolean;
  /** 自動的にレスポンスのSet-Cookieを取り込まない場合 true */
  noCookieReceive?: boolean;
  /** ヘッダー到着までのタイムアウト (ms) */
  timeoutMs?: number;
  /** 本文の受信が途切れてから中止するまでの時間 (ms)。既定 30000、0 で無効 */
  bodyTimeoutMs?: number;
  /** 通信エラー・タイムアウト・5xx のときに追加で試す回数 (取得系のみ)。既定 0 */
  retries?: number;
  /** APIレスポンスをダンプするフォルダパス */
  debugDumpPath?: string;
  /** APIレスポンスのダンプ用ラベル */
  debugLabel?: string;
}

/**
 * ニコニコAPI向け HTTPクライアント。
 * 元: Niconicome-develop NicoHttp.cs
 *
 * - 必須ヘッダー (X-Frontend-Id 等) を常に付与
 * - CookieStore と連動し、リクエストCookie送信・レスポンスSet-Cookie取り込みを自動化
 */
export class NicoHttp {
  constructor(private readonly cookieStore: CookieStore) {}

  async fetch(url: string, opts: NicoHttpOptions = {}): Promise<Response> {
    const { retries = 0, bodyTimeoutMs = BODY_IDLE_TIMEOUT_MS, ...init } = opts;
    const canRetry = retries > 0 && isRetryableMethod(init.method);
    for (let attempt = 0; ; attempt++) {
      const isLast = !canRetry || attempt >= retries;
      try {
        const res = await this.fetchOnce(url, init, bodyTimeoutMs);
        if (isLast || res.status < 500) return res;
        // 本文は使わないので読み込まずに破棄する (遅い回線で余計に待たない)
        await res.body?.cancel().catch(() => {});
        log.verbose(`HTTP ${res.status}, retry ${attempt + 1}/${retries}: ${url}`);
      } catch (e) {
        if (isLast || init.signal?.aborted) throw e;
        log.verbose(`request failed, retry ${attempt + 1}/${retries}: ${url}`, e);
      }
      await sleep(RETRY_DELAY_MS);
    }
  }

  private async fetchOnce(
    url: string,
    opts: NicoHttpOptions,
    bodyTimeoutMs: number
  ): Promise<Response> {
    const headers: Record<string, string> = {
      ...buildDefaultHeaders(),
      ...(opts.headers ?? {})
    };

    if (!opts.noCookie) {
      const cookieHeader = await this.cookieStore.cookieHeader(url);
      if (cookieHeader) headers['Cookie'] = cookieHeader;
    }

    const controller = new AbortController();
    const timer = opts.timeoutMs
      ? setTimeout(() => controller.abort(), opts.timeoutMs)
      : null;

    try {
      const res = await fetch(url, {
        ...opts,
        headers,
        signal: opts.signal ?? controller.signal,
        redirect: opts.redirect ?? 'follow'
      });

      if (!opts.noCookieReceive) {
        const setCookies = res.headers.getSetCookie?.() ?? [];
        if (setCookies.length > 0) {
          await this.cookieStore.setCookies(setCookies, url);
          await this.cookieStore.save();
        }
      }

      // observe は本文を clone して読むため、先に監視対象にして 503 の本文が止まっても待ち続けないようにする
      const guarded = guardBody(res, bodyTimeoutMs);
      await MaintenanceMonitor.observe(url, guarded);
      return guarded;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async getText(url: string, opts: NicoHttpOptions = {}): Promise<string> {
    const res = await this.fetch(url, opts);
    if (!res.ok) {
      throw await buildApiError(url, res);
    }
    return res.text();
  }

  async getJson<T = unknown>(
    url: string,
    opts: NicoHttpOptions = {}
  ): Promise<T> {
    // ニコニコの watch v3 等は Apache の Content Negotiation で
    // Accept: application/json 単体を送ると 406 を返す ("Available variants: v3.php")。
    // 必ず */* を含めてリクエストする。
    const res = await this.fetch(url, {
      ...opts,
      headers: { Accept: 'application/json, */*;q=0.8', ...(opts.headers ?? {}) }
    });
    if (!res.ok) {
      throw await buildApiError(url, res);
    }
    const data = (await res.json()) as T;

    // debugDumpPath が指定されている場合、レスポンスを保存
    if (opts.debugDumpPath) {
      this.dumpResponse(opts.debugDumpPath, opts.debugLabel || 'api', url, data);
    }

    return data;
  }

  async postJson<T = unknown>(
    url: string,
    body: unknown,
    opts: NicoHttpOptions = {}
  ): Promise<T> {
    const res = await this.fetch(url, {
      ...opts,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, */*;q=0.8',
        ...(opts.headers ?? {})
      },
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      throw await buildApiError(url, res, 'POST');
    }
    const data = (await res.json()) as T;

    // debugDumpPath が指定されている場合、リクエスト＋レスポンスを保存
    if (opts.debugDumpPath) {
      this.dumpResponse(opts.debugDumpPath, opts.debugLabel || 'api', url, data, body);
    }
    
    return data;
  }

  /**
   * nvapi の書き込み系 (POST/PUT/DELETE) 共通。Web 版と同じく Origin / X-Request-With を付ける。
   * - form: application/x-www-form-urlencoded で送る (マイリスト作成・更新、NG 追加など)
   * - json: application/json で送る (NG 削除など)
   * - どちらも無ければボディなし (項目追加・削除などクエリだけで済むもの)
   * 成功時のレスポンスが空 (201 + meta のみ等) でも例外にしない。
   */
  async send<T = unknown>(
    method: 'POST' | 'PUT' | 'DELETE',
    url: string,
    opts: NicoHttpOptions & { form?: Record<string, string>; json?: unknown } = {}
  ): Promise<T> {
    const { form, json, ...rest } = opts;
    const headers: Record<string, string> = {
      Accept: 'application/json;charset=utf-8',
      Origin: NicoApi.WWW_BASE,
      'X-Request-With': NicoApi.WWW_BASE,
      ...(rest.headers ?? {})
    };
    let body: string | undefined;
    if (form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(form).toString();
    } else if (json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    }
    const res = await this.fetch(url, { ...rest, method, headers, body });
    if (!res.ok) {
      throw await buildApiError(url, res, method);
    }
    const text = await res.text();
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return undefined as T;
    }
  }

  /**
   * APIレスポンスをJSONファイルに保存する
   */
  private dumpResponse(
    dumpDir: string,
    label: string,
    url: string,
    responseData: unknown,
    requestBody?: unknown
  ): void {
    try {
      if (!fs.existsSync(dumpDir)) {
        fs.mkdirSync(dumpDir, { recursive: true });
      }

      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const filename = `${label}-${timestamp}.json`;
      const filepath = path.join(dumpDir, filename);

      const dump = {
        timestamp: new Date().toISOString(),
        url,
        request: requestBody ? { body: requestBody } : undefined,
        response: responseData
      };

      fs.writeFileSync(filepath, JSON.stringify(dump, null, 2), 'utf-8');
      log.debug(`API dump saved: ${filename}`);
    } catch (e) {
      log.warn('Failed to dump API response:', e);
    }
  }

  async getBinary(url: string, opts: NicoHttpOptions = {}): Promise<Buffer> {
    const res = await this.fetch(url, opts);
    if (!res.ok) {
      throw new Error(`GET ${url} failed: HTTP ${res.status}`);
    }
    const ab = await res.arrayBuffer();
    return Buffer.from(ab);
  }
}
