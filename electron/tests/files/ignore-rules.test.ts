// electron/tests/files/ignore-rules.test.ts
//
// 忽略规则与多仓嵌套 `.gitignore` 栈单元测试（spec §4.2.2 & 附录 A R3）：
// 1. 固定隐藏与默认黑名单目录（`.git*` 排除 `.github` + 18 个默认目录，不误伤同名普通文件）；
// 2. 路径段快速过滤（供 fs.watch 原始事件丢弃）；
// 3. 多仓嵌套 `.gitignore` 栈、子树隔离、跨层否定 unignore、乱序栈帧与路径规整；
// 4. 超大 `.gitignore`（> 256 KiB）、非普通文件、坏权限安全跳过；
// 5. eSafeNet 密文自检：direct 跳过回调、proxy 代理明文解析、代理异常/仍密文安全降级。
// 全部使用真实临时目录与真实 fs，不 mock 文件系统。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_IGNORE_DIR_NAMES,
  GITIGNORE_MAX_BYTES,
  hasAlwaysIgnoredPathSegment,
  isAlwaysHiddenEntry,
  isIgnoredByLayers,
  loadGitignoreLayer,
  type GitignoreLayer,
} from '../../src/main/files/index/ignore-rules';

// 真实亿赛通密文容器魔数头（与 cipher-detect.test.ts 同源）
const CIPHER_HEAD = Buffer.from(
  '62142365DA00260100000001452D536166654E65740000004C4F434B',
  'hex',
);

const EXPECTED_18_IGNORE_DIRS = [
  'node_modules',
  'target',
  'dist',
  'build',
  'out',
  'logs',
  '.gradle',
  '.idea',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  '.parcel-cache',
  '__pycache__',
  '.venv',
  'venv',
  'vendor',
  '.momo-scratch',
] as const;

let tmpDir: string;
const chmodRestorePaths: string[] = [];

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-ignore-rules-'));
  chmodRestorePaths.length = 0;
});

