#!/usr/bin/env node
// Momo Studio macOS 安装包标准化构建 + 门禁脚本（与 package-win.mjs 对等，门禁多一道）
//
// 用法（在 electron/ 目录）：
//   node scripts/package-mac.mjs                # 构建 + 打包 + 门禁
//   node scripts/package-mac.mjs --no-build     # 跳过构建（复用既有 dist）
//   node scripts/package-mac.mjs --skip-verify  # 只打包不跑门禁（不推荐，仅排障用）
//
// 经 pnpm 启动（pnpm package:mac）与直接用 node 启动，electron-builder 收集 node_modules
// 的方式不同，包内依赖布局也不同——与 CI 一致的是前者。
//
// 步骤：架构检查（只支持 Apple Silicon arm64，必须是第一件事）→ Node 版本（根 .nvmrc）→
//   记下构建前提交 → 三处版本一致 + 协议 pin + 仓库实装协议版本 → 原生模块预检 → 构建 →
//   打包 → 门禁 G1–G5 → 校验 dmg → 摘要（大小 / SHA256 / 版本 / 签名状态 / 提交）。
//
// 五道门禁（对打包产物做）：
//   G1 asar 内 momo-hub-protocol 版本与 electron/package.json 的 pin 一致；
//   G2 asar 内协议 PROTOCOL_VERSION 与仓库实装副本一致；
//   G3 runtime 与 file-index-worker 双子进程 eager 依赖图零 electron 运行期依赖（图规模 ≥ 200）；
//   G4 打包产物以 ELECTRON_RUN_AS_NODE 加载 runtime-entry.js 与 file-index-worker.js（干载）成功（LOADED_OK）；
//   G5 包内原生模块（better-sqlite3 / keytar / jieba）在打包运行时下真实加载
//      （与预检同一检查脚本 native-load-check.cjs，只是根目录换成包内 app.asar）。
//
// 不走命令行调用 electron-builder，用编程式接口 build()。两个坑：
//   1) `--` 之后的参数失效：pnpm 把 `--` 原样传下去，yargs 把其后的 --mac / --config.*
//      全当位置参数（2026-12-09 mac 打包实录）；
//   2) 命令行 `npmRebuild` 的生效是隐式行为：程序化接口直接给布尔值，不依赖 app-builder-lib
//      配置校验里的类型强转（不带 `--` 的命令行写法在 26.15.3 上是靠那层强转才生效的，
//      属隐式行为；scripts/package-win.mjs 走的是那种命令行形态）。
//   所以打包配置对象里把 npmRebuild 写成布尔 false，并显式指定本地 electronDist。
//
// 预检的理由：配置关掉了自动重建（npmRebuild 为布尔 false），node_modules 里的二进制
// 必须**已经是 Electron ABI**（ABI 统一，2026-11-13）。
// 预检只要几秒、构建要好几分钟——进构建之前先用要打进包里的那份 Electron 真实加载
// 一遍原生模块，不对就停下并给出 electron-rebuild 修复命令，不白跑一场构建。

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  artifactPaths,
  checkNodeVersion,
  describeNativeCheckSpawnFailure,
  describeSignature,
  formatRebuildRemedy,
  judgeGates,
  judgeNativeCheck,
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

const log = (m) => console.log(`[package-mac] ${m}`);
const die = (m) => {
  console.error(`\n[package-mac] ✗ ${m}`);
  process.exit(1);
};

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

// 子进程出问题的通用守卫（裁定：不让异常以堆栈形式冒出去）——
//   r.error：命令 / 二进制根本没启动起来，直接按失败收尾，消息带上 error.message 与 stderr。
// 预检与 G5 两处只用这一层（信号杀死交给判定模块的步骤分支人话），其余调用点用 guardSpawn。
function guardSpawnError(r, label) {
  if (r.error) {
    die(`${label}：启动失败（${r.error.message}）${r.stderr ? `\n${r.stderr}` : ''}`);
  }
}

