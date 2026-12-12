// electron/scripts/perf-isolation.mjs
//
// 性能测量夹具的隔离红线共用件（perf-seed / perf-measure 单源共享，防两份
// 副本漂移——红线逻辑只此一份）：
//   - assertSafeUserDataDir：危险路径守卫——--user-data-dir 指到真实数据目录
//     （~/.momo-studio 的本体 / 祖先 / 后代）即打印中文错误并 exit(1)，不触碰
//     任何文件。种子脚本会先 rmSync(userDir) 再种、测量脚本会把
//     AP_USER_DATA_DIR 与 Chromium profile 指过去——目录指错等于删 / 写真实
//     库，与隔离红线目标完全相悖且不可逆（本仓库有「测试夹具写进用户真实库」
//     的 P0 历史）。缺省 .omo/tmp/perf-fixture 与任何无关目录不受影响。
//   - statMtime / REAL_* 常量：真实库 mtime 前后核对共用。
//
// 判定机制（评审 fix 2-①②，stat 身份优先）：
//   词法 path.relative 是大小写敏感的，macOS 大小写不敏感卷上 realpathSync 也
//   不归一大小写——~/.MOMO-STUDIO 这类变体会被词法判定当成「同级」放行，随后的
//   rmSync 经大小写不敏感解析把真实目录整删（复审实测复现）。stat 的 dev/ino
//   身份与卷的大小写敏感性无关、且跟随符号链接：变体路径与真实目录拿到同一个
//   身份；/tmp/link/sub（link → 真实目录、sub 未建）的已存在祖先 link 也解析
//   到真实目录身份——两类绕过一并封死。真实数据目录不存在（纯净机器）时无身份
//   可锚，退词法判定并在 darwin 折大小写（防在大小写不敏感卷上种出「变体真实
//   目录」，日后真实 App 落库撞上夹具数据）。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const REAL_DATA_DIR = path.join(os.homedir(), '.momo-studio');
export const REAL_WAL_PATH = path.join(REAL_DATA_DIR, 'state.db-wal');
export const REAL_DB_PATH = path.join(REAL_DATA_DIR, 'state.db');

/** mtime 探测（文件不存在 → null）；供前后核对 */
export function statMtime(p) {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * 取路径的 stat 身份（dev:ino）。stat 跟随符号链接 → link 与目标同身份；
 * 大小写不敏感卷上变体路径与实体同身份。不存在 / 不可 stat → null。
 */
function identityOf(p) {
  try {
    const st = fs.statSync(p);
    return `${st.dev}:${st.ino}`;
  } catch {
    return null;
  }
}

/**
 * 深最深已存在祖先（含自身）：从 p 逐级上溯到第一个能 stat 的路径（连根都不
 * 存在 → null）。/tmp/link/sub（link → 真实目录、sub 未建）经此接到已存在的
 * link 上——link 的 stat 身份即真实目录，「不存在尾巴 + 符号链接祖先」的
 * 绕过被封（评审 fix 2-②；原先 existsSync(userDir) 为假就只查词法，mkdirSync
 * 会把尾巴静默建进真实目录）。
 */
function deepestExisting(p) {
  let cur = p;
  for (;;) {
    try {
      fs.statSync(cur);
      return cur;
    } catch {
      // 不存在（或不可 stat）——上溯一级
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null; // 到根都没找到可 stat 的节点
    cur = parent;
  }
}

/**
 * p 的已存在祖先链身份集：从最深已存在节点逐级上溯到根，收集各节点身份。
 * 起点可能是 p 自身、p 的已存在祖先、或「符号链接 + 不存在尾巴」解析到的
 * 实体——身份集因此覆盖了 p 实际落点及其词法祖先。
 */
function chainIdentities(p) {
  const ids = new Set();
  let cur = deepestExisting(p);
  while (cur !== null) {
    const id = identityOf(cur);
    if (id !== null) ids.add(id);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return ids;
}

/** 词法重叠（本体 / 祖先 / 后代 / 跨根）——仅在真实目录不存在、无身份可锚时兜底 */
function overlapsLexical(target, realDir) {
  const rel = path.relative(realDir, target);
  if (rel === '' || path.isAbsolute(rel)) return true; // 本体（或跨盘符等词法异常）
  if (rel.split(path.sep).every((seg) => seg === '..')) return true; // 祖先
  if (!rel.startsWith('..')) return true; // 后代
  return false; // 同级或无关目录
}

/**
 * 危险路径守卫：userDir 落在真实数据目录（~/.momo-studio）的本体 / 祖先 / 后代
 * 上即拒绝退出（打印中文错误 + exit(1)，不触碰任何文件）。
 * 判定分两层：
 *   1. 身份层（真实目录存在时，主判定）：真实目录身份出现在 userDir 的已存在
 *      祖先链上 → userDir 在真实目录内（本体 / 后代 / 经符号链接进入，含大小写
 *      变体）；userDir 自身身份（存在时）出现在真实目录的祖先链上 → userDir 是
 *      真实目录的祖先（rmSync 会连真实库一起删）。兄弟目录共享远祖不触发——
 *      两个判定都是单向的，不做集合求交。
 *   2. 词法层（真实目录不存在时的兜底）：darwin 折大小写比较。
 */
export function assertSafeUserDataDir(userDir) {
  const realId = identityOf(REAL_DATA_DIR);
  let hit;
  if (realId !== null) {
    // 身份层：stat 身份与卷大小写无关、跟随符号链接——大小写变体（~/.MOMO-STUDIO）
    // 与符号链接中转（含不存在尾巴）都归一到真实目录的 dev/ino 上
    const uIds = chainIdentities(userDir);
    const insideReal = uIds.has(realId);
    const uId = identityOf(userDir);
    const rIds = chainIdentities(REAL_DATA_DIR);
    const containsReal = uId !== null && rIds.has(uId);
    hit = insideReal || containsReal;
  } else {
    // 词法兜底：真实目录不存在（纯净机器）——无身份可锚；darwin 折大小写，
    // 防 --user-data-dir ~/.MOMO-STUDIO 在大小写不敏感卷上种出「变体真实目录」
    const fold = (p) => (process.platform === 'darwin' ? p.toLowerCase() : p);
    hit = overlapsLexical(fold(userDir), fold(REAL_DATA_DIR));
  }
  if (hit) {
    console.error(
      `[perf] 拒绝执行：--user-data-dir（${userDir}）落在真实数据目录 ${REAL_DATA_DIR} 的本体/祖先/后代上——隔离红线（禁碰 ~/.momo-studio），请改用隔离目录（缺省 .omo/tmp/perf-fixture）`,
    );
    process.exit(1);
  }
}
