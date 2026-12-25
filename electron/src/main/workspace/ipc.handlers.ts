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
  setDefaultAgent,
  renameWorkspace,
  probeWorkspacePath,
} from './crud';
// 删除工作空间的三段编排（先停 → 再删 → 后收尾，设计 2026-12-19-workspace-delete-teardown §5.2）：
// 停运行时与连接、单事务删行、清钥匙串 / hub 绑定 / 快照目录 / 保留的服务都在那里
import { deleteWorkspaceFully } from './delete-workspace';
import {
  getAllocation,
  addAllocation,
  removeAllocation,
  type CapabilityType,
} from './allocation';
import { reconfigureWorkspaceRuntime } from '../agent/runtime-registry';
// 预置团队运行期就绪触发（设计 2026-12-25-preset-team-auto-provision）：建空间 / 设默认 agent
// 后就绪即补位——永不上抛，失败只 warn、不改变 handler 应答语义
import { ensureShanhaiTeamWhenReady } from '../agent/preset-team-bootstrap';
// 插件总闸的入口拒绝（2026-12-05 插件总闸覆盖插件智能体）：设默认入口对不可用的成员先拒——
// 叶子模块，只依赖 plugin/registry 与 storage/db
import { getMemberByInstanceId } from '../agent/agent-queries';
import { AgentUnavailableError, memberUnavailableReason } from '../agent/definition-availability';
import {
  onWorkspaceSwitched as stopStalePluginServices,
  stopAllWorkspaceInstances,
} from '../plugin/service-manager';
import { deleteWorkspacePluginConfig } from '../plugin/config-store';
import { getFileIndexManager } from '../files/index/file-index-manager';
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
  /**
   * 工作空间删除的浏览器收口（设计 2026-12-19-workspace-delete-teardown §5.2 ①-4）：三段编排
   * 「先停」一段调用——被删的是活跃空间则放行等待中的 agent 工具调用并销毁视图、丢弃 stash、
   * 尽力清分区数据。`main/index.ts` 注入 `browserBoot.deleteWorkspace(wsId)`（清理失败由句柄
   * 自己吞掉，只 warn）。
   */
  onWorkspaceDeleted?: (wsId: string) => void;
  /**
   * 工作空间删除后的 hub 组解绑（同设计 §5.2 ③-2）：`ipc/index.ts` 注入 `groups.unbind(groupId)`。
   * 本地绑定行已随拆除事务删掉；hub 侧尽力而为、fire-and-forget，失败只 warn。
   */
  unbindHubGroup?: (groupId: string) => Promise<unknown>;
  /**
   * 删除工作空间前逐会话停活跃流与在途链（设计 §5.2 ①-2，与解散会话同款）：`ipc/index.ts` 注入
   * `RouterService.stopAll(sessionId)`——与给 `session:delete` 注入的是同一个回调。停不住只 warn、
   * 不阻塞删除（后有两层常驻防护兜迟到的流事件）。
   */
  stopSessionStreams?: (sessionId: string) => void;
}

/**
 * `workspace:delete` 删行提交之后的保留步骤逐个兜底（设计 2026-12-19 §5.8 ③：后收尾每一步独立）：
 * 行已经不可逆地删掉了，任何一步抛错都不能让这次删除以失败收场（renderer 会报「删除失败」而空间
 * 其实没了；重试又会在入口按幂等返回），也不许跳过其余步骤——warn 留痕、继续。
 * 同步抛与异步拒绝都接住（整分支评审 M48：此前文件索引释放若抛错，后两步被跳过）。
 */
function afterDeleteStep(workspaceId: string, what: string, step: () => void | Promise<unknown>): void {
  const warn = (err: unknown): void => {
    logger.warn(`删除工作空间：${what}失败（工作空间已删除，不阻塞收尾）`, {
      workspaceId,
      error: err instanceof Error ? err.message : String(err),
    });
  };
  try {
    const result = step();
    if (result instanceof Promise) void result.catch(warn);
  } catch (err) {
    warn(err);
  }
}

