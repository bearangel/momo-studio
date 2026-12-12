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

/** target 相对 realDir 是否构成重叠：本体 / 祖先 / 后代 / 跨根（异常路径当重叠，宁可误拒不可漏放） */
function overlaps(target, realDir) {
  const rel = path.relative(realDir, target);
  if (rel === '' || path.isAbsolute(rel)) return true; // 本体（或跨盘符等词法异常）
  if (rel.split(path.sep).every((seg) => seg === '..')) return true; // 祖先（rmSync 会连真实库一起删）
  if (!rel.startsWith('..')) return true; // 后代（真实目录内部——种 / 写都算碰）
  return false; // 同级或无关目录
}

/**
 * 危险路径守卫：userDir 落在真实数据目录的本体 / 祖先 / 后代上即拒绝退出。
 * 词法路径与 realpath（双方存在时）双查，堵符号链接绕过（如 /tmp/link →
 * ~/.momo-studio/sub 的词法形态是同级，realpath 才露馅）。
 */
export function assertSafeUserDataDir(userDir) {
  const targets = [userDir];
  try {
    if (fs.existsSync(userDir)) targets.push(fs.realpathSync(userDir));
  } catch {
    // realpath 失败（权限等）按词法路径判
  }
  const reals = [REAL_DATA_DIR];
  try {
    if (fs.existsSync(REAL_DATA_DIR)) reals.push(fs.realpathSync(REAL_DATA_DIR));
  } catch {
    // 同上
  }
  const hit = targets.some((t) => reals.some((r) => overlaps(t, r)));
  if (hit) {
    console.error(
      `[perf] 拒绝执行：--user-data-dir（${userDir}）落在真实数据目录 ${REAL_DATA_DIR} 的本体/祖先/后代上——隔离红线（禁碰 ~/.momo-studio），请改用隔离目录（缺省 .omo/tmp/perf-fixture）`,
    );
    process.exit(1);
  }
}
