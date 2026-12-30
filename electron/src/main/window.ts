// electron/src/main/window.ts
import { app, BrowserWindow, shell, screen } from 'electron';
import path from 'node:path';
import { logger } from './logger';
import { loadWindowState, saveWindowState, clampToDisplays } from './window-state';
import { attachRendererDiagnostics } from './renderer-diagnostics';
import { isAllowedPreviewNavigation } from './window-preview-nav';
// 关闭协调器（spec 2026-12-29-system-tray Task 11）：close 事件按设置决定
// 缩回托盘 / 退出 / 弹询问；query-session-end 置退出放行闩
import { handleWindowClose, markAppQuitting } from './close-behavior';

const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL; // e.g. http://localhost:5173

export function createMainWindow(): BrowserWindow {
  // P2 Task 1：恢复上次窗口状态（bounds + maximized）。
  // 越界剔除——外接屏拔掉后残留坐标落在所有现存屏幕外时丢弃 x/y（保留尺寸）。
  const loaded = loadWindowState();
  const state = loaded
    ? clampToDisplays(
        loaded,
        screen.getAllDisplays().map((d) => d.workArea),
      )
    : null;

  const isMac = process.platform === 'darwin';
  const win = new BrowserWindow({
    width: state?.width ?? 1280,
    height: state?.height ?? 800,
    x: state?.x ?? undefined,
    y: state?.y ?? undefined,
    minWidth: 960,
    minHeight: 600,
    show: false,
    backgroundColor: '#1a1a1a',
    title: 'Momo Studio',
    // spec §6.1：mac 原生红绿灯（隐藏标题栏保留控件）；win/linux 全无边框自绘 titlebar
    ...(isMac ? { titleBarStyle: 'hidden' as const } : { frame: false }),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  // 渲染层诊断转发（error/warning console 与渲染进程崩溃 / 无响应落 main.log）
  attachRendererDiagnostics(win.webContents);

  // 首启（无持久化状态）→ 最大化；有状态 → 恢复上次的 maximized
  if (!state) win.maximize();
  else if (state.maximized) win.maximize();

  // 导航安全闸（S2）：preload 的 window.api 会注入本窗口加载的任何页面，
  // 一旦 renderer 被诱导跳转到外部源（聊天里的 markdown 链接等），特权 IPC 面
  // 就暴露给外部页面。因此：站外导航一律阻止并转系统浏览器；新窗口一律拒绝。
  const appOrigins = new Set<string>(['file:']);
  if (DEV_SERVER_URL) {
    try {
      appOrigins.add(new URL(DEV_SERVER_URL).origin);
    } catch {
      logger.warn(`DEV_SERVER_URL 无法解析为 origin: ${DEV_SERVER_URL}`);
    }
  }
  const isAppUrl = (url: string): boolean => {
    try {
      return appOrigins.has(new URL(url).origin) || appOrigins.has(new URL(url).protocol);
    } catch {
      return false;
    }
  };
  win.webContents.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return;
    event.preventDefault();
    void shell.openExternal(url);
  });
  // 子 frame 导航闸（设计 2026-12-25 §5.7 / §5.13）：预览上下文（被导航 frame
  // 或父链含 momo-file://workspace/… 预览 frame，含页面自建嵌套 iframe）内只放行
  // 工作空间内 .html / .htm 目标；外链 / 其它 scheme / meta refresh / 嵌套 iframe
  // 指外网一律 preventDefault；插件面板等非预览 iframe 与主 frame 不介入。
  win.webContents.on('will-frame-navigate', (details) => {
    if (details.isMainFrame) return;
    const chain: string[] = [];
    let f = details.frame ?? details.initiator ?? null;
    while (f) {
      try {
        chain.push(f.url);
      } catch {
        /* frame 已销毁 */
      }
      f = f.parent;
    }
    if (!isAllowedPreviewNavigation(chain, details.url)) details.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    // window.open（含 renderer SafeAnchor 拦截器）统一转系统浏览器，不开新 BrowserWindow
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  // 状态持久化：close 时保存当前 bounds。getNormalBounds 在最大化期间返回
  // 「还原后的」窗口坐标，避免把全屏尺寸写进状态导致下次启动窗口撑满。
  win.on('close', (e) => {
    const bounds = win.getNormalBounds();
    saveWindowState({ ...bounds, maximized: win.isMaximized() });
    // 关闭协调器（spec 2026-12-29-system-tray Task 11）：窗口状态照旧先保存，
    // 再按设置决定缩回托盘 / 退出 / 弹询问（退出中或未装配时直接放行不拦截）
    handleWindowClose(win, e);
  });

  // Windows 会话结束（注销 / 关机，Task 11 + Ruling R-19）：置退出放行闩，与
  // before-quit 同口径——该事件先于 close 到达，不置位的话关闭拦截会吞掉系统
  // 退出。Electron 44 的类型面上两个事件都是 BaseWindow 事件（App 没有
  // session-end 事件），因此挂在主窗口上而非 app 上；主窗口唯一出生点是本文件，
  // 不会漏挂。两个都挂（R-19）：WM_ENDSESSION 之后 Electron 是否再经 close 事件
  // 没有把握，只置位、不 preventDefault——尊重用户关机选择
  win.on('query-session-end', () => markAppQuitting());
  win.on('session-end', () => markAppQuitting());

  // maximized 推送（自绘 titlebar 最大化按钮图标切换用，window-ipc/preload 消费）
  const sendMax = (): void => {
    win.webContents.send('window:maximized-changed', win.isMaximized());
  };
  win.on('maximize', sendMax);
  win.on('unmaximize', sendMax);

  win.once('ready-to-show', () => {
    win.show();
    logger.info('Window ready');
  });

  if (DEV_SERVER_URL) {
    void win.loadURL(DEV_SERVER_URL);
    win.webContents.openDevTools({ mode: 'detach' });
  } else {
    // Packaged: electron-builder copies the renderer build into resources/renderer/.
    // Dev (built, not packaged): the renderer lives at <repo>/renderer/dist/.
    // __dirname here is electron/dist/main/, so three `..` reaches the repo root.
    const rendererPath = app.isPackaged
      ? path.join(process.resourcesPath, 'renderer', 'index.html')
      : path.join(__dirname, '..', '..', '..', 'renderer', 'dist', 'index.html');
    void win.loadFile(rendererPath);
  }

  return win;
}
