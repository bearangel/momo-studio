// electron/tests/tray/tray-icons.test.ts
//
// 托盘图标资源与加载（设计 2026-12-29 系统托盘 Task 6）：
// ① resolveTrayIconDir——dev / vitest 落 electron/resources/tray（源码在 src/main/tray/、
//    编译后在 dist/main/tray/，向上三层到 electron/），packaged 落 <resourcesPath>/tray；
// ② trayIconFileName——按平台给文件名（darwin template 命名）；
// ③ 资源锁——8 个 PNG 存在、PNG 签名、尺寸 1x 16×16 / @2x 32×32（自解析 IHDR，字节 16–23）；
// ④ loadTrayImages——darwin 两张图都 setTemplateImage(true)、其它平台不调
//    （nativeImage 经 __setElectronApisForTest 注入假实现——vi.mock 拦不到 raw require）。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import type { NativeImage } from 'electron';
import { resolveTrayIconDir, trayIconFileName, loadTrayImages } from '../../src/main/tray/tray-icons';
import { __setElectronApisForTest } from '../../src/main/electron-access';

/** 本测试文件在 electron/tests/tray/，向上两层即 electron/（锁资源与 dev 解析共用） */
const ELECTRON_ROOT = path.resolve(__dirname, '..', '..');
/** 资源目录（磁盘上的真实 PNG 所在） */
const TRAY_RES_DIR = path.join(ELECTRON_ROOT, 'resources', 'tray');

/** 8 个文件的逐字清单：文件名 → 期望边长（1x 16 / @2x 32） */
const EXPECTED_FILES: Array<[string, number]> = [
  ['tray-template.png', 16],
  ['tray-template@2x.png', 32],
  ['tray-alert-template.png', 16],
  ['tray-alert-template@2x.png', 32],
  ['tray.png', 16],
  ['tray@2x.png', 32],
  ['tray-alert.png', 16],
  ['tray-alert@2x.png', 32],
];

/** PNG 签名（8 字节魔数） */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * 解析 PNG IHDR 拿宽高：签名 8 字节之后是 IHDR 块——4 字节长度 + 'IHDR' +
 * 宽 4 字节 + 高 4 字节（大端），即文件字节 16–23。
 */
