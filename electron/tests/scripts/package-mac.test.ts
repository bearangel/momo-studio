// electron/tests/scripts/package-mac.test.ts
//
// package-mac-core.mjs（mac 打包判定纯函数模块）的单元测试：
// 判定规则由本文件定死——门禁口径与 package-win.mjs 一致
//（G1 asar 内协议包版本 = pin / G2 协议版本 = 仓库实装 / G3 eager 图零 electron 运行期依赖且规模 ≥ 200）。
// 模块为无副作用 ESM（不碰文件系统 / 子进程 / 环境变量），类型经同目录 package-mac-core.d.mts 提供。
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as core from '../../scripts/lib/package-mac-core.mjs';

describe('resolveVersion', () => {
  it('三处一致时返回该版本', () => {
    expect(
      core.resolveVersion({
        root: '2.1.0-alpha.93',
        electron: '2.1.0-alpha.93',
        renderer: '2.1.0-alpha.93',
      }),
    ).toBe('2.1.0-alpha.93');
  });

  it('任一处不同时抛 PackageMacError，消息带上不同的那个值', () => {
    const versions = { root: '2.1.0-alpha.93', electron: '2.1.0-alpha.92', renderer: '2.1.0-alpha.93' };
    expect(() => core.resolveVersion(versions)).toThrow(core.PackageMacError);
    expect(() => core.resolveVersion(versions)).toThrow(/2\.1\.0-alpha\.92/);
  });

  it('首尾空白不参与比较，返回去掉空白的版本', () => {
    expect(
      core.resolveVersion({
        root: '2.1.0-alpha.93',
        electron: ' 2.1.0-alpha.93\n',
        renderer: '2.1.0-alpha.93',
      }),
    ).toBe('2.1.0-alpha.93');
  });

  it('空串视为不一致', () => {
    expect(() =>
      core.resolveVersion({ root: '', electron: '2.1.0-alpha.93', renderer: '2.1.0-alpha.93' }),
    ).toThrow(core.PackageMacError);
    // 三处全空 / 全空白同样要抛（new Set(['', '', '']).size === 1 的洞——空版本会静默流进后续拼路径）
    expect(() => core.resolveVersion({ root: '', electron: '', renderer: '' })).toThrow(core.PackageMacError);
    expect(() => core.resolveVersion({ root: '   ', electron: '  ', renderer: '\n' })).toThrow(core.PackageMacError);
  });
});

describe('parseProtocolPin', () => {
  it('github:owner/repo#vX.Y.Z 解析出 pinTag 与 pinVersion', () => {
    expect(core.parseProtocolPin('github:bearangel/momo-hub#v0.7.7')).toEqual({
      pinTag: 'v0.7.7',
      pinVersion: '0.7.7',
    });
  });

  it.each(['momo-hub-protocol', 'github:bearangel/momo-hub#main', ''])(
    '不是 #vX.Y.Z 形态时抛 PackageMacError：%s',
    (depSpec) => {
      expect(() => core.parseProtocolPin(depSpec)).toThrow(core.PackageMacError);
    },
  );
});

describe('readProtocolVersion', () => {
  it('读出 PROTOCOL_VERSION 赋值', () => {
    expect(core.readProtocolVersion(`"use strict";\nexports.PROTOCOL_VERSION = '1.14.0';`)).toBe('1.14.0');
  });

  it('源码里没有这个赋值时返回 null', () => {
    expect(core.readProtocolVersion('exports.OTHER = 1;')).toBeNull();
  });
});

describe('parseProbeOutput', () => {
  it('取最后一个能解析成对象的行，前面的非 JSON 行忽略', () => {
    expect(core.parseProbeOutput('warn: something\n{"a":1}\n')).toEqual({ a: 1 });
  });

  it('有多行 JSON 时取最后一行', () => {
    expect(core.parseProbeOutput('{"a":1}\n{"a":2}\n')).toEqual({ a: 2 });
  });

  it('空串抛 PackageMacError', () => {
    expect(() => core.parseProbeOutput('')).toThrow(core.PackageMacError);
  });

  it('没有一行是 JSON 对象时抛 PackageMacError', () => {
    expect(() => core.parseProbeOutput('foo\n[1,2]\n')).toThrow(core.PackageMacError);
    // 消息要带原文（钉住 stdout.slice(0, 200) 的兜底信息）
    expect(() => core.parseProbeOutput('foo\n[1,2]\n')).toThrow(/foo/);
  });
});