afterEach(() => {
  // 还原测试过程中修改过权限的文件/目录，避免 rmSync 清理失败
  for (let i = chmodRestorePaths.length - 1; i >= 0; i--) {
    const p = chmodRestorePaths[i]!;
    try {
      fs.chmodSync(p, 0o700);
    } catch {
      // 忽略已删除路径
    }
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** 在临时目录内写入文件（自动建父目录） */
function writeFile(relPath: string, content: string | Buffer): string {
  const abs = path.join(tmpDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

describe('DEFAULT_IGNORE_DIR_NAMES 与 isAlwaysHiddenEntry', () => {
  it('DEFAULT_IGNORE_DIR_NAMES 精确包含规定的 18 个目录名', () => {
    expect(DEFAULT_IGNORE_DIR_NAMES.size).toBe(18);
    for (const dirName of EXPECTED_18_IGNORE_DIRS) {
      expect(DEFAULT_IGNORE_DIR_NAMES.has(dirName)).toBe(true);
    }
  });

  it('.git、.gitignore、.gitmodules（文件与目录，含大写变体）全部隐藏', () => {
    for (const name of ['.git', '.GIT', '.gitignore', '.GitIgnore', '.gitmodules', '.gitattributes']) {
      expect(isAlwaysHiddenEntry(name, true)).toBe(true);
      expect(isAlwaysHiddenEntry(name, false)).toBe(true);
    }
  });

  it('全部 18 个默认忽略目录在 isDirectory=true 时被忽略，同名普通文件不被误伤', () => {
    for (const dirName of EXPECTED_18_IGNORE_DIRS) {
      expect(isAlwaysHiddenEntry(dirName, true)).toBe(true);
      expect(isAlwaysHiddenEntry(dirName.toUpperCase(), true)).toBe(true);
      expect(isAlwaysHiddenEntry(dirName, false)).toBe(false);
    }
    // 显式核对典型同名普通文件
    expect(isAlwaysHiddenEntry('logs', false)).toBe(false);
    expect(isAlwaysHiddenEntry('build', false)).toBe(false);
    expect(isAlwaysHiddenEntry('dist', false)).toBe(false);
  });

  it('imports、.github、.vscode（目录与文件）均不被忽略', () => {
    for (const allowed of ['imports', '.github', '.GITHUB', '.vscode']) {
      expect(isAlwaysHiddenEntry(allowed, true)).toBe(false);
      expect(isAlwaysHiddenEntry(allowed, false)).toBe(false);
    }
  });
});

describe('hasAlwaysIgnoredPathSegment', () => {
  it('命中任一 .git*（非 .github）或黑名单目录段时返回 true（兼容 Windows 反斜杠）', () => {
    expect(hasAlwaysIgnoredPathSegment('.git/config')).toBe(true);
    expect(hasAlwaysIgnoredPathSegment('frontend/.git/HEAD')).toBe(true);
    expect(hasAlwaysIgnoredPathSegment('frontend/.gitignore')).toBe(true);
    expect(hasAlwaysIgnoredPathSegment('frontend/node_modules/pkg/index.js')).toBe(true);
    expect(hasAlwaysIgnoredPathSegment('frontend/node_modules')).toBe(true);
    expect(hasAlwaysIgnoredPathSegment('backend/target/classes/App.class')).toBe(true);
    expect(hasAlwaysIgnoredPathSegment('backend\\logs\\app.log')).toBe(true);
    expect(hasAlwaysIgnoredPathSegment('ws/.momo-scratch/cache.json')).toBe(true);
    expect(hasAlwaysIgnoredPathSegment('A/DIST/bundle.js')).toBe(true);
  });

  it('正常路径以及 .github / .vscode / imports 返回 false', () => {
    expect(hasAlwaysIgnoredPathSegment('')).toBe(false);
    expect(hasAlwaysIgnoredPathSegment('.github/workflows/ci.yml')).toBe(false);
    expect(hasAlwaysIgnoredPathSegment('.vscode/settings.json')).toBe(false);
    expect(hasAlwaysIgnoredPathSegment('imports/order.ts')).toBe(false);
    expect(hasAlwaysIgnoredPathSegment('backend/src/OrderService.java')).toBe(false);
    expect(hasAlwaysIgnoredPathSegment('需求文档/ERP 二期/采购单.md')).toBe(false);
  });
});

describe('多仓嵌套 .gitignore 栈（loadGitignoreLayer + isIgnoredByLayers）', () => {
  it('根目录与子仓 .gitignore 各自仅作用本子树，互不串扰', async () => {
    writeFile('.gitignore', '*.tmp\n');
    writeFile('frontend/.gitignore', 'gen/\n');
    writeFile('backend/.gitignore', '*.class\n');

    const rootLayer = await loadGitignoreLayer(tmpDir, '');
    const frontendLayer = await loadGitignoreLayer(path.join(tmpDir, 'frontend'), 'frontend');
    const backendLayer = await loadGitignoreLayer(path.join(tmpDir, 'backend'), 'backend');

    expect(rootLayer).not.toBeNull();
    expect(frontendLayer).not.toBeNull();
    expect(backendLayer).not.toBeNull();

    const layers: GitignoreLayer[] = [rootLayer!, frontendLayer!, backendLayer!];

    // 根规则对全部子仓生效
    expect(isIgnoredByLayers('root.tmp', false, layers)).toBe(true);
    expect(isIgnoredByLayers('frontend/cache.tmp', false, layers)).toBe(true);
    expect(isIgnoredByLayers('backend/cache.tmp', false, layers)).toBe(true);

    // frontend/.gitignore 的 gen/ 只作用 frontend 子树
    expect(isIgnoredByLayers('frontend/gen', true, layers)).toBe(true);
    expect(isIgnoredByLayers('frontend/gen/a.ts', false, layers)).toBe(true);
    // 同名普通文件 frontend/gen 不被带尾斜杠的目录规则 gen/ 误伤
    expect(isIgnoredByLayers('frontend/gen', false, layers)).toBe(false);
    // 同前缀兄弟目录 frontend-v2 不被误匹配
    expect(isIgnoredByLayers('frontend-v2/gen/a.ts', false, layers)).toBe(false);
    // 兄弟子仓 backend 下的 gen/ 不被 frontend 规则忽略
    expect(isIgnoredByLayers('backend/gen', true, layers)).toBe(false);
    expect(isIgnoredByLayers('backend/gen/a.ts', false, layers)).toBe(false);

    // backend/.gitignore 的 *.class 只作用 backend 子树
    expect(isIgnoredByLayers('backend/Foo.class', false, layers)).toBe(true);
    expect(isIgnoredByLayers('backend/sub/Bar.class', false, layers)).toBe(true);
    expect(isIgnoredByLayers('docs/Foo.class', false, layers)).toBe(false);
    expect(isIgnoredByLayers('frontend/Foo.class', false, layers)).toBe(false);

    // 子仓目录自身不受其内部 .gitignore 影响
    expect(isIgnoredByLayers('frontend', true, layers)).toBe(false);
    expect(isIgnoredByLayers('backend', true, layers)).toBe(false);
  });

  it('遵循外层到内层 test() 语义：更深层显式否定 unignore 可放行，再深层可重新忽略', async () => {
    writeFile('.gitignore', '*.tmp\n');
    writeFile('frontend/.gitignore', '!keep.tmp\n');
    writeFile('frontend/sub/.gitignore', 'keep.tmp\n');

    const rootLayer = (await loadGitignoreLayer(tmpDir, ''))!;
    const frontendLayer = (await loadGitignoreLayer(path.join(tmpDir, 'frontend'), 'frontend'))!;
    const subLayer = (await loadGitignoreLayer(path.join(tmpDir, 'frontend', 'sub'), 'frontend/sub'))!;

    const layers = [rootLayer, frontendLayer, subLayer];
    expect(isIgnoredByLayers('frontend/drop.tmp', false, layers)).toBe(true);
    expect(isIgnoredByLayers('frontend/keep.tmp', false, layers)).toBe(false);
    expect(isIgnoredByLayers('frontend/sub/keep.tmp', false, layers)).toBe(true);
    expect(isIgnoredByLayers('backend/keep.tmp', false, layers)).toBe(true);

    // 即使调用方乱序传入栈帧，仍按外层到内层顺序判定
    const reversed = [subLayer, frontendLayer, rootLayer];
    expect(isIgnoredByLayers('frontend/keep.tmp', false, reversed)).toBe(false);
    expect(isIgnoredByLayers('frontend/sub/keep.tmp', false, reversed)).toBe(true);
  });

  it('兼容反斜杠、首尾斜杠、含空格中文路径与非法空路径不抛错', async () => {
    writeFile('需求文档/ERP 二期/.gitignore', 'draft/\n');
    const docLayer = (await loadGitignoreLayer(
      path.join(tmpDir, '需求文档', 'ERP 二期'),
      './需求文档/ERP 二期/',
    ))!;

    expect(docLayer.baseRelDir).toBe('需求文档/ERP 二期');
    expect(isIgnoredByLayers('需求文档/ERP 二期/draft/v1.md', false, [docLayer])).toBe(true);
    expect(isIgnoredByLayers('需求文档\\ERP 二期\\draft\\', true, [docLayer])).toBe(true);
    expect(isIgnoredByLayers('需求文档/ERP 二期/正式方案.md', false, [docLayer])).toBe(false);

    // 边界路径安全返回 false 不抛 RangeError / TypeError
    expect(isIgnoredByLayers('', false, [docLayer])).toBe(false);
    expect(isIgnoredByLayers('.', true, [docLayer])).toBe(false);
    expect(isIgnoredByLayers('/', true, [docLayer])).toBe(false);
    expect(isIgnoredByLayers('../outside.tmp', false, [docLayer])).toBe(false);
    expect(isIgnoredByLayers('a.tmp', false, [])).toBe(false);

    // 越界 baseRelDir 不得退化为根目录规则
    const invalidBaseLayer: GitignoreLayer = {
      baseRelDir: '../outside',
      matcher: docLayer.matcher,
    };
    expect(isIgnoredByLayers('draft/v1.md', false, [invalidBaseLayer])).toBe(false);
    expect(await loadGitignoreLayer(path.join(tmpDir, '需求文档', 'ERP 二期'), '../outside')).toBeNull();
  });
});

describe('边界条件：缺失、目录形态、超大文件与坏权限', () => {
  it('目录无 .gitignore 时静默返回 null 且不记 warn', async () => {
    const logWarn = vi.fn();
    const layer = await loadGitignoreLayer(tmpDir, '', { logWarn });
    expect(layer).toBeNull();
    expect(logWarn).not.toHaveBeenCalled();
  });

  it('.gitignore 是目录而非常规文件时返回 null', async () => {
    fs.mkdirSync(path.join(tmpDir, '.gitignore'), { recursive: true });
    const layer = await loadGitignoreLayer(tmpDir, '');
    expect(layer).toBeNull();
  });

  it('恰好等于 GITIGNORE_MAX_BYTES（256 KiB）正常解析，超出 1 字节安全跳过返回 null', async () => {
    expect(GITIGNORE_MAX_BYTES).toBe(256 * 1024);

    // 恰好 256 KiB：前面用注释填满，末尾加一条真实规则
    const rule = '\n*.exact\n';
    const exactContent = '#'.repeat(GITIGNORE_MAX_BYTES - rule.length) + rule;
    expect(Buffer.byteLength(exactContent, 'utf-8')).toBe(GITIGNORE_MAX_BYTES);
    writeFile('exact/.gitignore', exactContent);

    const exactLayer = await loadGitignoreLayer(path.join(tmpDir, 'exact'), 'exact');
    expect(exactLayer).not.toBeNull();
    expect(isIgnoredByLayers('exact/a.exact', false, [exactLayer!])).toBe(true);

    // 超过 256 KiB（+1 字节）：跳过并记录 warn，不调用代理回退
    const overContent = Buffer.alloc(GITIGNORE_MAX_BYTES + 1, 0x23); // '#'
    writeFile('oversize/.gitignore', overContent);
    const logWarn = vi.fn();
    const readEncryptedFallback = vi.fn();
    const overLayer = await loadGitignoreLayer(path.join(tmpDir, 'oversize'), 'oversize', {
      logWarn,
      readEncryptedFallback,
    });
    expect(overLayer).toBeNull();
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(readEncryptedFallback).not.toHaveBeenCalled();
  });

  it('坏权限 .gitignore 文件与无权限目录均安全跳过返回 null 不抛错', async () => {
    // 非 root POSIX 环境用 chmod 0o000 真实触发 EACCES（分别覆盖 readFile 与 stat 分支）
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return;
    }
    const giPath = writeFile('unreadable/.gitignore', '*.secret\n');
    fs.chmodSync(giPath, 0o000);
    chmodRestorePaths.push(giPath);

    const logWarnFile = vi.fn();
    const layer1 = await loadGitignoreLayer(path.join(tmpDir, 'unreadable'), 'unreadable', {
      logWarn: logWarnFile,
    });
    expect(layer1).toBeNull();
    expect(logWarnFile).toHaveBeenCalledTimes(1);

    const blockedDir = path.join(tmpDir, 'blocked-dir');
    writeFile('blocked-dir/.gitignore', '*.secret\n');
    fs.chmodSync(blockedDir, 0o000);
    chmodRestorePaths.push(blockedDir);

    const logWarnDir = vi.fn();
    const layer2 = await loadGitignoreLayer(blockedDir, 'blocked-dir', {
      logWarn: logWarnDir,
    });
    expect(layer2).toBeNull();
    expect(logWarnDir).toHaveBeenCalledTimes(1);
  });
});

describe('eSafeNet 密文自检与 proxy 解密回退（附录 A R3）', () => {
  it('明文 .gitignore 直读即解析，绝不触发 readEncryptedFallback 或 onEncryptedSkipped', async () => {
    writeFile('.gitignore', '*.log\n');
    const readEncryptedFallback = vi.fn(async () => Buffer.from('*.never\n'));
    const onEncryptedSkipped = vi.fn();

    const layer = await loadGitignoreLayer(tmpDir, '', {
      readEncryptedFallback,
      onEncryptedSkipped,
    });
    expect(layer).not.toBeNull();
    expect(readEncryptedFallback).not.toHaveBeenCalled();
    expect(onEncryptedSkipped).not.toHaveBeenCalled();
    expect(isIgnoredByLayers('app.log', false, [layer!])).toBe(true);
  });

  it('direct 模式（无 readEncryptedFallback）命中密文 → 返回 null 并触发 onEncryptedSkipped', async () => {
    const absGi = writeFile('.gitignore', CIPHER_HEAD);
    const onEncryptedSkipped = vi.fn();
    const logWarn = vi.fn();

    const layer = await loadGitignoreLayer(tmpDir, '', { onEncryptedSkipped, logWarn });
    expect(layer).toBeNull();
    expect(onEncryptedSkipped).toHaveBeenCalledTimes(1);
    expect(onEncryptedSkipped).toHaveBeenCalledWith(absGi);
    expect(logWarn).toHaveBeenCalledTimes(1);
  });

  it('proxy 模式（提供 readEncryptedFallback 返回明文）→ 解密解析成功且规则生效', async () => {
    const absGi = writeFile('sub/.gitignore', CIPHER_HEAD);
    const readEncryptedFallback = vi.fn(async (_p: string) => Buffer.from('secret/\n*.enc\n', 'utf-8'));
    const onEncryptedSkipped = vi.fn();
    const logWarn = vi.fn();

    const layer = await loadGitignoreLayer(path.join(tmpDir, 'sub'), 'sub', {
      readEncryptedFallback,
      onEncryptedSkipped,
      logWarn,
    });

    expect(layer).not.toBeNull();
    expect(readEncryptedFallback).toHaveBeenCalledTimes(1);
    expect(readEncryptedFallback).toHaveBeenCalledWith(absGi);
    expect(onEncryptedSkipped).not.toHaveBeenCalled();
    expect(logWarn).not.toHaveBeenCalled();

    expect(isIgnoredByLayers('sub/secret/a.txt', false, [layer!])).toBe(true);
    expect(isIgnoredByLayers('sub/data.enc', false, [layer!])).toBe(true);
    expect(isIgnoredByLayers('sub/ok.ts', false, [layer!])).toBe(false);
  });

  it('proxy 模式 readEncryptedFallback 抛错、返回 null 或仍返回密文 → 安全跳过返回 null 不抛错', async () => {
    const abs1 = writeFile('err/.gitignore', CIPHER_HEAD);
    const onSkip1 = vi.fn();
    const warn1 = vi.fn();
    const layer1 = await loadGitignoreLayer(path.join(tmpDir, 'err'), 'err', {
      readEncryptedFallback: async () => {
        throw new Error('bridge timeout');
      },
      onEncryptedSkipped: onSkip1,
      logWarn: warn1,
    });
    expect(layer1).toBeNull();
    expect(onSkip1).toHaveBeenCalledWith(abs1);
    expect(warn1).toHaveBeenCalledTimes(1);

    const abs2 = writeFile('still-cipher/.gitignore', CIPHER_HEAD);
    const onSkip2 = vi.fn();
    const warn2 = vi.fn();
    const layer2 = await loadGitignoreLayer(path.join(tmpDir, 'still-cipher'), 'still-cipher', {
      readEncryptedFallback: async () => CIPHER_HEAD,
      onEncryptedSkipped: onSkip2,
      logWarn: warn2,
    });
    expect(layer2).toBeNull();
    expect(onSkip2).toHaveBeenCalledWith(abs2);
    expect(warn2).toHaveBeenCalledTimes(1);

    const abs3 = writeFile('null-fallback/.gitignore', CIPHER_HEAD);
    const onSkip3 = vi.fn();
    const warn3 = vi.fn();
    const layer3 = await loadGitignoreLayer(path.join(tmpDir, 'null-fallback'), 'null-fallback', {
      readEncryptedFallback: async () => null,
      onEncryptedSkipped: onSkip3,
      logWarn: warn3,
    });
    expect(layer3).toBeNull();
    expect(onSkip3).toHaveBeenCalledWith(abs3);
    expect(warn3).toHaveBeenCalledTimes(1);

    writeFile('oversize-decrypted/.gitignore', CIPHER_HEAD);
    const onSkip4 = vi.fn();
    const warn4 = vi.fn();
    const layer4 = await loadGitignoreLayer(
      path.join(tmpDir, 'oversize-decrypted'),
      'oversize-decrypted',
      {
        readEncryptedFallback: async () => Buffer.alloc(GITIGNORE_MAX_BYTES + 1, 0x23),
        onEncryptedSkipped: onSkip4,
        logWarn: warn4,
      },
    );
    expect(layer4).toBeNull();
    expect(onSkip4).not.toHaveBeenCalled();
    expect(warn4).toHaveBeenCalledTimes(1);
  });
});

describe('worker 隔离约束：零 electron 运行期依赖', () => {
  it('ignore-rules.ts 源码不引入 electron', () => {
    const srcPath = path.resolve(__dirname, '../../src/main/files/index/ignore-rules.ts');
    const source = fs.readFileSync(srcPath, 'utf-8');
    expect(source).not.toMatch(/from\s+['"]electron['"]|require\(\s*['"]electron['"]\s*\)/);
  });
});
