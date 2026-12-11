import fs from 'node:fs';
import { Input, ALL_FORMATS, FilePathSource } from 'mediabunny';

/**
 * 結合結果の MP4 が開けて、必要なトラックを持っているかを確認する。
 * 壊れたファイルをライブラリに残さないための検証。
 */
export async function verifyMp4(
  filePath: string,
  opts?: { needVideo?: boolean; needAudio?: boolean }
): Promise<void> {
  const needVideo = opts?.needVideo ?? true;
  const needAudio = opts?.needAudio ?? true;
  const input = new Input({ source: new FilePathSource(filePath), formats: ALL_FORMATS });
  try {
    if (needVideo) {
      const t = await input.getPrimaryVideoTrack();
      if (!t) throw new Error(`検証失敗: 映像トラックがありません (${filePath})`);
    }
    if (needAudio) {
      const t = await input.getPrimaryAudioTrack();
      if (!t) throw new Error(`検証失敗: 音声トラックがありません (${filePath})`);
    }
    const st = fs.statSync(filePath);
    if (st.size <= 0) throw new Error(`検証失敗: ファイルが空です (${filePath})`);
  } finally {
    try { await input.dispose(); } catch { /* ignore */ }
  }
}