describe('judgeGates', () => {
  const OK = { error: null, protocolPkg: '0.7.7', protocolVersion: '1.14.0', graphSize: 373, hasHubIndex: true, offenders: [] };
  const EXPECTED = { pinVersion: '0.7.7', installedProtocol: '1.14.0' };

  it('全过', () => {
    expect(core.judgeGates(OK, EXPECTED)).toEqual({ G1: true, G2: true, G3: true, reasons: [] });
  });

  it('G1：asar 内协议包版本不等于 pin', () => {
    const verdict = core.judgeGates({ ...OK, protocolPkg: '0.7.6' }, EXPECTED);
    expect(verdict.G1).toBe(false);
    expect(verdict.reasons.join()).toMatch(/0\.7\.6/);
    expect(verdict.reasons.join()).toMatch(/0\.7\.7/);
  });

  it('G2：协议版本与仓库实装不一致', () => {
    const verdict = core.judgeGates({ ...OK, protocolVersion: '1.13.0' }, EXPECTED);
    expect(verdict.G2).toBe(false);
    expect(verdict.reasons.join()).toMatch(/1\.13\.0/);
    expect(verdict.reasons.join()).toMatch(/1\.14\.0/);
  });

  it('G2：仓库实装读不到时判失败', () => {
    const verdict = core.judgeGates(OK, { pinVersion: '0.7.7', installedProtocol: null });
    expect(verdict.G2).toBe(false);
  });

  it('G3：依赖图里出现 electron 运行期依赖', () => {
    const verdict = core.judgeGates(
      { ...OK, offenders: [{ file: 'x.js', deps: ["require('electron')"] }] },
      EXPECTED,
    );
    expect(verdict.G3).toBe(false);
    expect(verdict.reasons.join()).toContain('x.js');
  });

  it('G3：自检异常（缺 hub/index、图规模不足）', () => {
    expect(core.judgeGates({ ...OK, hasHubIndex: false }, EXPECTED).G3).toBe(false);
    expect(core.judgeGates({ ...OK, graphSize: 199 }, EXPECTED).G3).toBe(false);
  });

  it('G3：图规模正好 200 达下限（钉死下限边界）', () => {
    expect(core.judgeGates({ ...OK, graphSize: 200 }, EXPECTED).G3).toBe(true);
  });

  it('探针自报错误时三道全判失败', () => {
    const verdict = core.judgeGates({ ...OK, error: 'boom' }, EXPECTED);
    expect(verdict.G1).toBe(false);
    expect(verdict.G2).toBe(false);
    expect(verdict.G3).toBe(false);
    expect(verdict.reasons.join()).toContain('boom');
  });

  it('字段缺失时判失败而不是抛异常', () => {
    const verdict = core.judgeGates({}, EXPECTED);
    expect(verdict.G1).toBe(false);
    expect(verdict.G2).toBe(false);
    expect(verdict.G3).toBe(false);
  });
});

