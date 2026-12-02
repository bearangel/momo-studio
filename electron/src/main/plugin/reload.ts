// electron/src/main/plugin/reload.ts
//
// plugin:reload 语义（spec §3.3）：重读 manifest（dev 直读源目录 / zip 重验
// 安装目录）→ registry upsert → 声明式组件重激活 → 受影响 workspace 的
// 在线成员池内重配置。T4（2026-12-02 池内换芯附录 A 收口）起不再 stop→start
// 重建——重算 AGENT_CONFIG 喂池（runner / 进程不动，下一轮生效）；停用插件的
// 复活面由 host-manager getOrStartMcp 的插件守卫封死（桥侧拒绝拉起）。
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../logger';
import { listMembers } from '../agent/crud';
import { reconfigureMemberRuntime } from '../agent/runtime-registry';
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

/** 单 workspace 生效链：该插件的 MCP 池失效（可选）→ lastRunning 成员逐个池内重配置。
 *  reload（全启用 ws）与 setEnabled（目标 ws，spec 2026-10-21 §7）共用。
 *  两阶段语义（T4 改写，2026-12-02 池内换芯——旧「stop 全部 → 失效 → start」被取代）：
 *  「先失效池、再重配置」顺序不可反——旧代际子进程在重配置完成前仍在跑、手里握着
 *  池内活连接，先失效立即断掉这条调用面；失效之后旧代际按需拉起由 getOrStartMcp
 *  的插件守卫拒绝（停用方向）或按 DB 最新定义重建（重载方向），不存在「停用清池
 *  被旧 runtime 按需复活」的窗口。重配置零停机：runner / 注册表键不动、在跑回合
 *  不受影响，下一轮起用新配置。 */
export async function rebuildWorkspaceRuntimes(
  pluginId: string,
  workspaceId: string,
  opts: { invalidateMcpNames?: string[] } = {},
): Promise<void> {
  const ws = getDb()
    .prepare(`SELECT id FROM workspaces WHERE id = ?`)
    .get(workspaceId) as { id: string } | undefined;
  if (!ws) return;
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
  const members = listMembers(ws.id).filter((m) => m.lastRunning);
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
