/** エラーメッセージ内に含まれる HTTPステータスコードを抽出 */
function extractHttpStatus(message: string): number | null {
  const match = message.match(/HTTP\s+(\d{3})\b/) ?? message.match(/status[=:]\s*(\d{3})\b/);
  return match ? Number(match[1]) : null;
}

/**
 * Electron の IPC 失敗は "Error invoking remote method 'x': Error: ..." の形で届く。
 * 画面に出すのは中身の文言だけにする。
 */
function unwrapIpcMessage(message: string): string {
  let m = message.trim();
  for (let next = m; ; ) {
    m = next
      .replace(/^Error invoking remote method '[^']*':\s*/, '')
      .replace(/^Error:\s*/, '');
    if (m === next) return m;
    next = m;
  }
}

/** 応答待ちの打ち切り (NicoHttp のタイマー、undici のタイムアウト、本文の受信停止) */
function isTimeoutMessage(message: string): boolean {
  return /abort|timeout|timed out|ETIMEDOUT|途切れた|応答がありません/i.test(message);
}

/** 接続そのものの失敗 (名前解決・接続拒否・切断・証明書) */
function isNetworkMessage(message: string): boolean {
  return /fetch failed|socket hang up|other side closed|network ?error|NetworkError|getaddrinfo|ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH|EHOSTDOWN|CERT_|certificate|terminated/i.test(message);
}

const TIMEOUT_MESSAGE =
  'ニコニコ動画から応答がありませんでした。通信が遅いか、つながっていない可能性があります。通信状況を確認して、もう一度お試しください。';
const NETWORK_MESSAGE =
  'ニコニコ動画に接続できませんでした。通信状況を確認して、もう一度お試しください。';
const SERVER_ERROR_MESSAGE =
  'ニコニコ動画で問題が発生しています（サーバーエラー）。時間を置いて、もう一度お試しください。';
const BUSY_MESSAGE =
  'ニコニコ動画へのアクセスが集中しています。少し待ってから、もう一度お試しください。';

/** WatchInfoHandler.classifyApiError が付与するprefix → ユーザー向け日本語文言 */
const VIDEO_ERROR_MESSAGES: Record<string, string> = {
  VIDEO_DELETED: '動画が削除されているか、存在しません。',
  VIDEO_RESTRICTED: '非公開・限定公開・ログインが必要な動画のいずれかの可能性があります。',
  VIDEO_MAINTENANCE: 'ニコニコ動画がメンテナンス中の可能性があります。時間を置いて再度お試しください。',
  VIDEO_UNKNOWN_ERROR: '動画情報の取得に失敗しました。'
};

/**
 * main プロセスから伝播した Error をユーザー向けの日本語メッセージに変換する。
 * VIDEO_DELETED等 (WatchInfoHandler.classifyApiError) は専用文言に、
 * 401/403 (未ログイン・権限なし) はログイン促しメッセージに、
 * 通信エラー・タイムアウト・429・5xx は何が起きたかと再試行の案内に置き換える。
 */
export function toUserFriendlyErrorMessage(error: unknown): string {
  const message = unwrapIpcMessage(error instanceof Error ? error.message : String(error));
  for (const [prefix, friendly] of Object.entries(VIDEO_ERROR_MESSAGES)) {
    if (message.startsWith(`${prefix}:`)) return friendly;
  }
  const status = extractHttpStatus(message);
  if (status === 401 || status === 403) {
    return 'ログインしていません。ログインしてから再度お試しください。';
  }
  if (status === 429) return BUSY_MESSAGE;
  // 408/504 はサーバー側の応答待ち切れなので、5xx より先にタイムアウトとして案内する
  if (status === 408 || status === 504) return TIMEOUT_MESSAGE;
  if (status !== null && status >= 500) return SERVER_ERROR_MESSAGE;
  // 接続の失敗を先に見る (ECONNABORTED を /abort/ でタイムアウトと誤判定しないため)
  if (isNetworkMessage(message)) return NETWORK_MESSAGE;
  if (isTimeoutMessage(message)) return TIMEOUT_MESSAGE;
  return message;
}
