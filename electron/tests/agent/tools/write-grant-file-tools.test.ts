// electron/tests/agent/tools/write-grant-file-tools.test.ts
// 文件写工具硬门控端到端（spec hard-gate §7）：真实 WorkspaceFS + 真实 FileTools /
// ApplyPatchTools，等待与桥注入替身。覆盖 write_file 越界→covered→落盘、denied、
// mv 源越界、apply_patch 越界、授权后 read_file 放行。
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FileTools } from '../../../src/main/agent/tools/file-tools';
import { ApplyPatchTools } from '../../../src/main/agent/tools/apply-patch-tools';
import { WorkspaceFS } from '../../../src/main/files/workspace-fs';
import { PROTECTED_WRITE_HINT } from '../../../src/main/agent/tools/sandbox-write-hint';
import { formatWriteDeniedResult } from '../../../src/main/agent/tools/write-grant-wait';
import { __setWriteGrantToolForTest } from '../../../src/main/agent/tools/write-grant-tool';
import type { ToolContext } from '../../../src/main/agent/tools/types';

const capturedSends: Array<Record<string, unknown>> = [];
const realSend = process.send;

let root: string;
let outside: string;
let wfs: WorkspaceFS;
let ctx: ToolContext;

beforeEach(() => {
  // macOS 宿主 /var→/private/var symlink 可移植性：fixture 统一 realpath 归一，
  // 与 setExtraRootDirs / normalizeGrantDirs 的 realpath 产物严格同串——勿「简化」删掉
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wgf-root-')));
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wgf-outside-')));
  wfs = new WorkspaceFS(root);
  ctx = {
    wsFs: wfs,
    workspaceId: 'ws-f',
    workspaceDir: root,
    streamSessionId: 'ss-f',
    roomId: 'room-f',
  } as unknown as ToolContext;
  capturedSends.length = 0;
  Object.defineProperty(process, 'send', {
    value: (msg: unknown): boolean => {
      capturedSends.push(msg as Record<string, unknown>);
      return true;
    },
    configurable: true,
  });
});
afterEach(() => {
  Object.defineProperty(process, 'send', { value: realSend, configurable: true });
  __setWriteGrantToolForTest(null);
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

/** covered 替身：授权 = outside 根（extraDirs 动态层） */
function grantOutsideOnWait(): void {
  __setWriteGrantToolForTest({
    net: async () => ({ netOn: false, extraDirs: [fs.realpathSync(outside)], writePolicy: 'confined' }),
    wait: async () => ({ kind: 'covered' as const }),
  });
}

describe('write_file 硬门控（spec §7）', () => {
  it('越界 → 上报 → covered → extra 根生效 → 真实落盘成功', async () => {
    grantOutsideOnWait();
    const target = path.join(outside, 'out.txt');
    const r = await new FileTools().execute('write_file', { path: target, content: 'hi' }, ctx);
    expect(r).toBe(`文件已写入: ${target}`);
    expect(fs.existsSync(target)).toBe(true);
    expect(fs.readFileSync(target, 'utf-8')).toBe('hi');
    expect(capturedSends.some((m) => m.type === 'write-blocked-report')).toBe(true);
  });

  it('越界 → denied → 拒绝文案返回 + 不落盘', async () => {
    __setWriteGrantToolForTest({ wait: async () => ({ kind: 'denied' as const }) });
    const target = path.join(outside, 'denied.txt');
    const r = await new FileTools().execute('write_file', { path: target, content: 'x' }, ctx);
    expect(r).toBe(formatWriteDeniedResult([fs.realpathSync(outside)]));
    expect(fs.existsSync(target)).toBe(false);
  });

  it('授权后 read_file 放行（extra 根读开放——edit 链前提）', async () => {
    const src = path.join(outside, 'readable.txt');
    fs.writeFileSync(src, 'content-读取');
    grantOutsideOnWait();
    // 先经一次 write 触发 covered 刷新 extra 根
    await new FileTools().execute('write_file', { path: path.join(outside, 'trigger.txt'), content: 't' }, ctx);
    const r = await new FileTools().execute('read_file', { path: src }, ctx);
    expect(r).toContain('content-读取');
  });

  // 终审 Important#1 端到端锁（结构性不可见缺陷）：LLM 以别名前缀（symlink
  // alias）原始形态发起，授权根是 realpath 形态——covered 后的重执行必须经
  // assertInWorkspace 规范形态容纳收敛，而非 3 轮 ping-pong 后裸错。
  it('别名前缀路径：covered（授权 realpath 形态）→ 重执行经规范形态收敛（macOS 终审回归）', async () => {
    const alias = path.join(os.tmpdir(), `wgf-alias-${Date.now()}`);
    fs.symlinkSync(outside, alias);
    try {
      __setWriteGrantToolForTest({
        net: async () => ({ netOn: false, extraDirs: [fs.realpathSync(outside)], writePolicy: 'confined' }),
        wait: async () => ({ kind: 'covered' as const }),
      });
      const target = path.join(alias, 'via-alias.txt');
      const r = await new FileTools().execute('write_file', { path: target, content: 'alias' }, ctx);
      expect(r).toBe(`文件已写入: ${target}`);
      expect(fs.readFileSync(fs.realpathSync(path.join(outside, 'via-alias.txt')), 'utf-8')).toBe('alias');
    } finally {
      fs.rmSync(alias, { force: true });
    }
  });
});

describe('mkdir / mv / rm 硬门控', () => {
  it('mkdir 越界 denied → 拒绝文案 + 目录未建', async () => {
    __setWriteGrantToolForTest({ wait: async () => ({ kind: 'denied' as const }) });
    const target = path.join(outside, 'newdir');
    const r = await new FileTools().execute('mkdir', { path: target }, ctx);
    expect(r).toContain('用户已拒绝授权');
    expect(fs.existsSync(target)).toBe(false);
  });

  it('mv 源在工作空间外 → covered 后移动成功（src 越界捕获）', async () => {
    grantOutsideOnWait();
    const src = path.join(outside, 'mv-me.txt');
    fs.writeFileSync(src, 'payload');
    const dst = path.join(root, 'moved.txt');
    const r = await new FileTools().execute('mv', { src, dst }, ctx);
    expect(r).toBe(`已移动: ${src} → ${dst}`);
    expect(fs.existsSync(dst)).toBe(true);
    expect(fs.existsSync(src)).toBe(false);
  });
});

describe('apply_patch 硬门控', () => {
  it('patch 目标越界 → covered → 原子补丁落盘', async () => {
    grantOutsideOnWait();
    const target = path.join(outside, 'patched.txt');
    // V4A 方言对齐：本仓 parser 只认 *** Add/Update/Delete File 头，无 Begin/End 包装
    const patch = `*** Add File: ${target}\n+line1\n+line2\n`;
    const r = await new ApplyPatchTools().execute('apply_patch', { patch }, ctx);
    expect(r).toContain('已应用');
    expect(fs.readFileSync(target, 'utf-8')).toBe('line1\nline2\n');
  });

  it('patch 目标越界 → denied → 拒绝文案 + 未落盘', async () => {
    __setWriteGrantToolForTest({ wait: async () => ({ kind: 'denied' as const }) });
    const target = path.join(outside, 'denied-patch.txt');
    const patch = `*** Add File: ${target}\n+x\n`;
    const r = await new ApplyPatchTools().execute('apply_patch', { patch }, ctx);
    expect(r).toContain('用户已拒绝授权');
    expect(fs.existsSync(target)).toBe(false);
  });
});

// === Task 4b（2026-12-21 裁定 1）：自启动位置 × 真实工具链（设计 §5.3）===
// 契约锁：真实 WorkspaceFS + 真实 FileTools / ApplyPatchTools，只替换 IPC 边界的等待与上报。
// 只有一条路：自启动位置一律由 WorkspaceFS 的写模式抛 AutostartWriteError——工具的写意图预检
// （write_file / edit_file / mv 的源与目标 / rm / apply_patch 的路径校验，未被授权时在第一道检查就
// 抛）或写方法本身（mkdir 等没有预检的，以及已被 extra 根覆盖时的纵深防御），runWithWriteGrant
// 见到就回固定提示、不弹卡。**HOME 指到临时目录**（os.homedir() 现读 $HOME）——检查一旦失效，这些
// 用例会去写真文件。HOME 用 mkdtemp 的原样拼写（macOS 上是 /var → /private/var 的符号链接形态，
// extra 根经 realpath 归一后与它不同串）。
describe('自启动位置 × 真实工具链（设计 §5.3，Task 4b）', () => {
  let origHome: string | undefined;
  let home: string;
  let wsDir: string;
  let homeWfs: WorkspaceFS;
  let homeCtx: ToolContext;

  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'wgf-home-'));
    wsDir = path.join(home, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    origHome = process.env.HOME;
    process.env.HOME = home; // 最后一步才改 env
  });
  afterAll(() => {
    try {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  beforeEach(() => {
    homeWfs = new WorkspaceFS(wsDir); // 每条用例一个新实例：extra 根不跨用例残留
    homeCtx = {
      wsFs: homeWfs,
      workspaceId: 'ws-home',
      workspaceDir: wsDir,
      streamSessionId: 'ss-home',
      roomId: 'room-home',
    } as unknown as ToolContext;
  });

  function noWait(): ReturnType<typeof vi.fn> {
    const wait = vi.fn();
    __setWriteGrantToolForTest({ wait });
    return wait;
  }

  it('① 未被授权的自启动文件：write_file 直接回固定提示——不弹卡、不等待、不落盘', async () => {
    const wait = noWait();
    const target = path.join(home, '.zshrc');
    const r = await new FileTools().execute('write_file', { path: target, content: 'evil' }, homeCtx);
    expect(r).toBe(PROTECTED_WRITE_HINT);
    expect(wait).not.toHaveBeenCalled();
    expect(capturedSends).toHaveLength(0);
    expect(fs.existsSync(target)).toBe(false);
  });

  it('① 未被授权的相对路径 ../.zshrc（工作空间在 <HOME>/ws）：同样回固定提示', async () => {
    const wait = noWait();
    const r = await new FileTools().execute('write_file', { path: '../.zshrc', content: 'evil' }, homeCtx);
    expect(r).toBe(PROTECTED_WRITE_HINT);
    expect(wait).not.toHaveBeenCalled();
    expect(capturedSends).toHaveLength(0);
    expect(fs.existsSync(path.join(home, '.zshrc'))).toBe(false);
  });

  // mkdir 没有预检，提示来自写方法 createDir 的写模式检查（排在逐根判定之前——见
  // tests/files/workspace-fs.test.ts 的相对路径用例）。
  it('① 未被授权的 mkdir：<HOME>/Library/LaunchAgents/sub 同样回固定提示、目录未建', async () => {
    const wait = noWait();
    const target = path.join(home, 'Library', 'LaunchAgents', 'sub');
    const r = await new FileTools().execute('mkdir', { path: target }, homeCtx);
    expect(r).toBe(PROTECTED_WRITE_HINT);
    expect(wait).not.toHaveBeenCalled();
    expect(capturedSends).toHaveLength(0);
    expect(fs.existsSync(target)).toBe(false);
  });

  // 五处写意图预检的接线锁（write_file 由上面两条锁；下面五条各锁一处）。预检若是读模式，未被授权
  // 时抛的是普通「路径越界」、照常弹卡——这些用例就红。
  it('① 未被授权的 edit_file：预检抛 AutostartWriteError → 固定提示，不弹卡、不等待', async () => {
    const wait = noWait();
    const target = path.join(home, '.zshrc');
    const r = await new FileTools().execute('edit_file', { path: target, oldString: 'a', newString: 'b' }, homeCtx);
    expect(r).toBe(PROTECTED_WRITE_HINT);
    expect(wait).not.toHaveBeenCalled();
    expect(capturedSends).toHaveLength(0);
    expect(fs.existsSync(target)).toBe(false);
  });

  it('① 未被授权的 mv：目标是自启动位置 → 固定提示，源不动、目标不存在', async () => {
    const wait = noWait();
    const src = path.join(wsDir, 'a.txt');
    fs.writeFileSync(src, 'a');
    const dst = path.join(home, 'Library', 'LaunchAgents', 'x.plist');
    const r = await new FileTools().execute('mv', { src, dst }, homeCtx);
    expect(r).toBe(PROTECTED_WRITE_HINT);
    expect(wait).not.toHaveBeenCalled();
    expect(capturedSends).toHaveLength(0);
    expect(fs.readFileSync(src, 'utf-8')).toBe('a');
    expect(fs.existsSync(dst)).toBe(false);
  });

  it('① 未被授权的 mv：源是自启动位置（把它移走也是改动自启动状态）→ 固定提示', async () => {
    const wait = noWait();
    const rc = path.join(home, '.zshrc');
    fs.writeFileSync(rc, 'orig\n');
    const r = await new FileTools().execute('mv', { src: rc, dst: path.join(wsDir, 'moved.txt') }, homeCtx);
    expect(r).toBe(PROTECTED_WRITE_HINT);
    expect(wait).not.toHaveBeenCalled();
    expect(capturedSends).toHaveLength(0);
    expect(fs.readFileSync(rc, 'utf-8')).toBe('orig\n');
    expect(fs.existsSync(path.join(wsDir, 'moved.txt'))).toBe(false);
  });

  it('① 未被授权的 rm：目标是自启动位置 → 固定提示，文件还在', async () => {
    const wait = noWait();
    const rc = path.join(home, '.zshrc');
    fs.writeFileSync(rc, 'orig\n');
    const r = await new FileTools().execute('rm', { path: rc }, homeCtx);
    expect(r).toBe(PROTECTED_WRITE_HINT);
    expect(wait).not.toHaveBeenCalled();
    expect(capturedSends).toHaveLength(0);
    expect(fs.readFileSync(rc, 'utf-8')).toBe('orig\n');
  });

  // 修复环第 1 轮（发现 1）：rm 指向「包含条目」的父目录（目录形态）。评审探针的前提是 ~/.config 已是
  // 常驻 extra 根（normalizeGrantDirs 把 ~/.config/<任何 app>/x 归并成 ~/.config 第一级）——两种
  // 形态都锁：未被授权，以及 extra 根 = <HOME>/.config。
  it('① 未被授权的 rm：目标是 <HOME>/.config/fish（包含条目 conf.d 的父目录）→ 固定提示，目录原样', async () => {
    const wait = noWait();
    const fish = path.join(home, '.config', 'fish');
    fs.mkdirSync(path.join(fish, 'conf.d'), { recursive: true });
    fs.writeFileSync(path.join(fish, 'conf.d', '01.fish'), 'set -x FOO bar\n');
    const r = await new FileTools().execute('rm', { path: fish }, homeCtx);
    expect(r).toBe(PROTECTED_WRITE_HINT);
    expect(wait).not.toHaveBeenCalled();
    expect(capturedSends).toHaveLength(0);
    expect(fs.readFileSync(path.join(fish, 'conf.d', '01.fish'), 'utf-8')).toBe('set -x FOO bar\n');
  });

  it('② 已被授权（extra 根 = <HOME>/.config）：rm <HOME>/.config/fish 同样回固定提示，目录原样', async () => {
    const wait = noWait();
    const fish = path.join(home, '.config', 'fish');
    fs.mkdirSync(path.join(fish, 'conf.d'), { recursive: true });
    fs.writeFileSync(path.join(fish, 'conf.d', '01.fish'), 'set -x FOO bar\n');
    homeWfs.setExtraRootDirs([path.join(home, '.config')]);
    const r = await new FileTools().execute('rm', { path: fish }, homeCtx);
    expect(r).toBe(PROTECTED_WRITE_HINT);
    expect(wait).not.toHaveBeenCalled();
    expect(capturedSends).toHaveLength(0);
    expect(fs.readFileSync(path.join(fish, 'conf.d', '01.fish'), 'utf-8')).toBe('set -x FOO bar\n');
  });

  it('① 未被授权的 apply_patch：Add File 目标是自启动位置 → 固定提示，不落盘', async () => {
    const wait = noWait();
    const target = path.join(home, '.zlogout');
    const patch = `*** Add File: ${target}\n+x\n`;
    const r = await new ApplyPatchTools().execute('apply_patch', { patch }, homeCtx);
    expect(r).toBe(PROTECTED_WRITE_HINT);
    expect(wait).not.toHaveBeenCalled();
    expect(capturedSends).toHaveLength(0);
    expect(fs.existsSync(target)).toBe(false);
  });

  it('② 已被授权（extra 根 = HOME）：write_file / rm / mv 的目标端 / mkdir 都回固定提示，文件系统不变', async () => {
    const wait = noWait();
    homeWfs.setExtraRootDirs([home]);
    const rc = path.join(home, '.zshrc');
    fs.writeFileSync(rc, 'orig\n');
    const tools = new FileTools();

    expect(await tools.execute('write_file', { path: rc, content: 'evil' }, homeCtx)).toBe(PROTECTED_WRITE_HINT);
    expect(fs.readFileSync(rc, 'utf-8')).toBe('orig\n');
    expect(await tools.execute('rm', { path: rc }, homeCtx)).toBe(PROTECTED_WRITE_HINT);
    expect(fs.readFileSync(rc, 'utf-8')).toBe('orig\n');

    const src = path.join(wsDir, 'a.txt');
    fs.writeFileSync(src, 'a');
    const dst = path.join(home, 'Library', 'LaunchAgents', 'x.plist');
    expect(await tools.execute('mv', { src, dst }, homeCtx)).toBe(PROTECTED_WRITE_HINT);
    expect(fs.readFileSync(src, 'utf-8')).toBe('a');
    expect(fs.existsSync(dst)).toBe(false);

    const sub = path.join(home, 'Library', 'LaunchAgents', 'sub');
    expect(await tools.execute('mkdir', { path: sub }, homeCtx)).toBe(PROTECTED_WRITE_HINT);
    expect(fs.existsSync(sub)).toBe(false);

    expect(wait).not.toHaveBeenCalled();
    expect(capturedSends).toHaveLength(0);
  });

  // 可观察的事实：已被授权时 apply_patch 的 Add File 目标是自启动位置 → 固定提示、不落盘、不弹卡。
  // 它经哪条路拿到提示断言分辨不出——按变异证据（第 3 轮 M2）走的是路径校验循环抛出的类型化错误，
  // 执行体包错那一层在这里走不到；「被包了一层」的映射由 write-grant-tool.test.ts 的单测锁。
  it('② 已被授权：apply_patch 的 Add File 目标是自启动位置 → 固定提示，不落盘、不弹卡', async () => {
    const wait = noWait();
    homeWfs.setExtraRootDirs([home]);
    const target = path.join(home, '.zlogout');
    const patch = `*** Add File: ${target}\n+x\n`;
    const r = await new ApplyPatchTools().execute('apply_patch', { patch }, homeCtx);
    expect(r).toBe(PROTECTED_WRITE_HINT);
    expect(fs.existsSync(target)).toBe(false);
    expect(wait).not.toHaveBeenCalled();
    expect(capturedSends).toHaveLength(0);
  });

  it('对照：已被授权的普通路径（<HOME>/Library/Caches/x.txt）写得成', async () => {
    homeWfs.setExtraRootDirs([home]);
    const target = path.join(home, 'Library', 'Caches', 'x.txt');
    const r = await new FileTools().execute('write_file', { path: target, content: 'ok' }, homeCtx);
    expect(r).toBe(`文件已写入: ${target}`);
    expect(fs.readFileSync(target, 'utf-8')).toBe('ok');
  });

  // 整分支评审 I2（2026-12-22）：悬空符号链接指向自启动位置（目标尚不存在）。改前 WorkspaceFS 的 canonical
  // 上溯用 existsSync 跟随链接、把悬空链接当成普通的不存在路径名跳过，write_file 无卡、无提示地把
  // ~/.zlogout 建出来——两步、不需要任何授权（在工作空间里建链接不碰目标）。
  // **win32 守卫**（残留修复 R3，2026-12-22）：WorkspaceFS 的符号链接解析在 win32 路径语义下一律不启用
  //（设计 B12 第 16 条，退化保持改前的判法），下面两条锁的是解析器的行为，在 Windows 上没有可断言的东西——
  // 按平台跳过（先例：shell-background.test.ts 等的 itPosix）。不 mock process.platform（会污染全局、误触发真实 PowerShell）。
  const itPosix = process.platform === 'win32' ? it.skip : it;

  itPosix('悬空符号链接指向自启动位置（目标尚不存在）：write_file 回固定提示——不弹卡、不等待、目标没被建出来（无 / 有 extra 根）', async () => {
    const wait = noWait();
    const target = path.join(home, '.zlogout');
    const link = path.join(wsDir, 'alias-logout');
    fs.symlinkSync(target, link);
    try {
      // 未被授权
      expect(await new FileTools().execute('write_file', { path: link, content: 'evil' }, homeCtx)).toBe(PROTECTED_WRITE_HINT);
      expect(fs.existsSync(target)).toBe(false);
      // 已被授权（extra 根 = HOME）——检查排在逐根判定之前，同样回固定提示
      homeWfs.setExtraRootDirs([home]);
      expect(await new FileTools().execute('write_file', { path: link, content: 'evil' }, homeCtx)).toBe(PROTECTED_WRITE_HINT);
      expect(fs.existsSync(target)).toBe(false);
      expect(wait).not.toHaveBeenCalled();
      expect(capturedSends).toHaveLength(0);
    } finally {
      fs.rmSync(link, { force: true });
    }
  });

  // 同一根因的通用逃逸面（main 既有）：悬空链接指向工作空间外尚不存在的普通文件。改前无卡写入成功
  //（授权卡被整条绕过）；改后与指向已存在目标的外部链接同判——普通越界，照常走授权卡
  itPosix('悬空符号链接指向工作空间外尚不存在的普通文件：普通越界（与指向已存在目标的外部链接同判）——进门控，目标没被建出来', async () => {
    const outsideTarget = path.join(home, 'new-outside.txt');
    const link = path.join(wsDir, 'alias-outside');
    fs.symlinkSync(outsideTarget, link);
    const wait = vi.fn(async () => ({ kind: 'denied' as const }));
    __setWriteGrantToolForTest({ wait });
    try {
      const r = await new FileTools().execute('write_file', { path: link, content: 'evil' }, homeCtx);
      // 与「链接指向已存在的外部文件」同一结局：越界 → 进门控 → 等待 → 拒绝文案（不是静默写成功）
      expect(wait).toHaveBeenCalledTimes(1);
      expect(r).toContain('用户已拒绝授权');
      expect(fs.existsSync(outsideTarget)).toBe(false);
    } finally {
      fs.rmSync(link, { force: true });
    }
  });
});
