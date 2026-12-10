// electron/scripts/lib/package-mac-core.mjs
//
// mac 打包命令（后续任务的 package-mac.mjs 接入）的判定逻辑纯函数模块：
// 只做解析与判定，不碰文件系统、不碰子进程、不读环境变量——入口脚本负责
// 读文件 / 起子进程，把原料交给这里，拿回结构化结论再决定下一步。
// 门禁口径与 Windows 侧 package-win.mjs 对齐：
//   G1 asar 内协议包版本 = electron/package.json 的 pin
//   G2 asar 内协议 PROTOCOL_VERSION = 仓库实装副本
//   G3 runtime 子进程 eager 依赖图零 electron 运行期依赖，且图规模达下限
// 类型声明在同目录 package-mac-core.d.mts（electron 未开 allowJs，测试经它取型）。

import path from 'node:path';

/** 判定 / 解析失败的统一错误类型；入口脚本捕获后按打包失败收尾 */
export class PackageMacError extends Error {}

/** G3 的 eager 依赖图规模下限（与 package-win.mjs 的 < 200 同值） */
const MIN_GRAPH_SIZE = 200;

/** 原生自检的读写回读哨兵值（由 native-load-check.cjs 写入并读回） */
const NATIVE_ROUNDTRIP_VALUE = 42;

/** 消息里展示可选字段：缺失（undefined / null）时给「读不到」，避免出现字面 undefined */
const show = (value) => (value === null || value === undefined ? '(读不到)' : String(value));

/**
 * 三处 package.json 版本一致性：全部 trim 后比较，返回去掉空白的版本；
 * 任一处 trim 后不同（空串按不一致处理）抛 PackageMacError，消息带各处原始值。
 */
export function resolveVersion(versions) {
  const trimmed = [versions.root.trim(), versions.electron.trim(), versions.renderer.trim()];
  if (trimmed.some((v) => v === '') || new Set(trimmed).size !== 1) {
    throw new PackageMacError(
      `三处 package.json 版本不一致：root=${versions.root}，electron=${versions.electron}，` +
        `renderer=${versions.renderer}（比较忽略首尾空白，空串视为不一致）`,
    );
  }
  return trimmed[1];
}

/**
 * 解析协议包依赖的 pin 形态 github:owner/repo#vX.Y.Z（正则同 package-win.mjs）。
 * 不是该形态时抛 PackageMacError。
 */
export function parseProtocolPin(depSpec) {
  const pinTag = (depSpec.match(/#(v[\d.]+)$/) ?? [])[1];
  if (!pinTag) {
    throw new PackageMacError(`momo-hub-protocol 依赖不是 #vX.Y.Z 形态：${depSpec}`);
  }
  return { pinTag, pinVersion: pinTag.slice(1) };
}

/** 从 version.js 源码读 PROTOCOL_VERSION 赋值（正则同 package-win.mjs）；读不到返回 null */
export function readProtocolVersion(versionJsSource) {
  const matched = versionJsSource.match(/PROTOCOL_VERSION = '([^']+)'/);
  return matched ? matched[1] : null;
}

/**
 * 探针 stdout → 结论对象：从最后一行往前找第一行 JSON.parse 成功且结果为
 * 「非数组、非 null 的对象」的行（告警行、数组行、空行都跳过）。
 * 找不到抛 PackageMacError，消息带原文的前 200 个字符。
 */
export function parseProbeOutput(stdout) {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // 不是 JSON 的行（构建器告警等）→ 继续往前找
    }
  }
  throw new PackageMacError(
    `探针输出里没有可解析的 JSON 结论行，原文（前 200 字符）：${stdout.slice(0, 200)}`,
  );
}

/**
 * asar 探针结论 → 三道门禁判定。字段缺失一律按不满足处理，不抛异常；
 * 探针自报 error（非 null / 非 undefined）时三道全判失败，并把 error 文本放进 reasons。
 */
