import path from 'node:path';
import fs from 'node:fs';
import {
  Input,
  Output,
  ALL_FORMATS,
  FilePathSource,
  FilePathTarget,
  Mp4OutputFormat,
  EncodedVideoPacketSource,
  EncodedAudioPacketSource,
  EncodedPacketSink
} from 'mediabunny';
import { concatBinary } from './SegmentConcat';
import { normalizeMp4EditLists } from './Mp4EditListFix';
import { createLogger } from '../../util/Logger';
import { ensureFreeSpace } from '../../util/diskSpace';
import { verifyMp4 } from './verifyMp4';
import type { MergeSegmentsOptions } from './FFmpegManager';

const log = createLogger('MediabunnyMuxer');

/** これ未満の出力なら moov 先頭 (in-memory) で書く。 */
const IN_MEMORY_FAST_START_MAX_BYTES = 1024 * 1024 * 1024;

/**
 * 結合がこの時間進まなかったら中止する。
 * 2 トラックの転写は数分で終わるので、これを超えるのは異常 (書き込み先の停止など)。
 * いつまでも「結合中」で止めず、エラーにして再試行させる。
 */
const STALL_TIMEOUT_MS = 10 * 60_000;

/** 停止監視の確認間隔 */
const STALL_CHECK_INTERVAL_MS = 15_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 失敗した結合の出力を消す。中途半端な mp4 を残すとライブラリのスキャンに壊れたファイルとして拾われる。
 * Windows では書き込み中の削除が失敗する (EBUSY) ことがあるので、少し待って数回試す。
 */
async function removeOutput(filePath: string): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await fs.promises.rm(filePath, { force: true });
      return;
    } catch (e) {
      if (attempt === 3) {
        log.warn('失敗した出力ファイルを削除できませんでした:', filePath, e);
        return;
      }
      await sleep(200);
    }
  }
}

function sumSize(files: string[]): number {
  let total = 0;
  for (const f of files) {
    try {
      total += fs.statSync(f).size;
    } catch {
      // 読めないファイルは合計しない
    }
  }
  return total;
}

/**
 * mediabunny (JS実装、ffmpeg非依存) を用いて HLS fMP4 セグメントを 1本の MP4 に結合する。
 * FFmpegManager.merge の代替実装。動作検証段階のため、失敗時は自動フォールバックせず
 * 詳細ログを出して原因を追いやすくする方針 (呼び出し元 DownloadManager 側で制御)。
 *
 * 手順:
 *  1. video.init + video segments を連結して video.mp4 を作る (FFmpegManagerと共通のconcatBinaryを再利用)
 *  2. audio.init + audio segments を連結して audio.mp4 を作る
 *  3. mediabunny の Input/Output 低レベルAPIで、両ファイルのエンコード済みパケットを
 *     デコード/再エンコードなしでそのまま 1本の MP4 に転写する (stream copy 相当)
 */
