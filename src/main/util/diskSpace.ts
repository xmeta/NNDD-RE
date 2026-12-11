import fs from 'node:fs';
import { createLogger } from './Logger';

const log = createLogger('DiskSpace');

/**
 * 指定ディレクトリが属するファイルシステムの空き容量 (バイト) を返す。
 * 取得できない場合は null。
 */
export function getFreeBytes(dir: string): number | null {
  try {
    const st = fs.statfsSync(dir);
    return (st.bavail ?? st.bfree) * st.bsize;
  } catch (e) {
    log.warn('空き容量の取得に失敗:', dir, e);
    return null;
  }
}

/**
 * 必要容量に対して空きが足りない場合に例外を投げる。
 * 空き容量が取得できない場合は何もしない (保守的に止めない)。
 */
export function ensureFreeSpace(dir: string, requiredBytes: number, label: string): void {
  const free = getFreeBytes(dir);
  if (free === null) return;
  if (free < requiredBytes) {
    throw new Error(
      `${label}: ディスクの空き容量が不足しています (必要 ${Math.ceil(requiredBytes / 1024 / 1024)} MB, 空き ${Math.floor(free / 1024 / 1024)} MB)`
    );
  }
}
