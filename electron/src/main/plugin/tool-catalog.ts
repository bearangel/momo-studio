// electron/src/main/plugin/tool-catalog.ts
//
// 插件工具目录（工作空间维度 v1.1 spec §7.3）：主进程实例化启用插件的工具模块，
// 取静态 name/description 供 agent 配置 UI 渲染。装了即信模型下主进程持模块与
// service 同权限级；坏模块跳过不拖垮（P1 resources 同款降级）。
// 无显式缓存——createRequire 进程级缓存天然去重，智能体配置弹窗打开频度下成本可忽略。
// 2026-12-05 插件总闸设计 R7：带 opts 时（仅插件详情用）——includeDisabledPlugins 让停用插件的
// 工具模块也被实例化，只为取 name/description（桩 ctx：配置为空、service 拒绝）；pluginId 把
// 装配收窄到被查看的那一个插件，别的插件（尤其已停用的）不会被加载。
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildPluginToolRefs } from './assembly';
import { listPlugins } from './registry';
import type { PluginToolCtx } from '../agent/tools/plugin-tools';

/** renderer 消费形状（跨 IPC 纯数据；renderer types.d.ts 同形定义） */
export interface PluginToolInfo {
  pluginId: string;
  pluginName: string;
  toolName: string;
  /** 全限定名 = plugin:<id>/<短名>（deniedTools 精确名即用此形态） */
  fullName: string;
  description: string;
}

/** 目录探测专用桩 ctx：配置空、service 拒绝——插件不得在 getDefs 阶段产生副作用依赖 */
const STUB_CTX: PluginToolCtx = {
  getConfig: () => ({}),
  getDataDir: () => '',
  logger: { warn: () => undefined, info: () => undefined },
  callService: () => Promise.reject(new Error('工具目录探测不可调用 service')),
};

/** 当前工作区装配的插件工具清单（缺省只含启用插件——enabled 过滤沿用 buildPluginToolRefs
 *  装配面；IPC plugin:listAssembledTools 走的就是它，选择类界面不得出现已停用插件的工具）。
 *  opts 只给插件详情的只读清单用（2026-12-05 插件总闸设计 R7），全仓只有 getPluginDetail 传：
 *  includeDisabledPlugins 放开启停过滤；pluginId 只装配这一个插件。两项都原样透传给
 *  buildPluginToolRefs。 */
export function listAssembledToolDefs(
  workspaceId: string,
  opts?: { includeDisabledPlugins?: boolean; pluginId?: string },
): PluginToolInfo[] {
  const nameByPlugin = new Map<string, string>();
  for (const rec of listPlugins()) {
    try {
      nameByPlugin.set(rec.id, (JSON.parse(rec.manifestJson) as { name?: string }).name ?? rec.id);
    } catch {
      nameByPlugin.set(rec.id, rec.id);
    }
  }
  const out: PluginToolInfo[] = [];
  for (const ref of buildPluginToolRefs(
    workspaceId,
    opts?.includeDisabledPlugins === true || opts?.pluginId !== undefined
      ? { includeDisabled: opts.includeDisabledPlugins === true, pluginId: opts.pluginId }
      : undefined,
  )) {
    for (const modulePath of ref.modulePaths) {
      for (const d of instantiateModuleDefs(ref, modulePath) ?? []) {
        out.push({
          pluginId: ref.pluginId,
          pluginName: nameByPlugin.get(ref.pluginId) ?? ref.pluginId,
          toolName: d.name,
          fullName: `plugin:${ref.pluginId}/${d.name}`,
          description: d.description,
        });
      }
    }
  }
  return out;
}

/** 模块实例化产物：getDefs 形状合法的 {name, description} 列表；坏模块 null（跳过不炸） */
function instantiateModuleDefs(
  ref: { rootDir: string },
  modulePath: string,
): Array<{ name: string; description: string }> | null {
  try {
    const nodeRequire = createRequire(path.join(ref.rootDir, '.plugin-require.js'));
    const mod = nodeRequire(modulePath) as {
      createTools?: (ctx: PluginToolCtx) => { getDefs?: () => Array<{ name?: unknown; description?: unknown }> };
    };
    if (typeof mod.createTools !== 'function') return null;
    const instance = mod.createTools(STUB_CTX);
    if (typeof instance?.getDefs !== 'function') return null;
    const out: Array<{ name: string; description: string }> = [];
    for (const d of instance.getDefs()) {
      if (typeof d?.name !== 'string' || typeof d?.description !== 'string') continue;
      out.push({ name: d.name, description: d.description });
    }
    return out;
  } catch {
    // 单模块坏（语法错/抛错）跳过——目录是 UI 数据源，不因插件缺陷挂死配置页
    return null;
  }
}

/**
 * 模块 → 工具短名集合（2026-11-19 口径分裂修复）：装配授权过滤的匹配键。
 * 与 listAssembledToolDefs 同一实例化通道（单一真相源——两侧的「模块声明了
 * 哪些工具」永不漂移）。map 缺项 = 模块实例化失败（坏模块），消费方回退
 * basename 旧语义。
 */
export function collectModuleToolNames(
  workspaceId: string,
): Map<string, { pluginId: string; names: string[] }> {
  const map = new Map<string, { pluginId: string; names: string[] }>();
  for (const ref of buildPluginToolRefs(workspaceId)) {
    for (const modulePath of ref.modulePaths) {
      const defs = instantiateModuleDefs(ref, modulePath);
      if (defs === null || defs.length === 0) continue;
      map.set(modulePath, { pluginId: ref.pluginId, names: defs.map((d) => d.name) });
    }
  }
  return map;
}
