// electron/src/main/workspace/ipc.handlers.ts
//
// Workspace IPC handlers — 把 T2 的 CRUD 函数包装成 `workspace:*` IPC 通道。
// v2（Task 10）：create 不再联动 Matrix（团队会话由 crud.createWorkspace 在
// 本地 sessions 表内创建）。
// v2（Task 11）：无登录概念——单用户本地应用，owner 身份是结构常量 'owner'。
import { ipcMain, shell } from 'electron';
import { emitPluginEvent } from '../plugin/event-sources';
import { logger } from '../logger';
import {
  createWorkspace,
  listWorkspaces,
  getWorkspace,
  deleteWorkspace,
  setDefaultAgent,
  renameWorkspace,
  probeWorkspacePath,
} from './crud';
import {
  getAllocation,
  addAllocation,
  removeAllocation,
  type CapabilityType,
} from './allocation';
import { isAgentRunning } from '../agent/runtime-status';
import { startAgentRuntime, stopAgentRuntime } from '../agent/runtime-registry';
import { getAgentDefinition, listMembers } from '../agent/crud';
import { buildSpawnOpts, resolveApiKey } from '../agent/spawn-helpers';
import {
  onWorkspaceSwitched as stopStalePluginServices,
  stopAllWorkspaceInstances,
} from '../plugin/service-manager';
import { deleteWorkspacePluginConfig } from '../plugin/config-store';
import type { CreateWorkspaceInput } from './types';

/**
 * 活动工作区单点（工作空间维度 v1.1 spec §5.2）：renderer boot 的 load()→switch
 * 通知 + 用户切换共灌此值；插件面（setConfig 重启目标 / lazy 兜底上下文）消费。
 * 初值 null——首个 switch 到达前的插件启动按无上下文跳过，lazy 调用兜底。
 */
let currentActiveWorkspaceId: string | null = null;
export function getActiveWorkspaceId(): string | null {
  return currentActiveWorkspaceId;
}

/** 注册可选项：workspace:* 通道的跨子系统回调（依赖注入，默认无操作） */
export interface WorkspaceIpcOpts {
  /**
   * v2.7 T10：workspace 切换通知收口——renderer select/create/load 后经
   * workspace:switch 告知 main，浏览器子系统在此调 manager.onWorkspaceActivated
   * （内部自动切走旧 ws）。回调拿 wsId + directoryPath（file:// 边界根同步用）。
   */
  onWorkspaceSwitched?: (wsId: string, workspaceDir: string) => void;
}

/** 注册 workspace:* IPC handlers。重复注册会被 Electron 拒绝，故仅调用一次。 */
export function registerWorkspaceHandlers(opts: WorkspaceIpcOpts = {}): void {
  ipcMain.handle('workspace:create', async (_evt, input: CreateWorkspaceInput) => {
    // v2（Task 11）：单用户本地应用——owner 身份为结构常量（原从 Matrix 登录会话读取）
    const ws = await createWorkspace(input, 'owner');
    emitPluginEvent('workspaceOpened', { workspaceId: ws.id, reason: 'created' });
    return ws;
  });

  // D7：只读路径探测（确认弹层数据源）——无 DB 无副作用
  ipcMain.handle('workspace:probePath', (_evt, directoryPath: string) => {
    return probeWorkspacePath(directoryPath);
  });

  ipcMain.handle('workspace:list', async () => {
    return listWorkspaces();
  });

  ipcMain.handle('workspace:get', async (_evt, id: string) => {
    return getWorkspace(id);
  });

  ipcMain.handle('workspace:delete', async (_evt, id: string) => {
    deleteWorkspace(id);
    // 工作空间维度 v1.1：插件面随删清理（spec §4.2——config.<wsId>.json 物理清除 +
    // 该 ws 全部 multi service 实例停止）；清理失败不阻塞删除主流程
    try {
      deleteWorkspacePluginConfig(id);
    } catch {
      // 孤儿文件不参与读取（按 wsId 寻址天然跳过），物理残留无害
    }
    void stopAllWorkspaceInstances(id).catch(() => undefined);
    // 插件面契约：closed 目前仅由「删除」发出；reason 显式化，供插件清理按 ws 隔离的数据
    // （2026-10-17 spec §4.5 —— 平台不代管孤儿数据，只提供信号）
    emitPluginEvent('workspaceClosed', { workspaceId: id, reason: 'deleted' });
    return;
  });

  // P2 Task 2：重命名 workspace（仅 UPDATE name 列；不存在时抛错给 renderer 提示）
  ipcMain.handle('workspace:rename', async (_evt, id: string, name: string) => {
    renameWorkspace(id, name);
    return { ok: true };
  });

  // P2 Task 2：在系统文件管理器中打开 workspace 目录。
  // shell.openPath 失败语义是返回非空错误字符串（而非 reject），转为抛错让 renderer alert。
  ipcMain.handle('workspace:openDirectory', async (_evt, id: string) => {
    const ws = getWorkspace(id);
    if (!ws) throw new Error(`Workspace 不存在: ${id}`);
    const errMessage = await shell.openPath(ws.directoryPath);
    if (errMessage !== '') throw new Error(`打开目录失败: ${errMessage}`);
    return { ok: true };
  });

  // v2.7 T10：workspace 切换通知——fire-and-forget 语义（renderer 不 await 结果，
  // main 侧收口浏览器视图生命周期；ws 不存在时抛错给 renderer 提示）
  ipcMain.handle('workspace:switch', (_evt, id: string) => {
    const ws = getWorkspace(id);
    if (!ws) throw new Error(`Workspace 不存在: ${id}`);
    currentActiveWorkspaceId = ws.id;
    void stopStalePluginServices(ws.id).catch(() => undefined); // 插件 multi 实例切换停（spec §5.2）
    opts.onWorkspaceSwitched?.(ws.id, ws.directoryPath);
    // M1 裁定：v1 事件目录只有 opened/closed——切换复用 opened，payload.reason 区分
    // （watcher 型插件据此避免把「切换」当「新开」重复初始化）
    emitPluginEvent('workspaceOpened', { workspaceId: ws.id, reason: 'switched' });
    return { ok: true };
  });

  // 设置/清空默认会话 agent；若目标实例正在运行，自动停止并重启以应用新标志。
  // v25 Task 6（spec §5）：默认 agent 设置通道由协调 agent 通道更名而来。
  ipcMain.handle(
    'workspace:setDefaultAgent',
    async (_evt, workspaceId: string, instanceId: string | null) => {
      setDefaultAgent(workspaceId, instanceId);

      // 设定后自动重启运行中的实例；清空（null）或未运行则跳过
      if (instanceId !== null) {
        await restartDefaultAgentInstance(workspaceId, instanceId);
      }

      return { ok: true };
    },
  );

  // v25（spec §4.3）：默认会话 agent 随 workspace:get/list 的
  // defaultAgentInstanceId 字段返回，独立查询通道已删除。

  logger.info('Workspace IPC handlers 已注册');
}