export function judgeGates(probe, expected) {
  if (probe.error !== null && probe.error !== undefined) {
    return { G1: false, G2: false, G3: false, reasons: [`探针自检异常：${show(probe.error)}`] };
  }

  const reasons = [];

  // G1：asar 内协议包版本 = pin
  const g1 = probe.protocolPkg === expected.pinVersion;
  if (!g1) {
    reasons.push(
      `G1 失败：asar 内 momo-hub-protocol=${show(probe.protocolPkg)}，pin=${expected.pinVersion}（pnpm install 未同步？）`,
    );
  }

  // G2：asar 内协议 PROTOCOL_VERSION = 仓库实装副本（实装读不到时 expected.installedProtocol 为 null → 判失败）
  const g2 =
    typeof probe.protocolVersion === 'string' && probe.protocolVersion === expected.installedProtocol;
  if (!g2) {
    reasons.push(
      `G2 失败：asar 内协议 ${show(probe.protocolVersion)}，仓库实装 ${show(expected.installedProtocol)}`,
    );
  }

  // G3：eager 依赖图零 electron 运行期依赖，且 hub/index 在、图规模达下限
  const offenders = Array.isArray(probe.offenders) ? probe.offenders : null;
  const graphSize = typeof probe.graphSize === 'number' ? probe.graphSize : null;
  let g3 = offenders !== null && offenders.length === 0;
  if (offenders === null) {
    reasons.push('G3 失败：探针未返回 eager 依赖图（offenders 缺失）');
  } else if (offenders.length > 0) {
    const detail = offenders
      .map((o) => `  ${show(o?.file)}: ${(Array.isArray(o?.deps) ? o.deps : []).join(' | ')}`)
      .join('\n');
    reasons.push(`G3 失败：runtime 子进程依赖图内出现 electron 运行期依赖（打包后必崩）：\n${detail}`);
  }
  if (probe.hasHubIndex !== true || graphSize === null || graphSize < MIN_GRAPH_SIZE) {
    g3 = false;
    reasons.push(
      `G3 自检失败：图规模异常（${graphSize === null ? '读不到' : graphSize} 模块，含 hub/index=${probe.hasHubIndex === true}）`,
    );
  }

  return { G1: g1, G2: g2, G3: g3, reasons };
}

/**
 * 原生加载自检（better-sqlite3 读写回读 / keytar / jieba / Electron 版本与架构对口）结论判定：
 * 逐项检查、逐条收集原因，全部通过才 ok；result 带 error 时判失败并原样带上。
 * result 本身不是对象（unknown）时按全部不满足处理，不抛异常。
 */
export function judgeNativeCheck(result, expected) {
  const data = result !== null && typeof result === 'object' ? result : {};
  if (data.error) {
    return { ok: false, reasons: [`原生自检异常：${show(data.error)}`] };
  }

  const reasons = [];

  // better-sqlite3：写读回读的哨兵值对得上（没跑起来 / 值不对都算失败）
  const sqlite = data.sqlite !== null && typeof data.sqlite === 'object' ? data.sqlite : null;
  if (sqlite === null || sqlite.a !== NATIVE_ROUNDTRIP_VALUE) {
    reasons.push(
      `better-sqlite3 读写回读失败：期望 ${NATIVE_ROUNDTRIP_VALUE}，实际 ` +
        `${sqlite === null ? '(没有 sqlite 结果)' : show(sqlite.a)}`,
    );
  }
  if (data.keytarLoaded !== true) {
    reasons.push('keytar 没加载上（原生模块 ABI 与运行时不匹配？）');
  }
  if (!Array.isArray(data.jiebaCut) || data.jiebaCut.length === 0) {
    reasons.push('@node-rs/jieba 分词返回空（中文分词没有真正工作）');
  }
  // 跑检查的运行时与要打包的目标必须对口
  if (data.electron !== expected.expectedElectronVersion) {
    reasons.push(
      `跑检查的 Electron 版本与要打包的不一致：检查跑在 ${show(data.electron)}，要打包 ${expected.expectedElectronVersion}`,
    );
  }
  if (data.arch !== expected.expectedArch) {
    reasons.push(
      `跑检查的架构与要打包的不一致：检查跑在 ${show(data.arch)}，要打包 ${expected.expectedArch}`,
    );
  }

  return { ok: reasons.length === 0, reasons };
}

/**
 * 原生加载检查子进程的结果 → 「还没到解析输出那一步」的失败说明。
 * 返回 null 表示可以继续解析输出；返回字符串是完整的失败消息（前缀 + 信号名或退出码 +
 * stderr + 修复命令，各段按有无拼装）。
 * run  = { status, signal, stdout, stderr }（spawnSync 的结果，字段可能为 null）
 * step = { prefix, remedy, signalHint }（remedy / signalHint 可为 null）
 * run / step 不是对象、stdout 不是字符串等畸形输入，按「全部不满足」的防御风格处理，不抛 TypeError。
 */
export function describeNativeCheckSpawnFailure(run, step) {
  const data = run !== null && typeof run === 'object' ? run : {};
  const conf = step !== null && typeof step === 'object' ? step : {};
  const prefix = show(conf.prefix);
  const remedy = typeof conf.remedy === 'string' && conf.remedy !== '' ? conf.remedy : null;
  const signalHint = typeof conf.signalHint === 'string' && conf.signalHint !== '' ? conf.signalHint : null;
  const stderr = typeof data.stderr === 'string' && data.stderr.trim() !== '' ? data.stderr.trim() : null;
  const stdout = typeof data.stdout === 'string' ? data.stdout : '';

  let msg;
  if (data.status === null) {
    // 被信号杀死：没有退出码，报信号名（没有则「未知信号」），带 signalHint
    const signalName = typeof data.signal === 'string' && data.signal !== '' ? data.signal : '未知信号';
    msg = `${prefix}：检查进程被信号 ${signalName} 杀死，没有给出结论`;
    if (signalHint !== null) msg += `\n${signalHint}`;
  } else if (data.status !== 0) {
    // 非 0 退出：有退出码但没给出可解析的结论
    msg = `${prefix}：检查进程没有给出结论（exit ${show(data.status)}）`;
  } else if (stdout.trim() === '') {
    // 正常退出但没有任何有效输出（只有空白也算没输出）
    msg = `${prefix}：检查进程没有给出任何输出（exit ${show(data.status)}）`;
  } else {
    return null; // 有输出、正常退出 → 交给调用方解析
  }
  if (stderr !== null) msg += `\n${stderr}`;
  if (remedy !== null) msg += `\n修复：${remedy}`;
  return msg;
}

