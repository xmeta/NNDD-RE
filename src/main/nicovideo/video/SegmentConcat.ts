import fs from 'node:fs';
import path from 'node:path';
import { ensureDirSync } from '../../util/ensureDir';

/** 連結の進捗通知の間隔 (ms) */
const PROGRESS_INTERVAL_MS = 500;

/** 数GBの連結で細かいチャンクによる書き込みが律速にならないよう大きめにする */
const BUFFER_SIZE = 1024 * 1024;

function totalSize(files: string[]): number {
  let total = 0;
  for (const f of files) {
    try {
      total += fs.statSync(f).size;
    } catch {
      // 読めないファイルは合計に足さない (実際に読むときに失敗する)
    }
  }
  return total;
}

/**
 * 複数バイナリファイルを単純連結。fMP4 セグメントの結合に使う
 * (HLS用のfMP4は init + cmfv/cmfa を直接連結するだけで再生可能)。
 *
 * 長時間の生放送録画では数GBになるので、同期読み書きで main プロセスを止めないよう、ストリームで非同期に連結する。
 * onProgress を渡すと、書き込んだバイト数を一定間隔で知らせる (数分かかる処理の進捗表示用)。
 */
export async function concatBinary(
  files: string[],
  output: string,
  onProgress?: (copied: number, total: number) => void,
  signal?: AbortSignal
): Promise<void> {
  ensureDirSync(path.dirname(output));
  const total = totalSize(files);
  const out = fs.createWriteStream(output, { highWaterMark: BUFFER_SIZE });
  let copied = 0;
  let lastEmit = 0;

  /** 書き込み側の空き待ち。close やエラーで止まらないようエラーも受ける */
  const waitDrain = (): Promise<void> =>
    new Promise((resolve, reject) => {
      const cleanup = (): void => {
        out.off('drain', onDrain);
        out.off('error', onError);
      };
      const onDrain = (): void => {
        cleanup();
        resolve();
      };
      const onError = (e: Error): void => {
        cleanup();
        reject(e);
      };
      out.once('drain', onDrain);
      out.once('error', onError);
    });

  try {
    for (const f of files) {
      for await (const chunk of fs.createReadStream(f, { highWaterMark: BUFFER_SIZE })) {
        if (signal?.aborted) throw new Error('連結を中止しました');
        const buf = chunk as Buffer;
        copied += buf.length;
        const now = Date.now();
        if (onProgress && now - lastEmit >= PROGRESS_INTERVAL_MS) {
          lastEmit = now;
          onProgress(copied, total);
        }
        if (!out.write(buf)) await waitDrain();
      }
    }
    await new Promise<void>((resolve, reject) => {
      out.once('finish', resolve);
      out.once('error', reject);
      out.end();
    });
  } catch (e) {
    out.destroy();
    throw e;
  }
  onProgress?.(copied, total);
}