describe('judgeNativeCheck', () => {
  const NATIVE_OK = {
    sqlite: { v: '3.53.2', a: 42 },
    keytarLoaded: true,
    jiebaCut: ['远程', ' ', 'MCP'],
    abi: '149',
    electron: '44.9.1',
    arch: 'arm64',
  };
  const NATIVE_EXPECTED = { expectedElectronVersion: '44.9.1', expectedArch: 'arm64' };

  it('全过', () => {
    expect(core.judgeNativeCheck(NATIVE_OK, NATIVE_EXPECTED)).toEqual({ ok: true, reasons: [] });
  });

  it('带 error 时判失败并带上原文', () => {
    const verdict = core.judgeNativeCheck({ error: 'Could not locate the bindings file' }, NATIVE_EXPECTED);
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons.join()).toContain('bindings');
  });

  it('读写回读的值不对时判失败', () => {
    expect(
      core.judgeNativeCheck({ ...NATIVE_OK, sqlite: { v: '3.53.2', a: 41 } }, NATIVE_EXPECTED).ok,
    ).toBe(false);
  });

  it('keytar 没加载上时判失败', () => {
    expect(core.judgeNativeCheck({ ...NATIVE_OK, keytarLoaded: false }, NATIVE_EXPECTED).ok).toBe(false);
  });

  it('分词返回空数组时判失败', () => {
    expect(core.judgeNativeCheck({ ...NATIVE_OK, jiebaCut: [] }, NATIVE_EXPECTED).ok).toBe(false);
  });

  it('跑检查的 Electron 版本或架构与要打包的不一致时判失败', () => {
    expect(core.judgeNativeCheck({ ...NATIVE_OK, electron: '44.8.0' }, NATIVE_EXPECTED).ok).toBe(false);
    expect(core.judgeNativeCheck({ ...NATIVE_OK, arch: 'x64' }, NATIVE_EXPECTED).ok).toBe(false);
  });

  it('多个问题同时出现时逐条列出', () => {
    const verdict = core.judgeNativeCheck({ ...NATIVE_OK, keytarLoaded: false, jiebaCut: [] }, NATIVE_EXPECTED);
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons.length).toBeGreaterThanOrEqual(2);
  });
});

describe('checkNodeVersion', () => {
  it('主版本一致时通过', () => {
    expect(core.checkNodeVersion('v24.14.1', '24\n').ok).toBe(true);
  });

  it('主版本不一致时不通过，消息给出当前值、期望值与跳过办法', () => {
    const result = core.checkNodeVersion('v22.1.0', '24');
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/v22\.1\.0/);
    expect(result.message).toMatch(/24/);
    expect(result.message).toMatch(/MOMO_ALLOW_ANY_NODE/);
  });

  it.each<[string, string | null]>([
    ['v22.1.0', null],
    ['v22.1.0', ''],
    ['v22.1.0', '   '],
  ])('.nvmrc 读不到、为空或只有空白时跳过检查（nvmrc=%j）', (nodeVersion, nvmrc) => {
    const result = core.checkNodeVersion(nodeVersion, nvmrc);
    expect(result.ok).toBe(true);
    // 跳过时要说明（用户能看出这轮检查为什么没跑）
    expect(result.message).toMatch(/跳过/);
  });

  it('当前 Node 版本解析不出主版本时不通过', () => {
    expect(core.checkNodeVersion('abc', '24').ok).toBe(false);
  });
});

describe('artifactPaths', () => {
  it('arm64 的各路径', () => {
    const p = core.artifactPaths({
      version: '2.1.0-alpha.93',
      arch: 'arm64',
      outputDir: 'dist-installers',
      productName: 'Momo Studio',
      executableName: 'momo-studio',
    });
    expect(p.appDir).toBe(path.join('dist-installers', 'mac-arm64'));
    expect(p.appPath).toBe(path.join('dist-installers', 'mac-arm64', 'momo-studio.app'));
    expect(p.binaryPath).toBe(
      path.join('dist-installers', 'mac-arm64', 'momo-studio.app', 'Contents', 'MacOS', 'momo-studio'),
    );
    expect(p.asarPath).toBe(
      path.join('dist-installers', 'mac-arm64', 'momo-studio.app', 'Contents', 'Resources', 'app.asar'),
    );
    expect(p.dmgPath).toBe(path.join('dist-installers', 'Momo Studio-2.1.0-alpha.93-arm64.dmg'));
  });

  it.each(['x64', 'universal'])('不支持的架构抛 PackageMacError：arch=%s', (arch) => {
    const input = {
      version: '2.1.0-alpha.93',
      arch,
      outputDir: 'dist-installers',
      productName: 'Momo Studio',
      executableName: 'momo-studio',
    };
    expect(() => core.artifactPaths(input)).toThrow(core.PackageMacError);
    expect(() => core.artifactPaths(input)).toThrow(/arm64/);
  });
});