/**
 * 设定默认会话 agent 后，若目标实例正在运行，自动停止并重启。
 * v1 语义（让 isCoordinator=true 标志立即对子进程生效）已随 v25 退役——
 * 默认 agent 标志不再进 AGENT_CONFIG（快会话接待由主进程建会路径消费）。
 * 保留重启以刷新 runtime 配置（dispatch 会话快照在 spawn 时重算，spec §4.7）。
 *
 * 实例未运行 / 成员不存在 / 定义已删除 / keychain 缺 apiKey 时，
 * 静默跳过重启（仅 defaultAgentInstanceId 已写入 DB，下次启动时自然刷新配置）。
 *
 * I1 修复：先检查 keychain 是否有 apiKey，确认后才 stopAgent，
 * 避免「先停后查、查不到就 return」导致 agent 被停死无法恢复。
 */
async function restartDefaultAgentInstance(
  workspaceId: string,
  instanceId: string,
): Promise<void> {
  const ws = getWorkspace(workspaceId);
  if (!ws || !isAgentRunning(instanceId)) return;

  const member = listMembers(workspaceId).find((a) => a.instanceId === instanceId);
  if (!member) return;

  const def = getAgentDefinition(member.agentDefinitionId);
  if (!def) return;

  // v1.3：apiKey 走 resolveApiKey（override ?? provider key）；def.modelProviderId 必须已配置
  if (!def.modelProviderId) return;
  const apiKey = await resolveApiKey(instanceId, def.modelProviderId);

  // 系统动作：workspace 设置（default agent）变更后的重启刷新配置（AL-R21 触发源）
  //——成员级全停（D12：非团队配置变更保持立即生效语义，团队作用域按需懒拉起）
  await stopAgentRuntime({ kind: 'member', instanceId }, { by: 'system', cause: '配置变更' });

  await startAgentRuntime(
    await buildSpawnOpts({
      instanceId: member.instanceId,
      agentUserId: member.agentUserId,
      workspaceId,
      workspaceDir: ws.directoryPath,
      def,
      llmApiKey: apiKey,
    }),
  );
  logger.info('默认会话 agent 已自动重启', { instanceId });
}

/**
 * 注册 allocation:* IPC handlers —— workspace 级能力分配 CRUD。
 * 与 workspace:* 分开注册（通道命名空间不同），但仍归属 workspace 域。
 */
export function registerAllocationHandlers(): void {
  // 读取某 workspace 的全部能力分配（按 tool/mcp/skill 分桶）
  ipcMain.handle('allocation:get', async (_evt, workspaceId: string) => {
    return getAllocation(workspaceId);
  });

  // 增加一条能力分配（INSERT OR IGNORE，重复添加幂等）
  ipcMain.handle(
    'allocation:add',
    async (_evt, workspaceId: string, type: CapabilityType, ref: string) => {
      addAllocation(workspaceId, type, ref);
      return;
    },
  );

  // 移除一条能力分配
  ipcMain.handle(
    'allocation:remove',
    async (_evt, workspaceId: string, type: CapabilityType, ref: string) => {
      removeAllocation(workspaceId, type, ref);
      return;
    },
  );

  logger.info('Allocation IPC handlers 已注册');
}
