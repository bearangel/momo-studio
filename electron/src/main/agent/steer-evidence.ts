// electron/src/main/agent/steer-evidence.ts
//
// R8 证据判定的纯函数（设计 2026-12-16 用户插话回应义务 R8；2026-12-19 整分支
// 终审修复波把「包含」收紧为「相等或合批段」）。零依赖叶子——不 import 任何东西，
// 只被 turn-reconstructor 步骤② 与测试引用。
//
// 问的是什么：流族里一条 steer 事件的正文，是否「渲染过」某条 sender='owner' 的
// 行（行落在该族时间窗内时，据此决定该行要不要再渲染一遍）。
//
// 为什么不按「包含」判定：没被读到的短插话（「继续」「好的」「停」）只要恰是同族
// 另一条 steer 事件正文的子串，就会被当成已渲染而跳过——与本分支修的生产问题
//（插话从后续回合的上下文里消失）同一类。
//
// 实际链路里行正文与事件正文只有两种关系（2026-12-19 逐点核过）：
//   ① 相等——owner 行与 steer 调用用的是同一个字符串：
//      - session-service.sendUserMessage 写行与 routeUserChat 派发都取 input.body，
//        RouterService.dispatchClaimingLane a 步 steer 也取 input.body；
//      - 周期注入回落（dispatchCycleInjectFallback）单条保持原入参；
//   ② 合批体——router-service.mergedInjectBody：8 秒合批窗口内多条按
//      `[用户补充 i/n] 原文` 以 `\n\n` 拼接（单条不套前缀，即形态 ①）。
// 其它 steer 来源不进本判定：回执注入渲染成回执标签（receipt !== null 的不计
// 证据）；排队提示 / 重复派发拒绝 / 周期超时聚合 / 裁决材料是裸 steer，不落库；
// steerTaskRouted 本机分支与人工答复叫起的 `\n\n` 拼接体不带 owner 行。
//
// 已知限制：合批格式不做转义——原文自身含段首形态（用户手打 `[用户补充 2/3] `）
// 时切点会落错，对不上的原行不算证据、照常渲染（与事件渲染的那份并存，双份而
// 不丢行）。

/** 合批体首段段首：`[用户补充 1/n] `（n ≥ 2——单条不套前缀，不是合批体） */
const MERGED_HEAD_RE = /^\[用户补充 1\/(\d+)\] /;

/**
 * 把合批体按段还原成各条原文；不是完整、合法的合批体 → null。
 *
 * 顺序切分：第 i 段（i ≥ 2）的段首是 `\n\n[用户补充 i/n] `，段正文从前一段首之后
 * 到下一段首之前——原文自带的 `\n\n` 不受影响（后面跟的不是下一段首）。三道严格
 * 性，缺一即 null（宁可不算证据，不可误判已渲染）：
 *   - 首段段首在串首、序号从 1 起；
 *   - 各段首序号连续到 n（残缺体——如用户手打的 `[用户补充 1/2] 你好`——不算）；
 *   - 切完正好用尽整串。
 */
function splitMergedSteerBody(eventBody: string): string[] | null {
  const head = MERGED_HEAD_RE.exec(eventBody);
  if (head === null) return null;
  const total = Number(head[1]);
  if (!Number.isSafeInteger(total) || total < 2) return null;
  const segments: string[] = [];
  let cursor = head[0].length;
  for (let i = 1; i <= total; i++) {
    if (i > 1) {
      const headI = `\n\n[用户补充 ${i}/${total}] `;
      if (!eventBody.startsWith(headI, cursor)) return null;
      cursor += headI.length;
    }
    const end =
      i < total ? eventBody.indexOf(`\n\n[用户补充 ${i + 1}/${total}] `, cursor) : eventBody.length;
    if (end < 0) return null;
    segments.push(eventBody.slice(cursor, end));
    cursor = end;
  }
  return cursor === eventBody.length ? segments : null;
}

/**
 * 族内一条 steer 事件正文是否渲染过某条 owner 行（R8 证据判定）。
 *
 * - 行正文是空串（只带引用、无文字的消息）：仅当事件正文也是空串才算证据——
 *   空串是任何字符串的子串，不能参与其它判定；
 * - 事件正文与行正文相等：证据；
 * - 否则事件正文须是完整的周期合批体，且行正文还原为其中某一段：证据；
 *   对不上（不是合批体 / 残缺 / 行正文只是子串）→ 不算证据，调用方照常渲染该行。
 */
export function steerEventRendersRow(eventBody: string, rowBody: string): boolean {
  if (rowBody === '') return eventBody === '';
  if (eventBody === rowBody) return true;
  const segments = splitMergedSteerBody(eventBody);
  return segments !== null && segments.includes(rowBody);
}