export class MediabunnyMuxer {
  static async merge(opts: MergeSegmentsOptions): Promise<void> {
    fs.mkdirSync(opts.tempDir, { recursive: true });
    const videoCombined = path.join(opts.tempDir, '_video.mp4');
    const audioCombined = path.join(opts.tempDir, '_audio.mp4');
    // 原子的に書き込む: 一時ファイルに書いてから本番のパスへ名前変更する
    const tempOutputPath = opts.outputPath + '.part';

    // 準備 (連結) の進捗。数GBだと数分かかるので、例外停止の監視もここで動かす
    const videoFiles = [opts.videoInitPath, ...opts.videoSegmentPaths];
    const audioFiles = [opts.audioInitPath, ...opts.audioSegmentPaths];
    const videoBytes = sumSize(videoFiles);
    const allBytes = videoBytes + sumSize(audioFiles);
    let lastActivity = Date.now();
    const touch = (): void => {
      lastActivity = Date.now();
    };
    const reportConcat = (copied: number): void => {
      touch();
      if (allBytes > 0) opts.onConcatProgress?.(Math.min(1, copied / allBytes));
    };

    // 進まないまま終わらないよう、準備も含めて全体を監視する
    let stalled = false;
    const concatAbort = new AbortController();
    let output: Output<Mp4OutputFormat, FilePathTarget> | undefined;
    const stallWatcher = setInterval(() => {
      if (Date.now() - lastActivity < STALL_TIMEOUT_MS) return;
      stalled = true;
      log.error(`結合が ${STALL_TIMEOUT_MS / 60_000} 分進まなかったため中止します:`, opts.outputPath);
      concatAbort.abort();
      void output?.cancel().catch((e) => log.warn('output.cancel() failed on stall:', e));
    }, STALL_CHECK_INTERVAL_MS);

    try {
      await concatBinary(videoFiles, videoCombined, (copied) => reportConcat(copied), concatAbort.signal);
      log.debug('video combined:', videoCombined);
      await concatBinary(audioFiles, audioCombined, (copied) => reportConcat(videoBytes + copied), concatAbort.signal);
      log.debug('audio combined:', audioCombined);
    } catch (e) {
      clearInterval(stallWatcher);
      throw stalled ? new Error('結合が進まないため中止しました') : e;
    }

    let videoInput: Input | undefined;
    let audioInput: Input | undefined;

    try {
      if (opts.signal?.aborted) throw new Error('mediabunny mux aborted');
      videoInput = new Input({ source: new FilePathSource(videoCombined), formats: ALL_FORMATS });
      audioInput = new Input({ source: new FilePathSource(audioCombined), formats: ALL_FORMATS });
      const videoTrack = await videoInput.getPrimaryVideoTrack();
      if (!videoTrack) {
        throw new Error(`mediabunny: 映像トラックが見つかりません (${videoCombined})`);
      }
      const audioTrack = await audioInput.getPrimaryAudioTrack();
      if (!audioTrack) {
        throw new Error(`mediabunny: 音声トラックが見つかりません (${audioCombined})`);
      }

      const videoCodec = await videoTrack.getCodec();
      if (!videoCodec) {
        throw new Error('mediabunny: 映像コーデックを判別できません');
      }
      const audioCodec = await audioTrack.getCodec();
      if (!audioCodec) {
        throw new Error('mediabunny: 音声コーデックを判別できません');
      }
      const videoDecoderConfig = await videoTrack.getDecoderConfig();
      const audioDecoderConfig = await audioTrack.getDecoderConfig();
      log.info('tracks detected:', {
        videoCodec,
        audioCodec,
        hasVideoDecoderConfig: !!videoDecoderConfig,
        hasAudioDecoderConfig: !!audioDecoderConfig
      });

      const totalDurationSec = await videoInput.computeDuration([videoTrack]).catch((e) => {
        log.warn('computeDuration failed:', e);
        return 0;
      });
      const totalMs = totalDurationSec > 0 ? totalDurationSec * 1000 : null;
      log.debug('total duration (ms):', totalMs);

      // 'in-memory' (moov 先頭、再生開始が速い) は mdat 全体を 1 つの Uint8Array に連結するため、
      // 大きいと V8 のバッファ上限で "Array buffer allocation failed" になる。
      // 閾値超えは false (逐次書き出し、moov は末尾) にする。PC のメモリ量ではなく V8 上限が理由なので固定値。
      const inputBytes = fs.statSync(videoCombined).size + fs.statSync(audioCombined).size;
      // ディスク容量が足りなければ早く失敗させる
      ensureFreeSpace(path.dirname(opts.outputPath), inputBytes * 1.2 + 256 * 1024 * 1024, 'mediabunny結合');
      const fastStart = inputBytes < IN_MEMORY_FAST_START_MAX_BYTES ? 'in-memory' : false;
      log.debug('fastStart:', { fastStart, inputBytes });

      output = new Output({
        format: new Mp4OutputFormat({ fastStart }),
        target: new FilePathTarget(tempOutputPath)
      });

      const videoSource = new EncodedVideoPacketSource(videoCodec);
      const audioSource = new EncodedAudioPacketSource(audioCodec);
      output.addVideoTrack(videoSource);
      output.addAudioTrack(audioSource);

      await output.start();
      log.debug('output started:', tempOutputPath);

      const videoSink = new EncodedPacketSink(videoTrack);
      const audioSink = new EncodedPacketSink(audioTrack);

      // mediabunnyのISOBMFF出力は、トラック先頭オフセット(startTimestampOffset)が
      // 正の場合にのみ edit list (edts/elst) を書き出す。B-frameありのH.264を
      // stream copyすると、先頭キーフレームのPTSは0でもreorderにより実効DTSが
      // 負になることがあるが、その場合オフセットは0のままeditListが省略され、
      // 負DTSだけがmoovに残る。これをChromium(150〜)の<video>要素は
      // 不正ファイルとして拒否する(MEDIA_ERR_SRC_NOT_SUPPORTED)。ffmpeg/ffprobeは
      // 寛容にパースできるため気づきにくい。
      // 対策として全パケットに固定の正マージンを加算し、startTimestampOffsetを
      // 必ず正にしてedit listを強制的に生成させる。reorder遅延は通常数フレーム分
      // (このプロジェクトの実測では有 B-frame 動画で最大2フレーム程度)なので、
      // 十分な安全マージンとして0.2秒を採用。video/audioは同じ絶対時間だけ
      // シフトすることで相対的な音声同期を維持する。
      const REORDER_MARGIN_SEC = 0.2;

      // 先頭のタイムスタンプを 0 に揃える場合は、映像・音声のうち早い方を基準に同じだけ引く
      // (両トラックの相対的な位置は保つ)
      let startBase = 0;
      if (opts.normalizeStart) {
        startBase = Math.min(await videoTrack.getFirstTimestamp(), await audioTrack.getFirstTimestamp());
        log.info('normalize start timestamp, base (sec):', startBase);
      }

      // AACのエンコーダ遅延(priming samples)等で先頭パケットのtimestampが
      // マージンを超えて負になる場合に備え、追加のシフトも行う。
      let videoPacketCount = 0;
      let videoIsFirst = true;
      let videoTimestampOffset = 0;
      for await (const packet of videoSink.packets()) {
        if (opts.signal?.aborted) {
          await output.cancel();
          throw new Error('mediabunny mux aborted');
        }
        if (stalled) throw new Error('結合が進まないため中止しました');
        const shifted = packet.timestamp - startBase + REORDER_MARGIN_SEC;
        if (videoIsFirst && shifted < 0) {
          videoTimestampOffset = shifted;
          log.warn('video first packet still negative after margin, shifting by', -videoTimestampOffset);
        }
        const adjusted = packet.clone({ timestamp: shifted - videoTimestampOffset });
        await videoSource.add(
          adjusted,
          videoIsFirst && videoDecoderConfig ? { decoderConfig: videoDecoderConfig } : undefined
        );
        videoIsFirst = false;
        videoPacketCount++;
        if (videoPacketCount % 50 === 0) {
          touch();
          opts.onProgress?.(Math.round(adjusted.timestamp * 1000), totalMs);
        }
      }
      videoSource.close();
      log.debug('video packets written:', videoPacketCount);

      let audioPacketCount = 0;
      let audioIsFirst = true;
      let audioTimestampOffset = 0;
      for await (const packet of audioSink.packets()) {
        if (opts.signal?.aborted) {
          await output.cancel();
          throw new Error('mediabunny mux aborted');
        }
        if (stalled) throw new Error('結合が進まないため中止しました');
        const shifted = packet.timestamp - startBase + REORDER_MARGIN_SEC;
        if (audioIsFirst && shifted < 0) {
          audioTimestampOffset = shifted;
          log.warn('audio first packet still negative after margin, shifting by', -audioTimestampOffset);
        }
        const adjusted = packet.clone({ timestamp: shifted - audioTimestampOffset });
        await audioSource.add(
          adjusted,
          audioIsFirst && audioDecoderConfig ? { decoderConfig: audioDecoderConfig } : undefined
        );
        audioIsFirst = false;
        audioPacketCount++;
        // 映像の転写が終わったあとも表示が止まらないよう、音声側でも進捗を出す
        if (audioPacketCount % 500 === 0) {
          touch();
          opts.onProgress?.(Math.round(adjusted.timestamp * 1000), totalMs);
        }
      }
      audioSource.close();
      log.debug('audio packets written:', audioPacketCount);

      touch();
      await output.finalize();
      // mediabunny の edit list (先頭の空 edit + ctts v1) は本家 NNDD (AIR) で再生できないため、ffmpeg 出力と同じ形に直す。
      // 直せなくても Chromium では再生できるので、失敗は警告にとどめる
      try {
        normalizeMp4EditLists(tempOutputPath);
      } catch (e) {
        log.warn('edit list の補正に失敗 (補正なしのまま続行):', e);
      }
      // 結合結果を検証してから本番のパスへ移す (壊れたファイルをライブラリに残さない)
      await verifyMp4(tempOutputPath);
      try { fs.unlinkSync(opts.outputPath); } catch { /* なければ無視 */ }
      fs.renameSync(tempOutputPath, opts.outputPath);
      const stat = fs.statSync(opts.outputPath);
      log.info('mux finalized:', opts.outputPath, `${stat.size} bytes`);
      opts.onProgress?.(totalMs ?? 0, totalMs);
    } catch (e) {
      log.error('mediabunny mux failed:', e);
      if (output) {
        if (output.state !== 'finalized' && output.state !== 'canceled') {
          await output.cancel().catch((cancelErr) => {
            log.warn('output.cancel() failed during error handling:', cancelErr);
          });
        }
        // 出力を作り始めたあとの失敗・停止監視による中止は、書きかけの一時ファイルを残さない
        await removeOutput(tempOutputPath);
      }
      throw e;
    } finally {
      clearInterval(stallWatcher);
      videoInput?.dispose();
      audioInput?.dispose();
      try {
        fs.unlinkSync(videoCombined);
        fs.unlinkSync(audioCombined);
      } catch {
        // ignore
      }
    }
  }

  /**
   * 結合結果の MP4 が開けて、必要なトラックを持っているかを確認する。
   * 壊れたファイルをライブラリに残さないための検証。
   */
}