// 通用守卫（error + 被信号杀死）。预检与 G5 不走这个：被信号杀死（status === null）在
// 那两处改走 describeNativeCheckSpawnFailure 的步骤分支（带前缀 / 修复命令 / 信号提示）。
function guardSpawn(r, label) {
  guardSpawnError(r, label);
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

// electron-builder afterPack 钩子：删掉产物 .app 里的 Electron 出厂 default_app.asar——
// 自定义 Electron 分发包时 electron-builder 不做这一步清理，而本 App 用不到它。
// 在 appOutDir 里找以 .app 结尾的那一项（不假设产物名）；不存在就什么都不做，删除失败只警告。
function removeDefaultApp(context) {
  const appBundle = fs.readdirSync(context.appOutDir).find((name) => name.endsWith('.app'));
  if (!appBundle) return;
  const defaultAppAsar = path.join(context.appOutDir, appBundle, 'Contents', 'Resources', 'default_app.asar');
  if (!fs.existsSync(defaultAppAsar)) return;
  try {
    fs.rmSync(defaultAppAsar);
    log(`清理 default_app.asar：${defaultAppAsar}`);
  } catch (e) {
    console.warn(`[package-mac] ⚠ 删除 default_app.asar 失败（忽略）：${e.message}`);
  }
}

async function main() {
  // ─── 1) 架构（第一件事：只在 Apple Silicon 上验证过）───
  if (process.arch !== 'arm64') {
    die(
      `目前只支持 Apple Silicon（arm64），未在 ${process.arch} 上验证。` +
        'Apple Silicon 上若用的是 x64（Rosetta）的 Node，请换用 arm64 的 Node',
    );
  }

  // ─── 2) Node 版本（读根 .nvmrc，不写死数字；MOMO_ALLOW_ANY_NODE=1 可跳过）───
  if (process.env.MOMO_ALLOW_ANY_NODE !== '1') {
    const nvmrcPath = path.join(repoRoot, '.nvmrc');
    const nvmrc = fs.existsSync(nvmrcPath) ? fs.readFileSync(nvmrcPath, 'utf8') : null;
    const nodeCheck = checkNodeVersion(process.versions.node, nvmrc);
    if (!nodeCheck.ok) die(nodeCheck.message);
    log(`Node 版本检查：${nodeCheck.message}`);
  } else {
    log('Node 版本检查：跳过（MOMO_ALLOW_ANY_NODE=1）');
  }

  // ─── 3) 记下构建前的提交（摘要时对比；只警告不中止，读不到按「未知」处理）───
  const headBefore = gitHead() ?? '未知';
  const statusBefore = gitStatus();
  log(`构建前提交：${headBefore}${statusBefore ? '（工作区有未提交改动）' : ''}`);

  // ─── 4) 三处版本一致 + 协议 pin + 仓库实装协议版本 ───
  const electronPkg = readJson(path.join(electronRoot, 'package.json'));
  const version = resolveVersion({
    root: readJson(path.join(repoRoot, 'package.json')).version,
    electron: electronPkg.version,
    renderer: readJson(path.join(repoRoot, 'renderer', 'package.json')).version,
  });
  const pin = parseProtocolPin(electronPkg.dependencies['momo-hub-protocol']);
  // 仓库实装的协议版本：文件不存在与缺 PROTOCOL_VERSION 都按读不到处理，早停给人话——
  // 文件缺失（依赖没装）是主要场景，不能让它走最外层兜底报英文原始错误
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
      '读不到仓库实装的协议版本（文件不存在，或里面没有 PROTOCOL_VERSION）：electron/node_modules/momo-hub-protocol/dist/version.js。依赖未安装？先在仓库根执行 npx pnpm@9.0.0 install',
    );
  }
  log(`目标版本：${version} / 协议 pin：${pin.pinTag}`);

  // ─── 5) 原生模块预检（在构建之前：预检几秒、构建好几分钟，不过就该早停）───
  const requireFromElectron = createRequire(path.join(electronRoot, 'package.json'));
  const electronExe = requireFromElectron('electron'); // electron 包导出可执行文件路径字符串（同 scripts/test.mjs）
  const expectedElectronVersion = readJson(
    path.join(electronRoot, 'node_modules', 'electron', 'package.json'),
  ).version;
  const nativeLoadCheck = path.join(electronRoot, 'scripts', 'native-load-check.cjs');
  const nativeExpected = { expectedElectronVersion, expectedArch: 'arm64' };
  // 预检与 G5 各自的步骤前缀：子进程异常退出与判定不通过两种失败消息共用（字面量只写一遍）
  const PRECHECK_PREFIX = '原生模块预检未通过（打包跳过了自动重建，二进制必须已是 Electron ABI）';
  const G5_PREFIX = 'G5 失败（包内原生模块加载）';
  // 预检不过时给人执行的修复命令——恒带绝对路径的 cd 前缀，在任何目录下照贴都能执行
  //（pnpm run 会把工作目录切到 electron/，脚本进程的 process.cwd() 不等于人的终端目录，
  // 从仓库根照贴不带 cd 的裸命令会落空）。用 -o（only）不用 -w：@electron/rebuild 4.2.0
  // 里 -w 是 extraModules「额外加上」，并不限制范围，照样会扫到 canvas（electron 生产
  // 依赖 pdfjs-dist 的可选依赖，本机没有 pkg-config 编不了）并以退出码 255 失败；-o 才是
  // onlyModules「只重建这两个」（2026-12-10 实跑取证，仓库 CI 同款写法）。
  const rebuildRemedy = formatRebuildRemedy(electronRoot);
  log(`原生模块预检（Electron ${expectedElectronVersion}）…`);
  const pre = spawnSync(electronExe, [nativeLoadCheck, electronRoot], {
    cwd: electronRoot,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
  });
  // 启动不了的走通用守卫；被信号杀死 / 非 0 退出 / 无输出（含只有空白）走步骤分支，
  // 由判定模块的 describeNativeCheckSpawnFailure 给完整消息（前缀 + 信号名或退出码 + stderr + 修复命令）
  guardSpawnError(pre, '原生模块预检（native-load-check）');
  const preFailure = describeNativeCheckSpawnFailure(pre, {
    prefix: PRECHECK_PREFIX,
    // 修复命令见 rebuildRemedy（恒带绝对路径前缀；用 -o 不用 -w 的理由在那边的注释里）
    remedy: rebuildRemedy,
    signalHint:
      '预检进程被信号杀死——可能是 `.node` 的签名态损坏，见 AGENTS.md 陷阱表「ABI 反复横跳后 vitest 全仓 SIGKILL」',
  });
  if (preFailure !== null) die(preFailure);
  const preVerdict = judgeNativeCheck(parseProbeOutput(pre.stdout ?? ''), nativeExpected);
  if (!preVerdict.ok) {
    die(
      `${PRECHECK_PREFIX}：\n${preVerdict.reasons.map((r) => `  - ${r}`).join('\n')}` +
        `\n修复：${rebuildRemedy}`,
    );
  }
  log('✓ 原生模块预检通过（better-sqlite3 / keytar / jieba 均可加载）');

  // ─── 6) 构建 ───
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

  // ─── 7) 打包（编程式接口，坑见头注释）───
  const { build, Platform, Arch } = requireFromElectron('electron-builder');
  const electronPkgDir = path.dirname(requireFromElectron.resolve('electron/package.json'));
  log(`打包：electron-builder mac dmg（arm64）`);
  try {
    await build({
      projectDir: electronRoot,
      targets: Platform.MAC.createTarget(['dmg'], Arch.arm64),
      publish: 'never',
      config: {
        npmRebuild: false,
        // electronDist 必须是包含 Electron.app 的目录。不能写 path.dirname(electronExe)：
        // mac 上可执行文件在 Electron.app/Contents/MacOS/ 里面，它的上一级不是 dist；
        // Windows 的 electron.exe 直接躺在 dist 里，所以那边（package-win.mjs）可以那么写。
        electronDist: path.join(electronPkgDir, 'dist'),
        afterPack: removeDefaultApp,
      },
    });
  } catch (e) {
    die(e.message);
  }

  // ─── 8) 产物路径与存在性检查（--skip-verify 也要查：缺文件在这里就说人话，
  //        别落到 hdiutil 的英文报错）───
  const { appPath, binaryPath, asarPath, dmgPath } = artifactPaths({
    version,
    arch: 'arm64',
    outputDir: path.join(electronRoot, electronPkg.build.directories.output),
    productName: electronPkg.build.productName,
    executableName: electronPkg.build.executableName,
  });
  if (!fs.existsSync(appPath)) die(`产物缺失：${appPath}`);
  if (!fs.existsSync(binaryPath)) die(`产物缺失：${binaryPath}`);
  if (!fs.existsSync(asarPath)) die(`产物缺失：${asarPath}`);
  if (!fs.existsSync(dmgPath)) die(`产物缺失：${dmgPath}`);
  // 产物内容的存在性检查（图标 / renderer / extraResources 四个目录）——
  // 属于存在性检查，不设门禁编号
  const resourcesDir = path.join(appPath, 'Contents', 'Resources');
  for (const p of [
    path.join(resourcesDir, 'icon.icns'),
    path.join(resourcesDir, 'renderer', 'index.html'),
    ...['agents', 'marketplace', 'fonts', 'skills'].map((name) => path.join(resourcesDir, name)),
  ]) {
    if (!fs.existsSync(p)) die(`产物缺失：${p}`);
  }
  if (!skipVerify) {
    // G1–G3：一次探针跑三道判定（asar-probe.cjs 由打包产物自带运行时执行）
    const probeRun = spawnSync(binaryPath, [path.join(electronRoot, 'scripts', 'asar-probe.cjs'), asarPath], {
      encoding: 'utf8',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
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

    // G5：包内原生模块在打包运行时下真实加载（与预检同一脚本，根换成 asar）
    const g5Run = spawnSync(binaryPath, [nativeLoadCheck, asarPath], {
      encoding: 'utf8',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    // 同预检：启动不了的走通用守卫，其余异常退出走步骤分支
    guardSpawnError(g5Run, '门禁 G5（包内原生模块加载）');
    const g5Failure = describeNativeCheckSpawnFailure(g5Run, {
      prefix: G5_PREFIX,
      remedy: null,
      signalHint: null,
    });
    if (g5Failure !== null) die(g5Failure);
    const g5Verdict = judgeNativeCheck(parseProbeOutput(g5Run.stdout ?? ''), nativeExpected);
    if (!g5Verdict.ok) {
      die(`${G5_PREFIX}：\n${g5Verdict.reasons.map((r) => `  - ${r}`).join('\n')}`);
    }
    log('✓ G5 包内原生模块可加载（better-sqlite3 / keytar / jieba）');
  }

  // ─── 9) 校验 dmg ───
  const hd = spawnSync('hdiutil', ['verify', dmgPath], { encoding: 'utf8' });
  guardSpawn(hd, 'hdiutil verify');
  if (hd.status !== 0) {
    die(`dmg 校验失败（hdiutil verify exit ${hd.status}）：\n${hd.stdout}\n${hd.stderr}`);
  }
  log('✓ hdiutil verify 通过');

  // ─── 10) 摘要 ───
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(dmgPath)).digest('hex');
  const sizeMb = (fs.statSync(dmgPath).size / 1024 / 1024).toFixed(2);
  log('');
  log(`✓ 安装包：${dmgPath}（${sizeMb} MB）`);
  log(`✓ SHA256：${sha256}`);
  log(`✓ 版本：${version} / 协议 pin ${pin.pinTag}`);

  // 签名状态：codesign -dv 的内容走 stderr，且未签名时退出码非零——stdout 与 stderr
  // 拼在一起交给 describeSignature，不因退出码中止；没有 Identifier= 行自然判 unsigned。
  // codesign 本身起不来（error）时不报「未签名」，如实说无法确认。
  const cs = spawnSync('codesign', ['-dv', appPath], { encoding: 'utf8' });
  if (cs.error) {
    log(`⚠ 无法确认签名状态：${cs.error.message}`);
  } else {
    const sig = describeSignature((cs.stdout ?? '') + (cs.stderr ?? ''));
    if (sig.status === 'signed') {
      log(`✓ 签名状态：已签名：${sig.identifier}`);
    } else if (sig.status === 'adhoc') {
      log(`✓ 签名状态：ad-hoc 签名：${sig.identifier}`);
    } else {
      log('✓ 签名状态：未签名：拷给他人前对方需先执行 xattr -dr com.apple.quarantine');
    }
  }

  // 提交核对：构建期间提交号变了 / 工作区不干净，都只警告（产物归属存疑但不中止）；
  // git 状态读不到时两项都跳过（无从对比）
  const headAfter = gitHead() ?? '未知';
  const statusAfter = gitStatus();
  if (headAfter !== headBefore) {
    log(`⚠ 构建期间提交号由 ${headBefore} 变为 ${headAfter}，产物对应的提交不确定`);
  }
  if (statusAfter !== null && statusAfter !== '') {
    log('⚠ 工作区有未提交改动，产物不对应任何一个提交');
  }
}

// 依赖没装的典型报错：require 解析不到入口依赖（electron / electron-builder / momo-hub-protocol），
// 或文件层面的 ENOENT 且路径涉及 node_modules——两类都补一行安装提示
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