describe('describeSignature', () => {
  it('Developer ID 签名', () => {
    const output = [
      'Executable=/Users/me/dev/momo-studio/electron/dist-installers/mac-arm64/momo-studio.app/Contents/MacOS/momo-studio',
      'Identifier=io.momo-studio.desktop',
      'Format=app bundle with Mach-O thin (arm64)',
      'Authority=Developer ID Application: Example (TEAMID)',
      'Authority=Developer ID Certification Authority',
      'Authority=Apple Root CA',
      'TeamIdentifier=TEAMID',
    ].join('\n');
    expect(core.describeSignature(output)).toEqual({ status: 'signed', identifier: 'io.momo-studio.desktop' });
  });

  it('用户做的 ad-hoc 重签', () => {
    const output = [
      'Executable=/Users/me/dev/momo-studio/electron/dist-installers/mac-arm64/momo-studio.app/Contents/MacOS/momo-studio',
      'Identifier=io.momo-studio.desktop',
      'Format=app bundle with Mach-O thin (arm64)',
      'CodeDirectory v=20500 size=1234 flags=0x2(adhoc) hashes=5+5',
      'Signature=adhoc',
      'Info.plist entries=22',
    ].join('\n');
    expect(core.describeSignature(output)).toEqual({ status: 'adhoc', identifier: 'io.momo-studio.desktop' });
  });

  it('Electron 出厂签名（等于未签名）', () => {
    const output = [
      'Executable=/Users/me/dev/momo-studio/node_modules/.pnpm/electron@44.9.1/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
      'Identifier=Electron',
      'Format=app bundle with Mach-O universal binary',
      'CodeDirectory v=20400 size=5678 flags=0x20002(adhoc,linker-signed) hashes=12+15',
      'Signature=adhoc',
      'TeamIdentifier=not set',
    ].join('\n');
    expect(core.describeSignature(output)).toEqual({ status: 'unsigned', identifier: 'Electron' });
  });

  it('完全没签名', () => {
    expect(
      core.describeSignature('/Users/me/dev/momo-studio/electron/dist-installers/mac-arm64/momo-studio.app: code object is not signed at all'),
    ).toEqual({ status: 'unsigned', identifier: null });
  });
});

