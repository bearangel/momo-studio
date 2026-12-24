// electron/src/main/agent/tools/index.ts
// 工具注册中心。已接入 FileTools（8 个文件工具）+ ApplyPatchTools（v2.3
//   apply_patch V4A 多文件原子 patch） + SearchTools（grep / glob）+
//   ShellTools（bash，workspace 内自由 shell；git 命令全量放行——git 工具域
//   2026-11-20 下线，reset/revert/push 等经 bash 执行）+
//   WebTools（webfetch URL 抓取）+ TodoTools（v1.5 todowrite 任务列表）+
//   TaskTools（v2 B10 任务工具：read_task / read_task_history / read_task_progress /
//     create_task / complete_task / fail_task / list_tasks）
//   + MemoryTools（v2.2 记忆三工具：memory_save / memory_search / memory_forget）
//   + BrowserTools（v2.7 McpBrowser 12 工具：browser_navigate / browser_snapshot /
//     browser_screenshot / browser_click / browser_type / browser_press_key /
//     browser_hover / browser_scroll / browser_evaluate / browser_console_messages /
//     browser_tabs / browser_close——无条件注册，信任门在 execute 内，
//     依赖经 initBrowserTools 由 boot 接线）。
//   + OfficeTools（spec 2026-11-03 §6：只读三件——office_read /
//     office_read_cells / office_copy；office 生成类六工具已下线，能力由
//     office-pro 插件（run_js 代码工坊）承接——无条件注册）。
//   + SessionTools（跨会话引用：list_sessions / read_session）
//   + ResourceTools（资源创建六工具：resource_list / create_agent / add_agent_member /
//     create_skill / create_mcp / create_team——经 resource-ops 桥主进程执行）
//   + OpenExternalTools（platformModules——仅 darwin：request_open_external 申请工具，
//     2026-12-24 设计 §5.4；独立登记不进工具目录全集，getCatalog 恒空）
// 通用前置处理（权限 / 审计）仍在 runtime-entry 入口处，不在本注册中心做。

import type { LLMToolDef } from '../llm-provider';
import type { ToolContext, ToolModule } from './types';
import { UnknownToolError } from './types';
import { FileTools } from './file-tools';
import { ApplyPatchTools } from './apply-patch-tools';
import { SearchTools } from './search-tools';
import { ShellTools } from './shell-tools';
import { ProcessTools } from './process-tools';
import { WebTools } from './web-tools';
import { TodoTools } from './todo-tools';
import { TaskTools } from './task-tools';
import { MemoryTools } from './memory-tools';
import { BrowserTools } from './browser-tools';
import { OfficeTools } from './office-tools';
import { SessionTools } from './session-tools';
import { ResourceTools } from './resource-tools';
import { OpenExternalTools } from './open-external-tools';

/** 13 个无条件注册模块（buildToolRegistry 与 catalog 派生共用——单一清单防漂移） */
export function unconditionalModules(): ToolModule[] {
  return [
    new FileTools(),
    new ApplyPatchTools(),
    new SearchTools(),
    new ShellTools(),
    new ProcessTools(),
    new WebTools(),
    new TodoTools(),
    new TaskTools(),
    new MemoryTools(),
    new BrowserTools(),
    new OfficeTools(),
    new SessionTools(),
    new ResourceTools(),
  ];
}

/**
 * 平台专属模块（2026-12-24 设计 §5.4，评审修订 R1）：独立登记，不进 unconditionalModules
 * 与工具目录全集（buildToolCatalog 恒不读这里）；仅 darwin 装入注册表。
 */
export function platformModules(): ToolModule[] {
  return process.platform === 'darwin' ? [new OpenExternalTools()] : [];
}

export function buildToolRegistry(_ctx: ToolContext): ToolModule[] {
  return [...unconditionalModules(), ...platformModules()];
}

export function getAllToolDefs(modules: ToolModule[]): LLMToolDef[] {
  return modules.flatMap((m) => m.getDefs());
}

export async function executeTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
  modules: ToolModule[],
): Promise<string> {
  for (const m of modules) {
    if (m.handles(name)) return m.execute(name, args, ctx);
  }
  throw new UnknownToolError(name);
}