function readPngSize(buf: Buffer): { width: number; height: number } {
  // IHDR 紧跟签名（字节 12–16），偏移表才算得对
  if (buf.subarray(12, 16).toString('ascii') !== 'IHDR') {
    throw new Error('PNG 首块不是 IHDR——偏移约定失效');
  }
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

describe('resolveTrayIconDir', () => {
  it('resolveTrayIconDir：dev 落 electron/resources/tray，packaged 落 <resourcesPath>/tray', () => {
    // dev / vitest：__dirname 在 src/main/tray（vitest）或 dist/main/tray（dev electron），
    // 两者相对深度相同——向上三层都是 electron/，再落 resources/tray
    expect(resolveTrayIconDir(false, '/unused/Resources')).toBe(path.join(ELECTRON_ROOT, 'resources', 'tray'));
    // packaged：只由 resourcesPath 决定，第一个参数之外不做任何拼接花样
    expect(resolveTrayIconDir(true, '/Applications/Momo.app/Contents/Resources')).toBe(
      path.join('/Applications/Momo.app/Contents/Resources', 'tray'),
    );
  });
});

describe('trayIconFileName', () => {
  it('trayIconFileName 按平台给文件名', () => {
    // darwin：template 命名（macOS 菜单栏自适应明暗）
    expect(trayIconFileName('normal', 'darwin')).toBe('tray-template.png');
    expect(trayIconFileName('alert', 'darwin')).toBe('tray-alert-template.png');
    // Windows / Linux：普通命名
    expect(trayIconFileName('normal', 'win32')).toBe('tray.png');
    expect(trayIconFileName('alert', 'win32')).toBe('tray-alert.png');
    expect(trayIconFileName('normal', 'linux')).toBe('tray.png');
    expect(trayIconFileName('alert', 'linux')).toBe('tray-alert.png');
  });
});

describe('资源锁：8 个 PNG', () => {
  it('八个 PNG 存在、PNG 签名、尺寸：1x 16×16、@2x 32×32', () => {
    expect(existsSync(TRAY_RES_DIR)).toBe(true);
    for (const [name, expected] of EXPECTED_FILES) {
      const file = path.join(TRAY_RES_DIR, name);
      expect(existsSync(file), `${name} 不存在（先跑 cd electron && npx electron scripts/gen-tray-icons.mjs）`).toBe(true);
      const buf = readFileSync(file);
      // PNG 签名
      expect(buf.subarray(0, 8).equals(PNG_SIGNATURE), `${name} 不是 PNG（签名不符）`).toBe(true);
      // IHDR 尺寸（字节 16–23；readPngSize 内部先核对字节 12–16 是 'IHDR'）
      const { width, height } = readPngSize(buf);
      expect(width, `${name} 宽`).toBe(expected);
      expect(height, `${name} 高`).toBe(expected);
      // IHDR colorType = 6（RGBA）——生成物必须带 alpha 通道
      expect(buf[25], `${name} IHDR colorType 应为 6（RGBA）`).toBe(6);
    }
  });
});

/** 记录调用的 nativeImage 假件：记录 setTemplateImage 的全部实参；empty 模拟空图（缺失 / 不可读路径的真实形态） */
class FakeNativeImage {
  readonly templateCalls: boolean[] = [];
  constructor(private readonly empty = false) {}
  isEmpty(): boolean {
    return this.empty;
  }
  setTemplateImage(isTemplate: boolean): void {
    this.templateCalls.push(isTemplate);
  }
}

describe('loadTrayImages', () => {
  /** createFromPath 收到的路径序列（按调用顺序） */
  let createdPaths: string[] = [];
  /** createFromPath 返回的假件序列（与 createdPaths 同序） */
  let fakeImages: FakeNativeImage[] = [];

  beforeEach(() => {
    createdPaths = [];
    fakeImages = [];
    __setElectronApisForTest({
      nativeImage: {
        createFromPath(p: string): NativeImage {
          const fake = new FakeNativeImage();
          createdPaths.push(p);
          fakeImages.push(fake);
          return fake as unknown as NativeImage;
        },
      },
    });
  });

  afterEach(() => {
    __setElectronApisForTest(null); // 还原真实探测（不泄漏到同进程其他测试文件）
  });

  it('loadTrayImages 在 darwin 上对两张图都调 setTemplateImage(true)，其它平台不调', () => {
    // darwin：template 两张，路径按 normal → alert
    const mac = loadTrayImages('darwin', '/icons');
    expect(createdPaths).toEqual([path.join('/icons', 'tray-template.png'), path.join('/icons', 'tray-alert-template.png')]);
    expect(fakeImages[0]!.templateCalls).toEqual([true]);
    expect(fakeImages[1]!.templateCalls).toEqual([true]);
    expect(Object.keys(mac).sort()).toEqual(['alert', 'normal']);

    // win32：不调 setTemplateImage
    createdPaths = [];
    fakeImages = [];
    loadTrayImages('win32', '/icons');
    expect(createdPaths).toEqual([path.join('/icons', 'tray.png'), path.join('/icons', 'tray-alert.png')]);
    expect(fakeImages[0]!.templateCalls).toEqual([]);
    expect(fakeImages[1]!.templateCalls).toEqual([]);

    // linux 同形：不调
    createdPaths = [];
    fakeImages = [];
    loadTrayImages('linux', '/icons');
    expect(createdPaths).toEqual([path.join('/icons', 'tray.png'), path.join('/icons', 'tray-alert.png')]);
    expect(fakeImages[0]!.templateCalls).toEqual([]);
    expect(fakeImages[1]!.templateCalls).toEqual([]);
  });

  it('nativeImage 不可用时抛错（fail fast，不让托盘带着空图标起来）', () => {
    __setElectronApisForTest({}); // electron API 未就绪的形态
    expect(() => loadTrayImages('darwin', '/icons')).toThrow(/nativeImage/);
  });

  it('空图 fail-fast：目录 / 文件缺失时抛带路径的中文错误，不静默返回空图', () => {
    // 真实 electron 的 createFromPath 对缺失 / 不可读路径不抛、返回空图——假件模拟该形态
    const fake = new FakeNativeImage(true);
    __setElectronApisForTest({
      nativeImage: { createFromPath: () => fake as unknown as NativeImage },
    });
    // 期望路径经 path.join 拼（Windows 上分隔符是反斜杠——子串断言两侧必须同构）
    expect(() => loadTrayImages('darwin', '/missing/dir')).toThrow(
      `托盘图标文件缺失或无法读取：${path.join('/missing/dir', 'tray-template.png')}`,
    );
    // 非 darwin 平台同防（文件名不同）
    expect(() => loadTrayImages('win32', '/missing/dir')).toThrow(
      `托盘图标文件缺失或无法读取：${path.join('/missing/dir', 'tray.png')}`,
    );
  });
});