/**
 * 预检不过时给人执行的修复命令——恒带绝对路径的 cd 前缀，在任何目录下照贴都能执行。
 * 为什么恒带前缀：pnpm run（--filter … package:mac）会把工作目录切到 electron/，
 * 脚本进程的 process.cwd() 不等于人的终端目录——从仓库根照贴不带 cd 的裸命令会落空
 * （electron-rebuild 的可执行文件只装在 electron/node_modules/.bin）。
 * 路径用 shell 的单引号转义（不用 JSON.stringify——那是 JS 字面量的引法，路径含 $、
 * 反引号、! 时照贴会被 shell 展开）：整体单引号包住，内部单引号写成 '\''。
 * 入参不是非空字符串（null / 数字 / 空白串等畸形输入）返回不带 cd 的裸命令，不抛 TypeError。
 */
export function formatRebuildRemedy(electronRoot) {
  const cmd = 'npx electron-rebuild -f -o better-sqlite3,keytar';
  if (typeof electronRoot !== 'string' || electronRoot.trim() === '') return cmd;
  // shell 单引号转义：关单引号、一个转义过的单引号、再开单引号
  const quoted = `'${path.resolve(electronRoot).replace(/'/g, `'\\''`)}'`;
  return `cd ${quoted} && ${cmd}`;
}

/**
 * 当前 Node 与 .nvmrc 的主版本一致性。nvmrc 读不到 / 为空 / 只有空白 → 跳过（视为通过）；
 * 主版本取去掉开头 v 后按 . 切的第一段，与 nvmrc.trim() 比较。
 * 不一致时消息给出当前值、期望值与环境变量跳过办法。
 */
export function checkNodeVersion(nodeVersion, nvmrc) {
  const wanted = typeof nvmrc === 'string' ? nvmrc.trim() : '';
  if (wanted === '') {
    return { ok: true, message: '未找到 .nvmrc，跳过 Node 版本检查' };
  }
  const major = String(nodeVersion).replace(/^v/, '').split('.')[0];
  if (major === wanted) {
    return { ok: true, message: `Node 版本匹配：${nodeVersion}（.nvmrc 要求主版本 ${wanted}）` };
  }
  return {
    ok: false,
    message: `Node 主版本不匹配：当前 ${nodeVersion}，要求 ${wanted}（.nvmrc）。如确要跳过此检查，设环境变量 MOMO_ALLOW_ANY_NODE=1 后重跑`,
  };
}

/**
 * electron-builder mac 产物路径（相对 electron/ 的相对路径，段间用 path.join 拼）。
 * mac 目标只支持 arm64（electron-builder 产物目录 mac-arm64 + dmg 命名），其余架构抛 PackageMacError。
 */
export function artifactPaths(input) {
  if (input.arch !== 'arm64') {
    throw new PackageMacError(`不支持的 mac 架构：${show(input.arch)}（当前只支持 arm64）`);
  }
  const appDir = path.join(input.outputDir, 'mac-arm64');
  const appPath = path.join(appDir, `${input.executableName}.app`);
  return {
    appDir,
    appPath,
    binaryPath: path.join(appPath, 'Contents', 'MacOS', input.executableName),
    asarPath: path.join(appPath, 'Contents', 'Resources', 'app.asar'),
    dmgPath: path.join(input.outputDir, `${input.productName}-${input.version}-${input.arch}.dmg`),
  };
}

/**
 * codesign -dvv 输出 → 签名状态。判定顺序：
 *   1) 有 Authority= 行 → 真实开发者签名（signed）；
 *   2) 否则 Identifier=Electron（出厂临时签名）或没有 Identifier= 行（完全没签名）→ unsigned；
 *   3) 其余有 Signature=adhoc → 用户自己的 ad-hoc 重签（adhoc）。
 * identifier 取 Identifier= 行的值；完全没有该行时为 null。
 */
export function describeSignature(codesignOutput) {
  const identifier = (codesignOutput.match(/^Identifier=(.+)$/m) ?? [])[1]?.trim() ?? null;
  if (/^Authority=/m.test(codesignOutput)) {
    return { status: 'signed', identifier };
  }
  if (identifier === null || identifier === 'Electron') {
    return { status: 'unsigned', identifier };
  }
  if (/^Signature=adhoc/m.test(codesignOutput)) {
    return { status: 'adhoc', identifier };
  }
  return { status: 'unsigned', identifier };
}
