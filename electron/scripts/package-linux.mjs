#!/usr/bin/env node
// Momo Studio Linux 安装包标准化构建 + 门禁脚本（与 package-win.mjs 对等：G1–G4 同口径）
//
// 背景：三平台出包收敛到标准化脚本（mac / win 已就位，本脚本补齐 Linux），CI 与本机共用
// 同一条命令、门禁随脚本自带。产物风险与平台无关：agent runtime 子进程以
// ELECTRON_RUN_AS_NODE 运行，asar 内没有 electron npm 包，只要 runtime-entry 的静态
// 依赖图里出现顶层 require('electron')，子进程即 boot 即崩；打包产物里的
// momo-hub-protocol 副本陈旧（跨端协议错配）同理——源码正确不代表发出去的包正确。
//
// 用法（在 electron/ 目录）：
//   node scripts/package-linux.mjs                # 构建 + 打包 + 门禁
//   node scripts/package-linux.mjs --no-build     # 跳过构建（复用既有 dist）
//   node scripts/package-linux.mjs --skip-verify  # 只打包不跑门禁（不推荐，仅排障用）
//
// 四道门禁（对打包产物做，清单与 package-win.mjs 一致）：
//   G1 asar 内 momo-hub-protocol 版本与 electron/package.json 的 pin 一致；
//   G2 asar 内协议 PROTOCOL_VERSION 与仓库实装副本一致；
//   G3 runtime 与 file-index-worker 双子进程 eager 依赖图零 electron 运行期依赖（图规模 ≥ 200）；
//   G4 打包产物以 ELECTRON_RUN_AS_NODE 加载 runtime-entry.js 与 file-index-worker.js（干载）成功（LOADED_OK）。
//
// 与 mac 的差异（流程骨架取自 package-mac.mjs，mac 专属的假设在本地化，不动 mac 脚本）：
//   判定逻辑复用 scripts/lib/package-mac-core.mjs 的平台无关部分（resolveVersion /
//   parseProtocolPin / readProtocolVersion / parseProbeOutput / judgeGates）；core 的
//   artifactPaths() 是 mac 专属（.app 路径 / mac-arm64 目录 / 只认 arm64），Linux 的
//   产物路径在本脚本内按 linux-unpacked 目录与产物扩展名现算。mac 独有的 G5（包内原生
//   模块真实加载）、构建前原生预检、架构 / Node 版本 / 签名状态检查不搬（win 也没有）。
//   Electron 二进制按需下载是同款不是差异（记进差异清单防再丢）：pnpm install 不执行
//   electron 的 postinstall（CI 实证，Build #31），mac 脚本在解析 electronDist 前
//   require('electron')，electron 包的 index.js 发现 path.txt / dist 缺失会自动跑
//   install.js 按需下载自愈——本脚本第 3 步同款，缺这步 electronDist 必空。
//   mac 的 afterPack: removeDefaultApp（清掉包内惰性的 default_app.asar）未移植——
//   electron-builder 对 Linux target 不做该清理（app-builder-lib 无此代码路径，终审
//   grep 实证），AppImage/deb 会带 ~亚 MB 惰性死重（app.asar 优先加载，零功能影响）；
//   「与 mac 的差异」之一，终审裁定 parked-ok（2026-12-13）。
//
// 已知限制：
//   G5（包内原生模块真实加载，mac 独有）暂缺——对等 win 口径；linux-unpacked 里的原生
//   模块 ABI 由 CI job 的 electron-rebuild 步骤保证是 Electron ABI，脚本内不做二次预检
//   （与 win 一致，依赖 job 步骤次序）。
//
// 打包不走命令行调用 electron-builder，用编程式接口 build()（package-mac.mjs 的形态，
// 两个坑在源头不存在）：① `--` 之后的参数失效（pnpm 原样透传、yargs 全当位置参数）；
// ② 命令行 npmRebuild 的生效靠配置校验里的类型强转，属隐式行为。配置对象里 npmRebuild
// 写布尔 false、并显式指定本地 electronDist——electron-builder 默认 npmRebuild 会扫整个
// pnpm workspace，canvas（pdfjs-dist 可选依赖）在 runner 上必然重建失败。
// 配置对象复用 electron/package.json 的 build 段：electron-builder 从 projectDir 读
// package.json 的 "build" 字段，把传入的 config 深合并上去；linux target 由 targets 参数
// 覆盖为 AppImage + deb（x64，与 build 段的声明一致）。
//
// 经 pnpm 启动（pnpm --filter ./electron package:linux，CI 的调用形态）与直接用 node
// 启动，electron-builder 收集 node_modules 的方式不同——与 CI 一致的是前者。

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  judgeGates,
  parseProbeOutput,
  parseProtocolPin,
  readProtocolVersion,
  resolveVersion,
} from './lib/package-mac-core.mjs';

const electronRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(electronRoot, '..');
const argv = process.argv.slice(2);
const skipBuild = argv.includes('--no-build');
const skipVerify = argv.includes('--skip-verify');

const log = (m) => console.log(`[package-linux] ${m}`);
const die = (m) => {
  console.error(`\n[package-linux] ✗ ${m}`);
  process.exit(1);
};

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

// 子进程出问题的通用守卫（error：命令根本没启动起来；status === null：被信号杀死）——
// 两类都按失败收尾并带上 stderr，不让异常以堆栈形式冒出去
function guardSpawn(r, label) {
  if (r.error) {
    die(`${label}：启动失败（${r.error.message}）${r.stderr ? `\n${r.stderr}` : ''}`);
  }
  if (r.status === null) {
    die(`${label}：进程被信号终止（${r.signal}）${r.stderr ? `\n${r.stderr}` : ''}`);
  }
}

// git 信息只用于摘要对照（设计本意：只警告不中止）——不设守卫：启动失败、非 0 退出时
// log 一行 ⚠ 并返回 null，脚本继续（status 的空输出是「干净」，不算失败）
function gitInfo(args) {
  const r = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  const reason = r.error
    ? r.error.message
    : r.status === null
      ? r.signal
        ? `被信号 ${r.signal} 终止`
        : '被信号终止'
      : r.status !== 0
        ? `exit ${r.status}`
        : null;
  if (reason !== null) {
    log(`⚠ 无法读取 git 状态：git ${args.join(' ')} 失败（${reason}）`);
    return null;
  }
  return (r.stdout ?? '').trim();
}

// 提交号：读不到或没有输出都按「未知」处理（返回 null）
function gitHead() {
  const out = gitInfo(['rev-parse', '--short', 'HEAD']);
  if (out === null) return null;
  if (out === '') {
    log('⚠ 无法读取 git 状态：git rev-parse --short HEAD 没有输出');
    return null;
  }
  return out;
}

// 工作区状态：'' = 干净，非空 = 有改动，null = 读不到
function gitStatus() {
  return gitInfo(['status', '--porcelain']);
}

