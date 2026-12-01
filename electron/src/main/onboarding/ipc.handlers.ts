// electron/src/main/onboarding/ipc.handlers.ts
//
// onboarding:* IPC handlers（spec 2026-10-10 §5）。generatePlan / applyPlan
// 分别在 plan-generator / plan-applier 就绪后注册（分任务接线）。
//
// applyPlan 的后置预置（spec 2026-11-30-builtin-shanhai-team §7.2 触发面②，Task 10）：
// 落库成功后对该工作空间 fire-and-forget 补跑一次 ensureShanhaiTeamForWorkspace——新装用户
// 首启时引导未完成、无绑定来源，启动预置跳过；引导把选中的 agent 设为默认后由这里补上，
// 首会话内山海小队即就位。
// 铁律：applyPlan 的应答（OnboardingApplyResult）与失败语义一个字不变——ensure 对它是纯附加：
//   - 只在 applyOnboardingPlan resolve 之后发起（抛错即短路，ensure 零调用、错误原样透出）
//   - 不 await 进应答路径（应答不等预置）；发起处 try/catch + .catch 双兜底（同步抛 / 异步拒绝
//     都只记 warn），入口自身亦永不上抛——三层容错，任何一层都足以独立保住应答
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

    // 落库成功 → 对该工作空间补跑预置。fire-and-forget：不 await、不进应答路径。
    // 失败只记 warn（入口自身已记一次且永不上抛；此处 try/catch + .catch 是入口被改坏时的
    // 双保险——同步抛与异步拒绝都不得变成 unhandled rejection 或穿透进应答）
    try {
      void ensureShanhaiTeamForWorkspace(input.workspaceId).catch((err: unknown) => {
        logger.warn('预置团队引导后补跑失败（不影响引导应答；下次启动重试）', {
          workspaceId: input.workspaceId,
          error: errorText(err),
        });
      });
    } catch (err) {
      logger.warn('预置团队引导后补跑发起失败（不影响引导应答；下次启动重试）', {
        workspaceId: input.workspaceId,
        error: errorText(err),
      });
    }

    return result;
  });

  logger.info('Onboarding IPC handlers 已注册');
}
