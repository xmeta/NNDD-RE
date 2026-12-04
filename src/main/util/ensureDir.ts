import fs from 'node:fs';

/**
 * ディレクトリが無ければ作る。
 *
 * ドライブのルート (例: `O:\`) は既に存在し、Windows ではそこへ
 * `mkdirSync(dir, { recursive: true })` すると EPERM になるため、
 * 必ず存在チェックを挟む。保存先をドライブ直下にしたときの書き込みで使う。
 */
export function ensureDirSync(dir: string): void {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}