async function main() {
  // ─── 1) 记下构建前的提交（摘要时对比；只警告不中止，读不到按「未知」处理）───
  const headBefore = gitHead() ?? '未知';
  const statusBefore = gitStatus();
  log(`构建前提交：${headBefore}${statusBefore ? '（工作区有未提交改动）' : ''}`);

  // ─── 2) 三处版本一致 + 协议 pin 形态 ───
  const electronPkg = readJson(path.join(electronRoot, 'package.json'));
  const version = resolveVersion({
    root: readJson(path.join(repoRoot, 'package.json')).version,
    electron: electronPkg.version,
    renderer: readJson(path.join(repoRoot, 'renderer', 'package.json')).version,
  });
  const pin = parseProtocolPin(electronPkg.dependencies?.['momo-hub-protocol'] ?? '');
  log(`目标版本：${version} / 协议 pin：${pin.pinTag}`);
  log(`✓ 三处版本一致：${version}`);

  // ─── 3) Electron 二进制就绪（pnpm install 不执行 electron 的 postinstall，CI 上二进制
  //        常缺失——Build #31 实证；require('electron') 在 path.txt / dist 缺失时自动跑
  //        electron 包 index.js 自带的 install.js 按需下载，package-mac.mjs 同款自愈）───
  const requireFromElectron = createRequire(path.join(electronRoot, 'package.json'));
  log('Electron 二进制就绪检查（缺失时按需下载）…');
  // electron 包导出可执行文件路径字符串（同 scripts/test.mjs / package-mac.mjs）；本步骤
  // 要的主要是 require 的副作用——下载幂等，二进制已在位时只是读一次 path.txt
  const electronExe = requireFromElectron('electron');
  // Linux 的 Electron 二进制直接躺在 electron 包的 dist/ 目录里（mac 上它在
  // Electron.app/Contents/MacOS/ 里，所以 mac 脚本不能写 path.dirname(require('electron'))）；
  // 这里统一取「electron 包目录 + dist」，跨平台都对
  const electronPkgDir = path.dirname(requireFromElectron.resolve('electron/package.json'));
  const electronDist = path.join(electronPkgDir, 'dist');
  if (!fs.existsSync(electronDist)) {
    die(
      `Electron 二进制目录不存在：${electronDist}——electron postinstall 未运行且按需下载未产出 dist，` +
        `手动补装后重试：node ${path.join(electronPkgDir, 'install.js')}`,
    );
  }
  log(`✓ Electron 二进制就绪：${electronExe}`);

  // ─── 4) 构建（Linux 直接调 npx，无 win 的 cmd.exe 中转）───
  if (!skipBuild) {
    log('构建：npx pnpm@9.0.0 -r build（renderer tsc+vite / electron tsc）');
    const buildRun = spawnSync('npx', ['pnpm@9.0.0', '-r', 'build'], {
      cwd: repoRoot,
      stdio: 'inherit',
      env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=4096' },
    });
    guardSpawn(buildRun, '构建');
    if (buildRun.status !== 0) die(`构建失败（exit ${buildRun.status}）`);
  }
  if (!fs.existsSync(path.join(electronRoot, 'dist', 'main', 'index.js'))) {
    die('electron/dist/main/index.js 不存在，先构建（去掉 --no-build）');
  }
  if (!fs.existsSync(path.join(repoRoot, 'renderer', 'dist', 'index.html'))) {
    die('renderer/dist/index.html 不存在，先构建（去掉 --no-build）');
  }

  // ─── 5) 打包（编程式接口，配置复用 package.json 的 build 段，坑见头注释）───
  const { build, Platform, Arch } = requireFromElectron('electron-builder');
  log('打包：electron-builder linux AppImage + deb（x64）');
  try {
    await build({
      projectDir: electronRoot,
      targets: Platform.LINUX.createTarget(['AppImage', 'deb'], Arch.x64),
      publish: 'never',
      config: {
        npmRebuild: false,
        // electronDist 的取法（electron 包目录 + dist）与 mac 不能写可执行文件所在目录的
        // 原因见第 3 步注释
        electronDist,
      },
    });
  } catch (e) {
    die(e.message);
  }

  // ─── 6) 产物路径与存在性检查（--skip-verify 也要查：缺文件在这里就说人话）───
  const outputDir = path.join(electronRoot, electronPkg.build.directories.output);
  // linux-unpacked 是 electron-builder 的中间产物，AppImage / deb 均由它派生；目录不存在
  // 时给人话（R3：不抛裸堆栈）——它没有产出说明打包并未成功
  const unpackedDir = path.join(outputDir, 'linux-unpacked');
  if (!fs.existsSync(unpackedDir)) {
    die(
      `中间产物目录不存在：${unpackedDir}——AppImage / deb 均由 linux-unpacked 派生，` +
        '它没有产出说明打包未成功，请检查上方 electron-builder 的日志',
    );
  }
  const binaryPath = path.join(unpackedDir, electronPkg.build.executableName);
  const asarPath = path.join(unpackedDir, 'resources', 'app.asar');
  if (!fs.existsSync(binaryPath)) die(`产物缺失：${binaryPath}`);
  if (!fs.existsSync(asarPath)) die(`产物缺失：${asarPath}`);
  // 安装包按扩展名现算再按版本过滤（electron-builder 的 Linux 默认命名含版本号；过滤掉
  // 旧版本产物，避免上一次出包的残留鱼目混珠）
  const installers = fs
    .readdirSync(outputDir)
    .filter((n) => (n.endsWith('.AppImage') || n.endsWith('.deb')) && n.includes(version))
    .map((n) => path.join(outputDir, n));
  const appImages = installers.filter((p) => p.endsWith('.AppImage'));
  const debs = installers.filter((p) => p.endsWith('.deb'));
  if (appImages.length === 0) die(`未生成 AppImage（版本 ${version}）：${outputDir}`);
  if (debs.length === 0) die(`未生成 deb（版本 ${version}）：${outputDir}`);

  // ─── 7) 门禁 G1–G4 ───
  if (!skipVerify) {
    // G2 的对照基准：仓库实装副本的协议版本（文件不存在与缺 PROTOCOL_VERSION 都按读不到
    // 处理，早停给人话——依赖没装是主要场景，不能走最外层兜底报英文原始错误）
    let installedProtocol = null;
    try {
      installedProtocol = readProtocolVersion(
        fs.readFileSync(
          path.join(electronRoot, 'node_modules', 'momo-hub-protocol', 'dist', 'version.js'),
          'utf8',
        ),
      );
    } catch {
      installedProtocol = null;
    }
    if (installedProtocol === null) {
      die(
        'G2 无法校验：读不到仓库实装的协议版本（electron/node_modules/momo-hub-protocol/dist/version.js）。依赖未安装？先在仓库根执行 npx pnpm@9.0.0 install',
      );
    }

    // G1–G3：一次探针跑三道判定（asar-probe.cjs 由打包产物自带运行时执行）
    const probeRun = spawnSync(
      binaryPath,
      [path.join(electronRoot, 'scripts', 'asar-probe.cjs'), asarPath],
      { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } },
    );
    guardSpawn(probeRun, '门禁探针（asar-probe）');
    const probe = parseProbeOutput(probeRun.stdout ?? '');
    const gates = judgeGates(probe, { pinVersion: pin.pinVersion, installedProtocol });
    if (!gates.G1 || !gates.G2 || !gates.G3) {
      die(`门禁未通过：\n${gates.reasons.join('\n')}`);
    }
    log(`✓ G1 asar 内协议包版本 = ${probe.protocolPkg}（与 pin ${pin.pinTag} 一致）`);
    log(`✓ G2 asar 内协议版本 = ${probe.protocolVersion}（与仓库实装一致）`);
    log(
      `✓ G3 eager 图 runtime=${probe.graphSize} 模块 / file-index-worker=${probe.fileIndexGraphSize ?? '?'} 模块，零 electron 运行期依赖`,
    );

    // G4：打包运行时真实加载 runtime-entry（历史 P0 的真实崩溃点）
    const loadRun = spawnSync(
      binaryPath,
      [
        '-e',
        "require(process.argv[process.argv.length-1]);console.log('LOADED_OK')",
        path.join(asarPath, 'dist', 'main', 'agent', 'runtime-entry.js'),
      ],
      { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } },
    );
    guardSpawn(loadRun, '门禁 G4（runtime-entry 加载）');
    if (loadRun.status !== 0 || !(loadRun.stdout ?? '').includes('LOADED_OK')) {
      die(`G4 失败：打包 runtime-entry 加载失败\n${loadRun.stdout}\n${loadRun.stderr}`);
    }
    log('✓ G4 ELECTRON_RUN_AS_NODE 下 runtime-entry 加载成功（LOADED_OK）');

    // G4（文件索引子进程）：干载守卫校验 file-index-worker.js 可正常加载且不阻塞事件循环
    const workerLoadRun = spawnSync(
      binaryPath,
      [
        '-e',
        "require(process.argv[process.argv.length-1]);console.log('LOADED_OK')",
        path.join(asarPath, 'dist', 'main', 'files', 'index', 'file-index-worker.js'),
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          FILE_INDEX_WORKER_DRY_LOAD: '1',
        },
      },
    );
    guardSpawn(workerLoadRun, '门禁 G4（file-index-worker 加载）');
    if (workerLoadRun.status !== 0 || !(workerLoadRun.stdout ?? '').includes('LOADED_OK')) {
      die(`G4 失败：打包 file-index-worker 加载失败\n${workerLoadRun.stdout}\n${workerLoadRun.stderr}`);
    }
    log('✓ G4 ELECTRON_RUN_AS_NODE 下 file-index-worker 加载成功（LOADED_OK）');
  }

  // ─── 8) 摘要 ───
  log('');
  for (const installer of installers) {
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(installer)).digest('hex');
    const sizeMb = (fs.statSync(installer).size / 1024 / 1024).toFixed(2);
    log(`✓ 安装包：${installer}（${sizeMb} MB）`);
    log(`✓ SHA256：${sha256}`);
  }
  log(`✓ 版本：${version} / 协议 pin ${pin.pinTag}`);

  // 提交核对：构建期间提交号变了 / 工作区不干净，都只警告（产物归属存疑但不中止）；
  // git 状态读不到时两项都跳过（无从对比）
  const headAfter = gitHead() ?? '未知';
  const statusAfter = gitStatus();
  log(`✓ 提交：${headAfter}`);
  if (headAfter !== headBefore) {
    log(`⚠ 构建期间提交号由 ${headBefore} 变为 ${headAfter}，产物对应的提交不确定`);
  }
  if (statusAfter !== null && statusAfter !== '') {
    log('⚠ 工作区有未提交改动，产物不对应任何一个提交');
  }
}

// 依赖没装的典型报错：require 解析不到入口依赖（electron / electron-builder /
// momo-hub-protocol），或文件层面的 ENOENT 且路径涉及 node_modules——两类都补一行安装提示
function withDepsHint(message) {
  if (
    /Cannot find module '(electron|electron-builder|momo-hub-protocol)/.test(message) ||
    (message.includes('ENOENT') && message.includes('node_modules'))
  ) {
    return `${message}\n依赖未安装？先在仓库根执行 npx pnpm@9.0.0 install`;
  }
  return message;
}

// 最外层兜底：main() 抛出的任何错误（含判定模块的 PackageMacError）都经 die 报出，
// 不打印堆栈（裁定：失败一律是人话一行）
main().catch((e) => die(withDepsHint(e.message)));
