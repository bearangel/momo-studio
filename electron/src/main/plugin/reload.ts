// electron/src/main/plugin/reload.ts
//
// plugin:reload 语义（spec §3.3）：重读 manifest（dev 直读源目录 / zip 重验
// 安装目录）→ registry upsert → 声明式组件重激活 → 受影响 workspace 的
// 在线成员池内重配置。T4（2026-12-02 池内换芯附录 A 收口）起不再 stop→start
// 重建——重算 AGENT_CONFIG 喂池（runner / 进程不动，下一轮生效）；停用插件的
// 复活面由 host-manager getOrStartMcp 的插件守卫封死（桥侧拒绝拉起）。
// 启停方向（setEnabled / 镜像启停）另带对其自带智能体成员的运行时处置——挂起 / 放行，
// 见 rebuildWorkspaceRuntimes 的 pluginAgents（2026-12-05 插件总闸设计 §3.3(f)）。
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../logger';
import { listMembers } from '../agent/crud';
import { reconfigureMemberRuntime, suspendAgentRuntime } from '../agent/runtime-registry';
import { pluginIdOfAgentDef } from '../agent/definition-availability';
import { getPlugin, upsertPlugin, isPluginEnabled } from './registry';
import { registerPluginAgents } from './agent-sync';
import { syncPluginMcps } from './mcp-sync';
import { syncPluginHooks, removePluginHooks } from './hook-sync';
import { startPluginService, stopPluginService } from './service-manager';
import { getPluginBus } from './bus-instance';
import { resolvePluginRoot } from './assembly';
import { parseManifest, validateManifest } from './manifest';
import { validatePanelsAtRoot, notifyPanelsChanged } from './panel-sync';
import { getDb } from '../storage/db';
import { stopMcp } from '../mcp/host-manager';
import type { PluginRecord } from './types';
// 以下两个 import 追加在 import 清单**末尾**：im/session-service 与本模块同处静态 import 环
//（上面的 agent/crud / agent/runtime-registry 已先一步请求过它——求值已完成，或本模块正处在
// 它的环内求值途中，此时拿到的是缓存里的同一份导出），task/executor 不在任何环里；两者都只在
// 函数体内调用、不在模块顶层取值——新增的直接边不改变任何模块的求值次序
import { notifyExecutor } from '../task/executor';
import { broadcastSessionListChanged } from '../im/session-service';