describe('package-mac 入口脚本的源码锁', () => {
  // 源码读取型锁（TDD：两个脚本与 package:mac 脚本项尚不存在时本组先红）。
  // 锁的都是「逐字要求」：打包配置里的布尔 npmRebuild / electronDist、编程式调用、
  // 门禁清单写进头注释、package:mac 指向入口脚本、native-load-check 不调用钥匙串函数、
  // 修复命令用 -o 形态（-w 是「额外加上」不限制范围）。
  const SCRIPTS = path.resolve(__dirname, '../../scripts');

  // 「只认代码行」的小工具（几处锁共用）：剥掉整行 // 注释与块注释（/* … */ 含 JSDoc）——
  // 判定模块的注释惯例是 JSDoc，不剥块注释的话一句引用了命令的注释就能替代码满足断言
  const codeOnly = (src: string): string =>
    src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((l) => !/^\s*\/\//.test(l))
      .join('\n');

  it('打包配置里 npmRebuild 是布尔 false 且指定了本地 electronDist', () => {
    const src = fs.readFileSync(path.join(SCRIPTS, 'package-mac.mjs'), 'utf8');
    // 只认代码行（剥整行 // 注释与块注释再断言）：注释里出现 `npmRebuild: false` 不能替配置满足锁，
    // 否则将来任何一句这样的注释都会让锁悄悄空转（评审发现的鉴别力缺口）
    const code = codeOnly(src);
    // npmRebuild 必须写成布尔 false：程序化接口直接给布尔值，不依赖 app-builder-lib 配置校验里的类型强转（那是命令行写法才需要的隐式行为）
    expect(/npmRebuild:\s*false/.test(code)).toBe(true);
    expect(/electronDist:/.test(code)).toBe(true);
  });

  it('不以命令行方式调用 electron-builder（走编程式接口）', () => {
    const src = fs.readFileSync(path.join(SCRIPTS, 'package-mac.mjs'), 'utf8');
    expect(src).not.toContain('exec electron-builder');
    // 编程式接口的两处接线（断言的是非注释源码）：取模块、调用 build
    const code = codeOnly(src);
    expect(code).toContain("requireFromElectron('electron-builder')");
    expect(code).toContain('await build(');
  });

  it.each(['G1', 'G2', 'G3', 'G4', 'G5'])('头注释写全了五道门禁：%s', (gate) => {
    const src = fs.readFileSync(path.join(SCRIPTS, 'package-mac.mjs'), 'utf8');
    // 只认头注释段（第一个 import 之前），按描述行匹配：每道门禁一行、以 // G<n> 开头，
    // 正文代码与普通叙述里的 G<n> 字样不能凑数
    const header = src.slice(0, src.indexOf('\nimport '));
    expect(new RegExp(`^//\\s+${gate}\\s`, 'm').test(header)).toBe(true);
  });

  it('package.json 的 package:mac 指向本脚本', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8'),
    ) as { scripts: Record<string, string> };
    expect(pkg.scripts['package:mac']).toBe('node scripts/package-mac.mjs');
  });

  it('预检的修复命令用 electron-rebuild -o（-w 不限制范围，会撞 canvas 并以非零退出）', () => {
    // 修复命令的字面量在判定模块里（formatRebuildRemedy），入口只引用该函数——锁两边
    const coreSrc = fs.readFileSync(
      path.resolve(__dirname, '../../scripts/lib/package-mac-core.mjs'),
      'utf8',
    );
    const entrySrc = fs.readFileSync(path.join(SCRIPTS, 'package-mac.mjs'), 'utf8');
    const coreCode = codeOnly(coreSrc);
    const entryCode = codeOnly(entrySrc);
    expect(coreCode).toContain('electron-rebuild -f -o better-sqlite3,keytar');
    // -w 是 extraModules「额外加上」并不限制范围：会扫到 canvas（electron 生产依赖
    // pdfjs-dist 的可选依赖，本机没有 pkg-config 编不了）并以退出码 255 失败
    expect(`${coreCode}\n${entryCode}`).not.toContain('-w better-sqlite3');
    expect(entryCode).toContain('formatRebuildRemedy(');
    // 入口里不得再出现命令字面量的任何形态——两种拼法都堵上（两处共用判定模块生成的 rebuildRemedy 常量）
    expect(entryCode).not.toContain('electron-rebuild');
    expect(entryCode).not.toContain('@electron/rebuild');
  });

  it('electronDist 取 electron 包目录 + dist（path.join 形态）', () => {
    const src = fs.readFileSync(path.join(SCRIPTS, 'package-mac.mjs'), 'utf8');
    // 评审 R1 修掉的缺陷此前没有锁：electronDist 不能写成可执行文件的上一级目录
    expect(/electronDist:\s*path\.join\(electronPkgDir,\s*'dist'\)/.test(codeOnly(src))).toBe(true);
  });

  it('预检与 G5 两个调用点都走 guardSpawnError + describeNativeCheckSpawnFailure', () => {
    const code = codeOnly(fs.readFileSync(path.join(SCRIPTS, 'package-mac.mjs'), 'utf8'));
    // 四个调用各恰好一次（pre = 预检、g5Run = 门禁 G5）：多写、漏写、改回通用守卫都会红
    const count = (needle: string): number => code.split(needle).length - 1;
    expect(count('guardSpawnError(pre,')).toBe(1);
    expect(count('describeNativeCheckSpawnFailure(pre,')).toBe(1);
    expect(count('guardSpawnError(g5Run,')).toBe(1);
    expect(count('describeNativeCheckSpawnFailure(g5Run,')).toBe(1);
  });

  it('三个脚本都能被运行时以 --check 通过（语法锁）', () => {
    // 测试跑在 Electron 的 node 模式下，process.execPath 就是它（环境已带 ELECTRON_RUN_AS_NODE=1）
    const targets = [
      path.resolve(__dirname, '../../scripts/package-mac.mjs'),
      path.resolve(__dirname, '../../scripts/lib/package-mac-core.mjs'),
      path.resolve(__dirname, '../../scripts/native-load-check.cjs'),
    ];
    for (const target of targets) {
      const r = spawnSync(process.execPath, ['--check', target]);
      expect(r.status, `${target} --check 未通过`).toBe(0);
    }
  });

  it.each(['setPassword', 'getPassword', 'deletePassword', 'findCredentials'])(
    '原生加载检查不调用钥匙串函数：%s',
    (fnName) => {
      const src = fs.readFileSync(path.join(SCRIPTS, 'native-load-check.cjs'), 'utf8');
      // 锁的本意是「不调用」：名字后紧跟左括号才算调用；`typeof mod.getPassword === 'function'`
      // 这样的读属性不命中（控制者 2026-12-10 裁定，取代任务书「源码不含四个名字」的写法）
      expect(new RegExp(`\\b${fnName}\\s*\\(`).test(src)).toBe(false);
    },
  );
});

