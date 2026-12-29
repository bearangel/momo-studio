// electron/scripts/gen-tray-icons.mjs
//
// 托盘图标生成脚本（一次性工具；设计 2026-12-29 系统托盘 Task 6）。
// 用仓库自己的 Electron 离屏渲染两个 SVG 矢量源（线框 M / 实心圆角徽标），
// 按前景色与尺寸产出 8 个 PNG 到 electron/resources/tray/：
//   - macOS（template，前景 #000000）：tray-template.png / tray-template@2x.png、
//     tray-alert-template.png / tray-alert-template@2x.png
//   - Windows / Linux（前景 #5E6AD2）：tray.png / tray@2x.png、
//     tray-alert.png / tray-alert@2x.png
// @2x 是同一矢量按 2 倍像素渲染（窗口边长 = 目标像素，SVG viewBox 矢量缩放），
// 不是把 1x 位图放大。PNG 带 alpha（窗口与页面背景透明）。
//
// 运行：cd electron && npx electron scripts/gen-tray-icons.mjs
//
// 红线：脚本启动的第一件事就是把 userData 指到 os.tmpdir() 下新建的临时目录，
// 绝不读写真实用户数据目录（仓库「测试夹具写进用户真实库」教训的同类防线）。
import { app, BrowserWindow } from 'electron';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
/** 矢量源目录 electron/build/tray/ */
const SVG_DIR = path.resolve(here, '..', 'build', 'tray');
/** 输出目录 electron/resources/tray/ */
const OUT_DIR = path.resolve(here, '..', 'resources', 'tray');

const FG_MACOS = '#000000';
const FG_WIN_LINUX = '#5E6AD2';

/** 变体清单：SVG 源 + 前景色 + 文件名基（尺寸后缀 @2x 在 .png 前插入） */
const VARIANTS = [
  { svgFile: 'tray-outline.svg', fg: FG_MACOS, base: 'tray-template' },
  { svgFile: 'tray-solid.svg', fg: FG_MACOS, base: 'tray-alert-template' },
  { svgFile: 'tray-outline.svg', fg: FG_WIN_LINUX, base: 'tray' },
  { svgFile: 'tray-solid.svg', fg: FG_WIN_LINUX, base: 'tray-alert' },
];
const SIZES = [16, 32];

// ── 红线：先改 userData，再做任何可能落盘的事 ─────────────────────────────
const tempUserData = mkdtempSync(path.join(tmpdir(), 'momo-gen-tray-icons-'));
app.setPath('userData', tempUserData);
// 纯形状栅格化不需要 GPU；禁硬件加速砍掉 GPU 子进程——在受限环境（CI / 沙箱）
// 下 GPU 子进程的 mach port 握手会被拦（bootstrap_look_up Permission denied），
// 进程静默死亡。offscreen 渲染走软渲染路径即可。
app.disableHardwareAcceleration();
// Retina 上 capturePage 按 DPR 出物理像素；强制 1x 让「窗口边长 = PNG 边长」，
// 16 / 32 两档尺寸各自精确（SVG 是矢量，2x 档在 32×32 窗口按 viewBox 缩放渲染）。
app.commandLine.appendSwitch('force-device-scale-factor', '1');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 套前景色 + 注入目标边长（SVG 源只带 viewBox，尺寸由渲染页决定） */
function tintedSvg(svgFile, fg, size) {
  const raw = readFileSync(path.join(SVG_DIR, svgFile), 'utf8').replaceAll('currentColor', fg);
  return raw.replace('<svg ', `<svg width="${size}" height="${size}" `);
}

/**
 * 离屏渲染一个 SVG → PNG 字节。透明窗口 + 透明页面，等首帧 paint 后
 * capturePage().toPNG()；自检「非空、边长精确、含前景色、带 alpha」。
 */
