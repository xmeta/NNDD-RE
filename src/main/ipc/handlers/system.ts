import path from 'node:path';
import fs from 'node:fs';
import { ipcMain, dialog, shell, app, BrowserWindow } from 'electron';
import { IpcChannel, type LogExportOptions, type LogExportRange } from '@shared/types';
import {
  buildLogExportPreview,
  deleteLogExport,
  sendLogExport,
  syncLogExportHistory
} from '../../util/LogExport';
import { listLogUploads } from '../../util/LogExportHistory';
import { ConnectionDiag } from '../../nicovideo';
import { NicoContext } from '../../nicovideo/NicoContext';
import { openLink, openInAppBrowser } from '../../util/ExternalLinkOpener';
import { MaintenanceMonitor } from '../../nicovideo/MaintenanceMonitor';
import { YtDlpStreamer } from '../../nicovideo/video/YtDlpStreamer';
import { BinaryInstaller } from '../../util/BinaryInstaller';
import { getUpdateManager } from '../../update/UpdateManager';
import {
  createLogger,
  readLogTail,
  clearLog,
  getLogFilePath
} from '../../util/Logger';
import type { IpcHandlerContext } from './context';
import { getFreeBytes } from '../../util/diskSpace';

const log = createLogger('IPC');

/**
 * システム (SYS_*)・接続診断 (DIAG_*)・ログ (LOG_*)・自動更新 (UPDATE_*)・
 * 外部バイナリ管理 (BINARY_*)・メインウィンドウ制御 (WIN_*)。
 */