describe('package-mac-core 的导出清单锁', () => {
  // 只锁 .mjs 的运行时导出（.d.mts 的声明不在本锁范围）：多导出、少导出、改名都在这里红
  it('core 的具名导出恰为 12 个（11 个函数 + PackageMacError）', () => {
    expect(Object.keys(core).sort()).toEqual([
      'PackageMacError',
      'artifactPaths',
      'checkNodeVersion',
      'describeNativeCheckSpawnFailure',
      'describeSignature',
      'formatRebuildRemedy',
      'judgeGates',
      'judgeNativeCheck',
      'parseProbeOutput',
      'parseProtocolPin',
      'readProtocolVersion',
      'resolveVersion',
    ]);
  });
});

describe('describeNativeCheckSpawnFailure', () => {
  // 原生加载检查子进程「还没到解析输出那一步」的失败判定（判定模块纯函数）：
  // 被信号杀死 / 非 0 退出 / 无输出各给一条带前缀与修复命令的人话；正常结果返回 null。
  // 预检的 step 形态：前缀 + 修复命令 + 信号杀死提示；G5 的形态：只有前缀。
  const PRE_STEP = {
    prefix: '原生模块预检未通过（打包跳过了自动重建，二进制必须已是 Electron ABI）',
    // 夹具是被测函数的样例；入口的修复命令由 formatRebuildRemedy 生成、恒带 cd '<绝对路径>' && 前缀
    remedy: 'npx electron-rebuild -f -o better-sqlite3,keytar',
    signalHint: '预检进程被信号杀死——可能是 `.node` 的签名态损坏，见 AGENTS.md 陷阱表「ABI 反复横跳后 vitest 全仓 SIGKILL」',
  };
  const G5_STEP = { prefix: 'G5 失败（包内原生模块加载）', remedy: null, signalHint: null };

  it('被信号杀死：消息含前缀、信号名、signalHint、stderr 与修复命令', () => {
    const msg = core.describeNativeCheckSpawnFailure(
      { status: null, signal: 'SIGKILL', stdout: null, stderr: 'killed' },
      PRE_STEP,
    );
    expect(msg).toContain('原生模块预检未通过');
    expect(msg).toContain('SIGKILL');
    expect(msg).toContain('签名态损坏');
    expect(msg).toContain('killed');
    expect(msg).toContain('修复：');
    expect(msg).toContain('electron-rebuild -f -o better-sqlite3,keytar');
  });

  it('被信号杀死且 signalHint / remedy 为 null（G5 形态）：含前缀与信号名，不带修复行', () => {
    const msg = core.describeNativeCheckSpawnFailure(
      { status: null, signal: 'SIGKILL', stdout: null, stderr: null },
      G5_STEP,
    );
    expect(msg).toContain('G5 失败');
    expect(msg).toContain('SIGKILL');
    expect(msg).not.toContain('修复：');
  });

  it('非 0 退出且无输出：消息含前缀、「没有给出结论」、退出码、stderr 与修复命令', () => {
    const msg = core.describeNativeCheckSpawnFailure(
      { status: 1, signal: null, stdout: '', stderr: 'boom' },
      PRE_STEP,
    );
    expect(msg).toContain('原生模块预检未通过');
    expect(msg).toContain('没有给出结论');
    expect(msg).toContain('exit 1');
    expect(msg).toContain('boom');
    expect(msg).toContain('electron-rebuild -f -o better-sqlite3,keytar');
  });

  it('只有空白输出（exit 0）：判「没有任何输出」，消息不出现 null / undefined 字样', () => {
    const msg = core.describeNativeCheckSpawnFailure(
      { status: 0, signal: null, stdout: '  \n', stderr: null },
      PRE_STEP,
    );
    expect(msg).toContain('原生模块预检未通过');
    expect(msg).toContain('没有给出任何输出');
    expect(msg).toContain('exit 0');
    expect(msg).not.toContain('null');
    expect(msg).not.toContain('undefined');
  });

  it('正常结果（exit 0 且有输出）：返回 null，交给调用方解析', () => {
    expect(
      core.describeNativeCheckSpawnFailure(
        { status: 0, signal: null, stdout: '{"sqlite":{"a":42}}', stderr: '' },
        PRE_STEP,
      ),
    ).toBeNull();
  });

  it('畸形输入（run 或 step 为 null）不抛 TypeError', () => {
    expect(() => core.describeNativeCheckSpawnFailure(null, PRE_STEP)).not.toThrow();
    expect(() =>
      core.describeNativeCheckSpawnFailure({ status: 0, signal: null, stdout: '{"a":1}', stderr: '' }, null),
    ).not.toThrow();
  });
});