/** 重载插件：manifest 刷新 + 组件重激活 + 受影响 workspace 的池内重配置 */
export async function reloadPlugin(id: string): Promise<PluginRecord> {
  const rec = getPlugin(id);
  if (!rec) throw new Error(`插件不存在: ${id}`);
  const root = resolvePluginRoot(rec);
  if (root === null) throw new Error(`插件目录不可用（missing 态）: ${id}`);

  const manifest = parseManifest(fs.readFileSync(path.join(root, 'momo-plugin.json'), 'utf-8'));
  validateManifest(manifest, root);
  // P4：面板契约重载校验——失败仅面板下线 + warn，不炸重载（D2 裁定）
  try {
    validatePanelsAtRoot(root, manifest, id);
  } catch (err) {
    logger.warn('reload：面板契约校验失败（面板下线）', { pluginId: id, error: String(err) });
  }
  const refreshed: PluginRecord = { ...rec, version: manifest.version, manifestJson: JSON.stringify(manifest), state: 'active' };
  upsertPlugin(refreshed);

  try {
    removePluginHooks(id, getPluginBus());
  } catch {
    // 注销失败不阻断——后续 register 同 pluginId 同 modulePath 会覆盖
  }
  try {
    syncPluginHooks(refreshed, getPluginBus());
  } catch (err) {
    logger.warn('reload：hooks 重激活失败', { pluginId: id, error: String(err) });
  }
  try {
    await stopPluginService(id);
    const started = await startPluginService(refreshed);
    if (!started) {
      logger.warn('reload：service 重启失败（可再次重载重试）', { pluginId: id });
    }
  } catch (err) {
    logger.warn('reload：service 重启异常', {
      pluginId: id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    registerPluginAgents(refreshed);
  } catch (err) {
    logger.warn('reload：agents 重激活失败', { pluginId: id, error: String(err) });
  }
  try {
    syncPluginMcps(refreshed);
  } catch (err) {
    logger.warn('reload：MCP 重激活失败', { pluginId: id, error: String(err) });
  }

  await rebuildAffectedRuntimes(id);
  notifyPanelsChanged();
  return refreshed;
}

/** 单 workspace 生效链：该插件的智能体成员挂起（可选）→ 该插件的 MCP 池失效（可选）→
 *  lastRunning 成员逐个池内重配置 → 收尾（可选）。
 *  reload（全启用 ws，不传 pluginAgents）与 setEnabled / 镜像启停（目标 ws，pluginAgents 声明
 *  方向，spec 2026-10-21 §7）共用。
 *  两阶段语义（T4 改写，2026-12-02 池内换芯——旧「stop 全部 → 失效 → start」被取代）：
 *  「先失效池、再重配置」顺序不可反——旧代际子进程在重配置完成前仍在跑、手里握着
 *  池内活连接，先失效立即断掉这条调用面；失效之后旧代际按需拉起由 getOrStartMcp
 *  的插件守卫拒绝（停用方向）或按 DB 最新定义重建（重载方向），不存在「停用清池
 *  被旧 runtime 按需复活」的窗口。重配置零停机：runner / 注册表键不动、在跑回合
 *  不受影响，下一轮起用新配置。
 *
 *  pluginAgents（2026-12-05 插件总闸设计 §3.3(f)「停用 / 启用时的运行时处置」）——对该插件
 *  自带智能体成员的运行时处置方向：
 *   - 'suspend'（停用方向）：**阶段零最前**——该插件的智能体成员逐个挂起（suspendAgentRuntime：
 *     止损链照常、在线意图 last_running 不动，R4），然后才失效池、重配置；末尾广播会话列表
 *     一次（成员全部不可用的会话变只读）
 *   - 'release'（启用方向）：末尾 releasePluginAgents——放行原地等待的看板任务 + 广播会话列表
 *   - 不传：不挂起、不放行、不广播（重载路径）
 *  三条路径的阶段二都只重配置**可用**的在线成员（lastRunning && unavailableReason == null）：
 *  不可用的成员（所属插件在本工作空间已停用）没有可重配置的运行时——停用方向它们刚在阶段零
 *  被销毁；重载 / 启用方向它们是别的已停用插件的成员。没有在册运行时时送进重配置只是空转；
 *  万一仍有在册运行时（挂起没落地），还会被拉起总闸拒绝、叠一条归因到本次变更的「下一轮
 *  自愈」warn——对它们不成立（没有下一轮） */
export async function rebuildWorkspaceRuntimes(
  pluginId: string,
  workspaceId: string,
  opts: { invalidateMcpNames?: string[]; pluginAgents?: 'suspend' | 'release' } = {},
): Promise<void> {
  const ws = getDb()
    .prepare(`SELECT id FROM workspaces WHERE id = ?`)
    .get(workspaceId) as { id: string } | undefined;
  if (!ws) return;
  // 阶段零（pluginAgents === 'suspend'，最前）：该插件自带的智能体成员逐个挂起——沿用成员级
  // 停止的止损链（在途派发链落定并回执、名下在跑看板任务转已暂停、销毁全部作用域），不写
  // last_running。必须先于失效池与重配置：先止损、再断共用连接（反过来，在途回合可能先撞上
  // 被我们自己断掉的连接、以工具报错收场，止损回执就不如实了）；重配置也不会撞上它们仍在册
  // 的运行时。单个成员失败如实留痕（带 pluginId / instanceId）并继续其余成员——其余步骤照常
  if (opts.pluginAgents === 'suspend') {
    for (const m of listMembers(ws.id)) {
      if (pluginIdOfAgentDef(m.agentDefinitionId) !== pluginId) continue;
      try {
        await suspendAgentRuntime(m.instanceId, { by: 'system', cause: '所属插件已停用', suspended: true });
      } catch (err) {
        logger.warn('停用插件时挂起其智能体成员失败（继续其余成员）', {
          pluginId,
          instanceId: m.instanceId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  // 阶段一：先失效池（保留既有「先失效」语义）——逐名断掉本 workspace 的旧连接
  //（修复波 M5：由跨 ws 全量 invalidateMcpByName 改为按 workspace 的 stopMcp——
  //  启停/重载是「该 workspace 的 enablement 变更」，别的 workspace（仍启用该
  //  插件）的活连接不该被误伤断连）
  if (opts.invalidateMcpNames) {
    for (const name of opts.invalidateMcpNames) await stopMcp(workspaceId, name);
  }
  // 阶段二：在线成员逐个池内重配置（重算 AGENT_CONFIG 喂池；未在线成员下次拉起
  // 自然读到新配置，无需处理）。单个成员失败如实留痕（带 pluginId / instanceId）
  // 并继续其余成员——旧代际继续服务，下次变更 / 下次拉起自愈。
  // 只走可用的成员（三条路径一律）：不可用的成员没有可重配置的运行时，「下一轮自愈」对它们
  // 不成立（没有下一轮）——不把它们送进重配置。不分方向：重载别的插件时，工作空间里别的
  // 已停用插件的成员同样不进这个循环
  const members = listMembers(ws.id).filter((m) => m.lastRunning && m.unavailableReason == null);
  for (const member of members) {
    try {
      const failed = await reconfigureMemberRuntime(member.instanceId);
      if (failed.length > 0) {
        logger.warn('插件变更后的重配置部分失败（旧代际继续服务，下一轮自愈）', {
          pluginId,
          instanceId: member.instanceId,
          failedScopeCount: failed.length,
          failedScopes: failed.slice(0, 3),
        });
      }
    } catch (err) {
      logger.warn('插件变更后的重配置失败（旧代际继续服务，下一轮自愈）', {
        pluginId,
        instanceId: member.instanceId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  // 收尾：停用方向广播会话列表（成员全部不可用的会话变只读，界面要重读）；启用方向放行
  // 原地等待的看板任务并广播（releasePluginAgents 里已经广播——一次调用只广播一次）
  if (opts.pluginAgents === 'suspend') broadcastSessionListChanged();
  else if (opts.pluginAgents === 'release') releasePluginAgents(pluginId, workspaceId);
}

/**
 * 启用方向的收尾（2026-12-05 插件总闸设计 §3.3(f)）：插件在其智能体成员所在的运行时面上
 * 重新变为可用之后调用——
 *   - notifyExecutor：执行器 100ms 去抖后立即评估放行。接待者所属插件停用时指派给它的看板
 *     任务停在 assigned 原地等待（留给下一轮），这里不等 30 秒兜底扫描
 *   - broadcastSessionListChanged：成员全部不可用的会话从只读恢复，界面重读会话列表
 * 写入点两处：启停（plugin:setEnabled / 镜像启停，经 rebuildWorkspaceRuntimes 的
 * pluginAgents: 'release'）与安装 / 重装（installer.activateDeclarativeComponents——同一个
 * 插件重装时成员行还在，等待中的任务同样要立即放行）。已暂停的任务不在放行范围（R5）。
 */
export function releasePluginAgents(pluginId: string, workspaceId: string): void {
  logger.info('插件已启用：放行原地等待的任务并广播会话列表', { pluginId, workspaceId });
  notifyExecutor();
  broadcastSessionListChanged();
}

/** 启用了该插件的 workspace：逐 ws 生效（reload 语义不变） */
async function rebuildAffectedRuntimes(pluginId: string): Promise<void> {
  const workspaces = getDb()
    .prepare(`SELECT id FROM workspaces`)
    .all() as Array<{ id: string }>;
  for (const { id } of workspaces) {
    if (!isPluginEnabled(pluginId, id)) continue;
    await rebuildWorkspaceRuntimes(pluginId, id);
  }
}