export function registerSystemHandlers(ctx: IpcHandlerContext): void {
  const { library, mainWindowGetter } = ctx;

  // --- システム ---
  ipcMain.handle(IpcChannel.SYS_GET_VERSION, () => {
    return app.getVersion();
  });

  ipcMain.handle(IpcChannel.SYS_GET_APP_INFO, () => ({
    version: app.getVersion(),
    userData: app.getPath('userData'),
    libraryRoot: library.rootDir,
    dbPath: path.join(library.systemDir, 'library.db'),
    cookiePath: path.join(library.systemDir, 'cookies.json'),
    logPath: getLogFilePath(),
    cacheDir: YtDlpStreamer.cacheDir(),
  }));

  // 動画保存先ドライブの空き容量 (DLリスト・ライブラリ画面の下部表示用。元: 本家の updateDownloadStatusBar)
  ipcMain.handle(IpcChannel.SYS_GET_FREE_SPACE, async () => {
    for (const dir of [library.videoDir, library.rootDir]) {
      try {
        const st = await fs.promises.statfs(dir);
        return { freeBytes: st.bavail * st.bsize, totalBytes: st.blocks * st.bsize };
      } catch {
        // 保存先が未作成・切断中のときは次の候補へ
      }
    }
    return null;
  });

  ipcMain.handle(
    IpcChannel.SYS_CHOOSE_DIRECTORY,
    async (e, defaultPath?: string) => {
      const win = BrowserWindow.fromWebContents(e.sender);
      const result = await dialog.showOpenDialog(win ?? undefined!, {
        properties: ['openDirectory', 'createDirectory'],
        defaultPath
      });
      if (result.canceled || result.filePaths.length === 0) return null;
      return result.filePaths[0];
    }
  );

  ipcMain.handle(
    IpcChannel.SYS_CHOOSE_FILE,
    async (e, filters?: Electron.FileFilter[]) => {
      const win = BrowserWindow.fromWebContents(e.sender);
      const result = await dialog.showOpenDialog(win ?? undefined!, {
        properties: ['openFile'],
        filters
      });
      if (result.canceled || result.filePaths.length === 0) return null;
      return result.filePaths[0];
    }
  );

  ipcMain.handle(IpcChannel.SYS_OPEN_PATH, async (_e, p: string) => {
    // http(s) URL は openPath (ローカルファイル用) に渡すとネイティブ層で不正動作するため openLink で開く
    if (/^https?:\/\//i.test(p)) {
      await openLink(p);
      return '';
    }
    return shell.openPath(p);
  });

  // --- 内蔵ブラウザウィンドウで開く ---
  ipcMain.handle(IpcChannel.SYS_OPEN_IN_BROWSER, (_e, url: string) => {
    if (url.startsWith('file://') || url.startsWith('/') || /^[A-Za-z]:[/\\]/.test(url)) {
      // ローカルファイルは Cookie 共有不要
      const browserWin = new BrowserWindow({
        width: 960,
        height: 720,
        title: url,
        autoHideMenuBar: true,
        webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true }
      });
      void browserWin.loadURL(`file:///${url.replace(/\\/g, '/').replace(/^\/+/, '')}`);
      browserWin.show();
      return true;
    }
    void openInAppBrowser(url);
    return true;
  });

  // --- メンテナンス検知 ---
  MaintenanceMonitor.setProbe((url) =>
    NicoContext.get().http.fetch(url, { timeoutMs: 15000 })
  );
  MaintenanceMonitor.onChange((state) => {
    const mainWin = mainWindowGetter?.();
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.webContents.send(IpcChannel.MAINTENANCE_CHANGED, state);
    }
  });
  ipcMain.handle(IpcChannel.MAINTENANCE_GET, () => MaintenanceMonitor.get());

  // --- 接続診断 ---
  ipcMain.handle(IpcChannel.DIAG_RUN, async () => {
    return ConnectionDiag.runAll();
  });

  // --- ログ ---
  ipcMain.handle(IpcChannel.LOG_READ, (_e, bytes?: number) =>
    readLogTail(bytes ?? 64 * 1024)
  );
  ipcMain.handle(IpcChannel.LOG_CLEAR, () => {
    clearLog();
    return true;
  });
  ipcMain.handle(IpcChannel.LOG_GET_PATH, () => getLogFilePath());
  ipcMain.handle(IpcChannel.LOG_EXPORT_PREVIEW, (_e, range: LogExportRange, options: LogExportOptions) =>
    buildLogExportPreview(range, options)
  );
  ipcMain.handle(IpcChannel.LOG_EXPORT_SEND, (_e, previewId: string) =>
    sendLogExport(previewId)
  );
  ipcMain.handle(IpcChannel.LOG_EXPORT_HISTORY, () => listLogUploads());
  ipcMain.handle(IpcChannel.LOG_EXPORT_SYNC, () => syncLogExportHistory());
  ipcMain.handle(IpcChannel.LOG_EXPORT_DELETE, (_e, id: string) => deleteLogExport(id));

  ipcMain.handle(IpcChannel.SYS_GET_FREE_BYTES, (_e, dir: string) => getFreeBytes(dir));

  ipcMain.handle(IpcChannel.LOG_EXPORT_LOCAL, async (e) => {
    const logPath = getLogFilePath();
    if (!logPath) return null;
    const dir = path.dirname(logPath);
    const base = path.basename(logPath);
    let files: string[] = [];
    try {
      files = fs
        .readdirSync(dir)
        .filter((f) => f === base || f.startsWith(base + '.'))
        .sort();
    } catch {
      return null;
    }
    if (files.length === 0) return null;
    const win = BrowserWindow.fromWebContents(e.sender);
    const result = await dialog.showSaveDialog(win ?? undefined!, {
      defaultPath: 'nndd-logs.zip',
      filters: [{ name: 'ZIP', extensions: ['zip'] }]
    });
    if (result.canceled || !result.filePath) return null;
    const entries = files.map((f) => ({
      name: f,
      data: fs.readFileSync(path.join(dir, f))
    }));
    const zip = buildZip(entries);
    fs.writeFileSync(result.filePath, zip);
    return result.filePath;
  });

  // --- 自動更新 ---
  ipcMain.handle(IpcChannel.UPDATE_CHECK, async () => {
    return getUpdateManager().check();
  });
  ipcMain.handle(IpcChannel.UPDATE_DOWNLOAD, async () => {
    return getUpdateManager().download();
  });
  ipcMain.handle(IpcChannel.UPDATE_INSTALL, () => {
    getUpdateManager().install();
    return true;
  });

  // バイナリ管理
  ipcMain.handle(IpcChannel.BINARY_STATUS, async () => {
    const [ytDlp, ffmpeg] = await Promise.all([
      BinaryInstaller.checkYtDlp(),
      BinaryInstaller.checkFfmpeg(),
    ]);
    return {
      ytDlp, ffmpeg,
      canAutoInstallFfmpeg: BinaryInstaller.canAutoInstallFfmpeg(),
      hasWinget: await BinaryInstaller.checkWinget(),
      platform: process.platform,
      localPaths: {
        ytDlp: BinaryInstaller.ytDlpLocalPath(),
        ffmpeg: BinaryInstaller.ffmpegLocalPath(),
      }
    };
  });

  ipcMain.handle(IpcChannel.BINARY_INSTALL_YT_DLP, async (event) => {
    const status = await BinaryInstaller.checkYtDlp();
    await BinaryInstaller.installYtDlp(status.found, (pct) => {
      event.sender.send(IpcChannel.BINARY_INSTALL_PROGRESS, { tool: 'yt-dlp', pct });
    });
  });

  ipcMain.handle(IpcChannel.BINARY_INSTALL_FFMPEG, async (event) => {
    const status = await BinaryInstaller.checkFfmpeg();
    await BinaryInstaller.installFfmpegSuite(status.found, (pct) => {
      event.sender.send(IpcChannel.BINARY_INSTALL_PROGRESS, { tool: 'ffmpeg', pct });
    });
  });

  // ウィンドウ制御 (カスタムタイトルバー)
  ipcMain.handle(IpcChannel.WIN_IS_MAXIMIZED, () => mainWindowGetter?.()?.isMaximized() ?? false);
  ipcMain.on(IpcChannel.WIN_MINIMIZE, () => mainWindowGetter?.()?.minimize());
  ipcMain.on(IpcChannel.WIN_MAXIMIZE_TOGGLE, () => {
    const win = mainWindowGetter?.();
    if (!win) return;
    win.isMaximized() ? win.unmaximize() : win.maximize();
  });
  ipcMain.on(IpcChannel.WIN_CLOSE, () => mainWindowGetter?.()?.close());
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(entries: { name: string; data: Buffer }[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const crc = crc32(data);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    const local = Buffer.concat([localHeader, nameBuf, data]);
    localParts.push(local);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    const central = Buffer.concat([centralHeader, nameBuf]);
    centralParts.push(central);
    offset += local.length;
  }
  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDir, eocd]);
}