describe('formatRebuildRemedy', () => {
  // 修复命令恒带绝对路径的 cd 前缀：pnpm run 会把工作目录切到 electron/，脚本进程的
  // process.cwd() 不等于人的终端目录——从仓库根照贴不带 cd 的裸命令会落空。
  // 路径用 shell 单引号转义（不用 JSON.stringify：那是 JS 字面量的引法，路径含 $、
  // 反引号、! 时照贴会被 shell 展开）。期望值用 path.resolve 现算，不写死路径字面量。
  it('正常入参：等于 cd + 单引号绝对路径 + 命令的拼装', () => {
    expect(core.formatRebuildRemedy('/repo/electron')).toBe(
      `cd '${path.resolve('/repo/electron')}' && npx electron-rebuild -f -o better-sqlite3,keytar`,
    );
  });

  it("路径含单引号：内部单引号写成 '\\''，整体仍以 cd ' 开头、' && npx … 结尾", () => {
    const msg = core.formatRebuildRemedy("/repo/it's/electron");
    expect(msg).toContain("'\\''");
    expect(msg.startsWith("cd '")).toBe(true);
    expect(msg.endsWith("' && npx electron-rebuild -f -o better-sqlite3,keytar")).toBe(true);
  });

  it('路径含 $ 与空格：$ 落在单引号里，首尾形状不变', () => {
    const msg = core.formatRebuildRemedy('/repo with $space/electron');
    expect(msg.startsWith("cd '")).toBe(true);
    expect(msg.endsWith("' && npx electron-rebuild -f -o better-sqlite3,keytar")).toBe(true);
  });

  it.each([null, undefined, 123, '', '   '])(
    '畸形输入（%j）返回不带 cd 的裸命令，不抛',
    (input) => {
      expect(core.formatRebuildRemedy(input)).toBe('npx electron-rebuild -f -o better-sqlite3,keytar');
    },
  );
});

