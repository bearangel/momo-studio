// electron/src/main/onboarding/ipc.handlers.ts
//
// onboarding:* IPC handlers（spec 2026-10-10 §5）。generatePlan / applyPlan
// 分别在 plan-generator / plan-applier 就绪后注册（分任务接线）。
//
// applyPlan 的后置预置（spec 2026-11-30-builtin-shanhai-team §7.2 触发面②，Task 10）：
// 落库成功后对该工作空间补跑一次 ensureShanhaiTeamForWorkspace——新装用户首启时引导未完成、
// 无绑定来源，启动预置跳过；引导把选中的 agent 设为默认后由这里补上，首会话内山海小队即就位。
//
// 应答前 await（评审 Important #1 升格裁定 2026-12-01，spec 修订 ac486525）：不用 fire-and-forget
// ——assemblePresetTeam 逐成员 await 会让出事件循环、createTeam 在其后，renderer 收到应答后
// 立刻 listTeams 会看不到团队（恰是本任务要消灭的症状）。纯本地 SQLite 几十毫秒、与 applyPlan
// 跑在同一 DB 上，边际延迟≈零；确定性消灭竞态且零 renderer 改动。
//
// 铁律：applyPlan 的应答（OnboardingApplyResult）与失败语义一个字不变——ensure 对它是纯附加：
//   - 只在 applyOnboardingPlan resolve 之后发起（抛错即短路，ensure 零调用、错误原样透出）
//   - ensure 跑在 try/catch 里：入口自身永不上抛（组装 / 置位 / 读取失败都吞成 'failed' + warn），
//     此处 catch 是入口被改坏时的双保险——任何抛法都不得穿透进应答路径
import { ipcMain } from 'electron';
import { logger } from '../logger';
import { markOnboardingDone, selfHealOnboardingStatus } from './status';
import { generateOnboardingPlan } from './plan-generator';
import { applyOnboardingPlan } from './plan-applier';
import { ensureShanhaiTeamForWorkspace } from '../agent/preset-team-bootstrap';

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function registerOnboardingHandlers(): void {
  ipcMain.handle('onboarding:getStatus', () => ({ status: selfHealOnboardingStatus() }));

  ipcMain.handle('onboarding:markDone', (_e, input: { skipped: boolean }) => {
    markOnboardingDone(input.skipped);
    return { ok: true } as const;
  });

  ipcMain.handle(
    'onboarding:generatePlan',
    (_e, input: { requirement: string; providerId: string; modelId: string }) =>
      generateOnboardingPlan(input),
  );

  ipcMain.handle('onboarding:applyPlan', async (_e, input: Parameters<typeof applyOnboardingPlan>[0]) => {
    // 应答本体：与接线前逐字相同（抛错原样透出 → ensure 不会被执行到）
    const result = await applyOnboardingPlan(input);

    // 落库成功 → 对该工作空间补跑预置，应答前 await 完成：应答到达 renderer 时团队已可查。
    // 入口永不上抛（失败已记 warn 并返回 'failed'，不影响应答）；此处 catch 是入口被改坏时的
    // 双保险——同步抛与异步拒绝都不得穿透进应答路径
    try {
      await ensureShanhaiTeamForWorkspace(input.workspaceId, 'onboarding');
    } catch (err) {
      logger.warn('预置团队引导后补跑失败（不影响引导应答；下次启动重试）', {
        workspaceId: input.workspaceId,
        error: errorText(err),
      });
    }

    return result;
  });

  logger.info('Onboarding IPC handlers 已注册');
}