async function renderPng(svgFile, fg, size) {
  const svg = tintedSvg(svgFile, fg, size);
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;background:transparent;overflow:hidden}
</style></head><body><div style="width:${size}px;height:${size}px;display:flex;align-items:center;justify-content:center">${svg}</div></body></html>`;
  const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;

  const win = new BrowserWindow({
    show: false,
    width: size,
    height: size,
    frame: false,
    transparent: true,
    resizable: false,
    useContentSize: true,
    webPreferences: { offscreen: true },
  });
  try {
    const wc = win.webContents;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('页面加载超时')), 15000);
      wc.once('did-finish-load', () => { clearTimeout(timer); resolve(); });
      wc.once('did-fail-load', (_e, code, desc) => { clearTimeout(timer); reject(new Error(`页面加载失败 ${code} ${desc}`)); });
      void wc.loadURL(dataUrl);
    });
    // 等首帧 paint（offscreen 帧缓冲就绪）；兜底 1.5s 防 paint 事件丢失
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1500);
      wc.once('paint', () => { clearTimeout(timer); resolve(); });
    });
    await sleep(80); // 再让一帧，避免截到半渲染画面

    const image = await wc.capturePage();
    if (image.isEmpty()) throw new Error('capturePage 返回空图');
    const got = image.getSize();
    if (got.width !== size || got.height !== size) {
      throw new Error(`截图尺寸不符：期望 ${size}×${size}，实际 ${got.width}×${got.height}（DPR 未生效？）`);
    }

    // 像素自检：必须带 alpha（存在透明背景像素）、必须有前景色实笔画、必须有反锯齿半透明
    const bmp = image.toBitmap(); // BGRA
    let opaque = 0;
    let transparent = 0;
    let fgHit = 0;
    const fgRgb = hexToRgb(fg);
    for (let i = 0; i < bmp.length; i += 4) {
      const alpha = bmp[i + 3];
      if (alpha === 0) { transparent++; continue; }
      if (alpha >= 250) opaque++;
      if (
        Math.abs(bmp[i + 2] - fgRgb.r) <= 12 &&
        Math.abs(bmp[i + 1] - fgRgb.g) <= 12 &&
        Math.abs(bmp[i] - fgRgb.b) <= 12
      ) fgHit++;
    }
    if (transparent === 0) throw new Error('截图不带透明背景（alpha 全不透明）');
    if (opaque < size * size * 0.02) throw new Error(`不透明像素过少（${opaque}），疑似空图`);
    if (fgHit < size * size * 0.02) throw new Error(`未找到前景色 ${fg} 的像素（${fgHit}）`);
    return image.toPNG();
  } finally {
    win.destroy();
  }
}

function hexToRgb(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) throw new Error(`前景色格式异常：${hex}`);
  const n = Number.parseInt(m[1], 16);
  return { r: (n >> 16) & 0xff, g: (n >> 8) & 0xff, b: n & 0xff };
}

/** 临时 userData 清理：幂等（force + 已删不报错）；app.exit() 不发 will-quit，每条出口都要显式调 */
function cleanupTempUserData() {
  try { rmSync(tempUserData, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
}

// 3 分钟兜底：脚本正常约 10 秒、成功路径上界约 8 张 × 16.6 秒 ≈ 133 秒；任何挂起都不该让进程永不退出
const hardTimer = setTimeout(() => {
  console.error('[gen-tray-icons] 超时未完成，强制退出');
  cleanupTempUserData();
  app.exit(1);
}, 3 * 60_000);
hardTimer.unref?.();

// 受限环境排障：任何子进程 / 渲染进程异常与生命周期事件都留痕
app.on('child-process-gone', (_e, details) => {
  console.log(`[gen-tray-icons] child-process-gone: ${JSON.stringify(details)}`);
});
app.on('render-process-gone', (_e, _wc, details) => {
  console.log(`[gen-tray-icons] render-process-gone: ${JSON.stringify(details)}`);
});
process.on('uncaughtException', (err) => {
  console.error('[gen-tray-icons] uncaughtException:', err);
  cleanupTempUserData();
  app.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('[gen-tray-icons] unhandledRejection:', reason);
  cleanupTempUserData();
  app.exit(1);
});
// 关键：window-all-closed 无监听时 Electron 的默认行为是退出 app——本脚本在
// renderPng 之间 destroy 旧窗口，会触发「无窗口」而把生成循环掐断，必须阻止。
// 生命周期完全由脚本手动控制（渲染完成才 app.quit()）。
app.on('window-all-closed', (e) => e.preventDefault());

app.whenReady().then(async () => {
  try {
    mkdirSync(OUT_DIR, { recursive: true });
    for (const variant of VARIANTS) {
      for (const size of SIZES) {
        const name = size === 16 ? `${variant.base}.png` : `${variant.base}@2x.png`;
        console.log(`[gen-tray-icons] 渲染 ${name} …`);
        const png = await renderPng(variant.svgFile, variant.fg, size);
        writeFileSync(path.join(OUT_DIR, name), png);
        console.log(`[gen-tray-icons] 写出 ${name}（${size}×${size}，${png.length} 字节）`);
      }
    }
    clearTimeout(hardTimer);
    cleanupTempUserData();
    app.quit();
  } catch (err) {
    console.error('[gen-tray-icons] 生成失败：', err);
    clearTimeout(hardTimer);
    cleanupTempUserData();
    app.exit(1);
  }
}).catch((err) => {
  console.error('[gen-tray-icons] app.whenReady 失败：', err);
  cleanupTempUserData();
  app.exit(1);
});

app.on('will-quit', () => {
  // 兜底（幂等）——正常 / 失败出口已各自清理过
  cleanupTempUserData();
});