describe('asar-probe 与三平台 G3/G4 文件索引子进程门禁', () => {
  const SCRIPTS = path.resolve(__dirname, '../../scripts');
  const ASAR_PROBE = path.join(SCRIPTS, 'asar-probe.cjs');

  /** 构造一个最小可运行的假 app.asar 目录布局，用于精确验证 asar-probe.cjs 的 G3 双入口判定 */
  function makeFakeAsar(
    files: Record<string, string>,
  ): { root: string; cleanup: () => void } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-asar-probe-test-'));
    const put = (rel: string, content: string): void => {
      const abs = path.join(root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
    };
    put('node_modules/momo-hub-protocol/package.json', JSON.stringify({ version: '0.7.7' }));
    put('node_modules/momo-hub-protocol/dist/version.js', "exports.PROTOCOL_VERSION = '1.14.0';\n");
    for (const [rel, content] of Object.entries(files)) {
      put(rel, content);
    }
    return {
      root,
      cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
    };
  }

  function runAsarProbe(asarRoot: string): Record<string, unknown> {
    const r = spawnSync(process.execPath, [ASAR_PROBE, asarRoot], {
      encoding: 'utf8',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    expect(r.status, `asar-probe 退出异常: ${r.stderr}`).toBe(0);
    return core.parseProbeOutput(r.stdout ?? '');
  }

  it('asar-probe.cjs 检查双入口：file-index-worker.js 直接或传递引入 electron 时并入 offenders', () => {
    const fake = makeFakeAsar({
      'dist/main/agent/runtime-entry.js': "const h = require('../hub/index');\n",
      'dist/main/hub/index.js': 'module.exports = {};\n',
      'dist/main/files/index/file-index-worker.js': "const bad = require('./bad-helper');\n",
      'dist/main/files/index/bad-helper.js': "const electron = require('electron');\nmodule.exports = electron;\n",
    });
    try {
      const verdict = runAsarProbe(fake.root);
      expect(verdict.error).toBeNull();
      expect(verdict.fileIndexGraphSize).toBe(2);
      expect(verdict.offenders).toEqual([
        { file: 'files/index/bad-helper.js', deps: ["require('electron')"] },
      ]);
    } finally {
      fake.cleanup();
    }
  });

  it('asar-probe.cjs：缺少 file-index-worker.js 时返回非空 error（防止打包漏打 worker）', () => {
    const fake = makeFakeAsar({
      'dist/main/agent/runtime-entry.js': "const h = require('../hub/index');\n",
      'dist/main/hub/index.js': 'module.exports = {};\n',
    });
    try {
      const verdict = runAsarProbe(fake.root);
      expect(typeof verdict.error).toBe('string');
      expect(String(verdict.error)).toContain('file-index-worker.js');
    } finally {
      fake.cleanup();
    }
  });

  it('asar-probe.cjs：真实构建产物双入口均零 electron 依赖', () => {
    const electronRoot = path.resolve(__dirname, '../..');
    const hasDist =
      fs.existsSync(path.join(electronRoot, 'dist/main/agent/runtime-entry.js')) &&
      fs.existsSync(path.join(electronRoot, 'dist/main/files/index/file-index-worker.js'));
    if (!hasDist) return;

    const verdict = runAsarProbe(electronRoot);
    expect(verdict.error).toBeNull();
    expect(verdict.offenders).toEqual([]);
    expect(verdict.hasHubIndex).toBe(true);
    expect(Number(verdict.graphSize)).toBeGreaterThanOrEqual(200);
    expect(Number(verdict.fileIndexGraphSize)).toBeGreaterThanOrEqual(4);
  });

  it.each(['package-win.mjs', 'package-mac.mjs', 'package-linux.mjs'])(
    '%s：G4 含 file-index-worker.js 干载校验（FILE_INDEX_WORKER_DRY_LOAD=1 + LOADED_OK）且通过语法检查',
    (scriptName) => {
      const fullPath = path.join(SCRIPTS, scriptName);
      const src = fs.readFileSync(fullPath, 'utf8');
      const code = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split('\n')
        .filter((l) => !/^\s*\/\//.test(l))
        .join('\n');

      expect(code).toContain('file-index-worker.js');
      expect(code).toContain('FILE_INDEX_WORKER_DRY_LOAD');
      expect(code).toContain('LOADED_OK');

      const syntax = spawnSync(process.execPath, ['--check', fullPath], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      });
      expect(syntax.status, `${scriptName} --check 失败`).toBe(0);
    },
  );
});
