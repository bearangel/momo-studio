// electron/src/main/tray/tray-icons.ts
//
// 托盘图标资源解析与加载（设计 2026-12-29 系统托盘 Task 6）。
// 资源由 electron/scripts/gen-tray-icons.mjs 一次性生成到 electron/resources/tray/
// （8 个 PNG：两个 SVG 变体 × 前景色两套 × 尺寸两档），打包经 electron/package.json
// 的 build.extraResources 拷到 <resourcesPath>/tray。
//
// electron API 纪律：本模块只经 electron-access 的 loadElectronApis() 惰性取
// nativeImage，不静态 import 'electron' 值（import type 不产生运行时依赖）；
// 测试经 __setElectronApisForTest 注入假实现（先例 agent/agent-op-confirm.ts）。
import path from 'node:path';
import type { NativeImage } from 'electron';
import { loadElectronApis } from '../electron-access';
import type { TrayImage } from './tray-types';

/**
 * dev / vitest 的图标目录：源码在 src/main/tray/、编译后在 dist/main/tray/
 * （rootDir=src、outDir=dist，相对深度相同），向上三层到 electron/ 再落 resources/tray。
 * 与 skill/skill-archive-base.ts 的 resolveBuiltinSkillsDir 同款模式。
 */
const DEV_TRAY_DIR = path.join(__dirname, '..', '..', '..', 'resources', 'tray');

/** 解析托盘图标目录：packaged → <resourcesPath>/tray；否则 electron/resources/tray */
export function resolveTrayIconDir(isPackaged: boolean, resourcesPath: string): string {
  if (isPackaged) return path.join(resourcesPath, 'tray');
  return DEV_TRAY_DIR;
}

/** 按平台给托盘图标文件名：darwin 用 template 命名（菜单栏自适应明暗），其它平台普通命名 */
export function trayIconFileName(image: TrayImage, platform: NodeJS.Platform): string {
  if (platform === 'darwin') {
    return image === 'alert' ? 'tray-alert-template.png' : 'tray-template.png';
  }
  return image === 'alert' ? 'tray-alert.png' : 'tray.png';
}

/**
 * 加载托盘两张图（常态 / 提醒）；@2x 由 Electron 按文件命名约定自动挂为 2x 表示。
 * darwin 两张都 setTemplateImage(true)——template 图由系统按菜单栏明暗着色，
 * 前景必须用纯黑（生成脚本已按 #000000 出图）；其它平台不做 template 处理。
 */
export function loadTrayImages(platform: NodeJS.Platform, dir: string): Record<TrayImage, NativeImage> {
  const { nativeImage } = loadElectronApis();
  if (!nativeImage) {
    throw new Error('nativeImage 不可用（electron API 未就绪），无法加载托盘图标');
  }
  const load = (image: TrayImage): NativeImage => {
    const file = path.join(dir, trayIconFileName(image, platform));
    const img = nativeImage.createFromPath(file);
    // createFromPath 对缺失 / 不可读 / 非法路径不抛、返回空图（Electron 文档口径）——
    // 不判空托盘就会带着空白图标起来；这是打包版资源缺失时唯一的运行时防线
    if (img.isEmpty()) {
      throw new Error(`托盘图标文件缺失或无法读取：${file}`);
    }
    if (platform === 'darwin') img.setTemplateImage(true);
    return img;
  };
  return { normal: load('normal'), alert: load('alert') };
}