/** 注册 workspace:* IPC handlers。重复注册会被 Electron 拒绝，故仅调用一次。 */
export function registerWorkspaceHandlers(opts: WorkspaceIpcOpts = {}): void {
  ipcMain.handle('workspace:create', async (_evt, input: CreateWorkspaceInput) => {
    // v2（Task 11）：单用户本地应用——owner 身份为结构常量（原从 Matrix 登录会话读取）
    const ws = await createWorkspace(input, 'owner');
    // 应答返回前补位（模型已就绪时 4 人 + 山海小队随新建空间直接就位）；引导 pending / 无绑定
    // 来源跳过，补位失败只 warn（入口永不上抛）——返回形状与失败语义不变
    await ensureShanhaiTeamWhenReady(ws.id, 'workspace-created');
    emitPluginEvent('workspaceOpened', { workspaceId: ws.id, reason: 'created' });
    // 重读快照再返回：补位可能把默认会话 agent 设为墨墨（assemblePresetTeam 落库），建空间时的
    // 旧对象仍是 defaultAgentInstanceId: null——renderer 直接把它入 store 会缺 ★ 默认标记与
    // 快速会话默认对象（整分支终审 Important #1）。读不到（极端并发删除）回落旧快照、形状不变
    return getWorkspace(ws.id) ?? ws;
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
    // 幂等要在请求层成立（Review Focus 1）：不存在的 / 已被删掉的工作空间在入口就返回——
    // 编排自己对它本是零动作，但下面保留的四步收尾若照走，重复 / 迟到的删除请求就会为一个
    // 不存在的空间调停止入口、发 workspaceClosed
    if (getWorkspace(id) === null) return;
    // 先停运行时与连接（含逐会话停流）→ 单事务删行 → 清钥匙串 / hub 绑定 / 快照目录 / 保留的服务
    // （设计 2026-12-19 §5.2）。运行时停不住 / 删行失败在这里 reject，工作空间原样保留，
    // 下面的收尾一步都不走
    await deleteWorkspaceFully(id, {
      onWorkspaceDeleted: opts.onWorkspaceDeleted,
      unbindHubGroup: opts.unbindHubGroup,
      stopSessionStreams: opts.stopSessionStreams,
    });
    // 被删的是当前活动空间：置空（设计 §5.2 ③-5）——新空间激活前插件面按「无活动空间」处理
    if (currentActiveWorkspaceId === id) {
      currentActiveWorkspaceId = null;
    }
    // 以下四步是处理器保留的收尾（设计 §5.2 ③-3 / ③-4 与插件面契约）。行已不可逆地删掉：
    // 逐步兜底（见 afterDeleteStep），任何一步失败都不报成删除失败、不跳过其余步骤
    // 2026-12-13 文件索引 spec §4.2.4：删除工作空间后立即释放内存索引与 watcher
    afterDeleteStep(id, '释放文件索引', () => getFileIndexManager().disposeWorkspace(id));
    // 工作空间维度 v1.1：插件面随删清理（spec §4.2——config.<wsId>.json 物理清除 +
    // 该 ws 全部 multi service 实例停止）；清理失败不阻塞删除主流程
    try {
      deleteWorkspacePluginConfig(id);
    } catch {
      // 孤儿文件不参与读取（按 wsId 寻址天然跳过），物理残留无害
    }
    // 包一层 async：调用处的同步抛也变成 rejection，与异步拒绝走同一条 warn
    afterDeleteStep(id, '停止插件服务', async () => stopAllWorkspaceInstances(id));
    // 插件面契约：closed 目前仅由「删除」发出；reason 显式化，供插件清理按 ws 隔离的数据
    // （2026-10-17 spec §4.5 —— 平台不代管孤儿数据，只提供信号）
    afterDeleteStep(id, '发出 workspaceClosed', () => emitPluginEvent('workspaceClosed', { workspaceId: id, reason: 'deleted' }));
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

  // 设置/清空默认会话 agent。默认 agent 标志自 v25 起不进 AGENT_CONFIG（快会话
  // 接待由主进程建会路径消费），切换不再重启任何运行时（2026-12-02 池内换芯
  // 设计 §3.3 / D8——原「切换后重启刷新快照」无任何效果，该重启路径已删除）。
  // v25 Task 6（spec §5）：默认 agent 设置通道由协调 agent 通道更名而来。
  ipcMain.handle(
    'workspace:setDefaultAgent',
    async (_evt, workspaceId: string, instanceId: string | null) => {
      // 插件总闸的入口拒绝：成员所属插件在本工作空间已停用时不能设为默认——先于 setDefaultAgent
      // 拒，默认智能体零写入；传 null（清除）不判、照常
      if (instanceId !== null && memberUnavailableReason(instanceId) !== null) {
        throw new AgentUnavailableError(
          `「${getMemberByInstanceId(instanceId)?.agentName ?? '该智能体'}」所属插件在本工作空间已停用，不能设为默认智能体`,
        );
      }
      setDefaultAgent(workspaceId, instanceId);
      // 设为非空成员后补位（默认 agent 的模型是绑定来源①）；传 null 清除不触发
      if (instanceId !== null) {
        await ensureShanhaiTeamWhenReady(workspaceId, 'default-agent');
      }
      return { ok: true };
    },
  );

  // v25（spec §4.3）：默认会话 agent 随 workspace:get/list 的
  // defaultAgentInstanceId 字段返回，独立查询通道已删除。

  logger.info('Workspace IPC handlers 已注册');
}

/**
 * 注册 allocation:* IPC handlers —— workspace 级能力分配 CRUD。
 * 与 workspace:* 分开注册（通道命名空间不同），但仍归属 workspace 域。
 *
 * 生效通道（2026-12-02 池内换芯设计 §3.3 / D11）：写成功后触发
 * reconfigureWorkspaceRuntime——该 workspace 全部在线成员池内重配置，
 * 工作空间共享能力（Layer 2）也是下一轮生效（此前要等下次冷启动）。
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
      const changes = addAllocation(workspaceId, type, ref);
      // D17：幂等重复（写 0 行）时跳过重配置——否则无效变更也会抬代际、杀光
      // 在线成员的预热进程
      if (changes === 0) return;
      // 写成功后重配置在线成员（后台进行不阻塞 IPC）；逐作用域失败已在
      // runtime-registry 留痕，这里补一条带失败数与键的汇总 warn（T2；分配已写入，
      // 下次派发自然拉起新配置兜底）
      void reconfigureWorkspaceRuntime(workspaceId)
        .then((failed) => {
          if (failed.length === 0) return;
          logger.warn('工作空间能力分配变更后的重配置部分失败（分配已写入，下一轮可能仍是旧配置）', {
            workspaceId,
            failedScopeCount: failed.length,
            failedScopes: failed.slice(0, 3),
          });
        })
        .catch((err) =>
          logger.warn('工作空间能力分配变更后的重配置失败（分配已写入）', {
            workspaceId,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      return;
    },
  );

  // 移除一条能力分配
  ipcMain.handle(
    'allocation:remove',
    async (_evt, workspaceId: string, type: CapabilityType, ref: string) => {
      const changes = removeAllocation(workspaceId, type, ref);
      // 同 addAllocation：D17 删 0 行（本就不存在）时跳过重配置
      if (changes === 0) return;
      // 生效与失效同通道
      void reconfigureWorkspaceRuntime(workspaceId)
        .then((failed) => {
          if (failed.length === 0) return;
          logger.warn('工作空间能力分配变更后的重配置部分失败（分配已写入，下一轮可能仍是旧配置）', {
            workspaceId,
            failedScopeCount: failed.length,
            failedScopes: failed.slice(0, 3),
          });
        })
        .catch((err) =>
          logger.warn('工作空间能力分配变更后的重配置失败（分配已写入）', {
            workspaceId,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      return;
    },
  );

  logger.info('Allocation IPC handlers 已注册');
}
