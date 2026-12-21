// electron/src/main/agent/tools/process-tools.ts
//
// 回合进程管理工具（2026-09-25 生命周期立项 E-A）：process_list / process_kill。
// 立项时的背景：seatbelt signal 过滤器无法表达「自身进程组」（实测），沙箱内 agent
// 连自己启动的 dev server 都杀不掉（沙箱测试-5 子 agent 穷尽 7 种杀法全
// EPERM）。本组工具经 process-bridge 请求主进程侧执行，授权口径 = 本回合
// bash 工具登记的进程组（process-registry）——零沙箱放宽、跨平台。
// 现状（2026-12-21 起，沙箱「默认放行、只拒核心」设计 spec 2026-12-19 §5.4 / §7）：
// macOS 沙箱内可以给自己起的子进程发信号、给沙箱外发信号被拒；Linux（bwrap）
// 发信号不受沙箱限制。bash 里 kill 自己起的子进程因此已经可用，但本工具仍是关
// 自己服务的首选（按端口整组关闭最稳，且不依赖 shell）。
//
// 典型工作流：bash 后台起服务（&）→ curl 验证 → process_kill(port=8080)
// 关服务（端口即刻释放，无需等回合结束）→ 换配置重启。

import type { LLMToolDef } from '../llm-provider';
import { requestProcessList, requestProcessKill, requestProcessKeep } from './process-bridge';
import { bgStatusLabel, listBgCommands, markBgKeptByPgid } from './background-tasks';
import type { ToolContext, ToolModule } from './types';
import { buildCatalog, type ToolCatalogEntry, type ToolMeta } from './catalog-entry';

// 类外常量（Tier 划分见 spec §3）：
const PROCESS_CATALOG_META: Record<string, ToolMeta> = {
  process_list: { displayName: '进程列表', category: '进程', categoryEmoji: '⚙️', defaultOn: false },
  process_keep: { displayName: '进程保活', category: '进程', categoryEmoji: '⚙️', defaultOn: false, riskNote: '进程控制' },
  process_kill: { displayName: '终止进程', category: '进程', categoryEmoji: '⚙️', defaultOn: false, riskNote: '进程控制' },
};

export class ProcessTools implements ToolModule {
  getDefs(): LLMToolDef[] {
    return [
      {
        name: 'process_list',
        description:
          '列出本回合用 bash 启动的后台进程组及存活成员（pid + 命令行），也列出本回合转入后台的命令（编号与状态）。'
          + '查看自己启动的进程用本工具，比 bash 里的 ps 可靠（macOS 沙箱内 ps 不可用）。',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'process_keep',
        description:
          '把本回合 bash 启动的服务标记为「保留」——回合结束后继续存活。两类情况应当保留：用户明确要求保留；'
          + '或本会话后续还要继续使用的服务（例如你为端到端测试起的环境，稍后还要修了再测）。'
          + '一次性命令和无人使用的服务不要保留（回合结束平台自动回收即可）。'
          + '要保留的服务请用 bash 的 run_in_background 启动——它的输出直接写文件，不依赖 agent 的运行时进程；'
          + '前台启动（含到点转后台）的服务保留之后不保证长期存活。'
          + '三选一指定目标（推荐 port）。上限：每工作空间 5 个保留服务，超出需先 process_kill 关旧的。'
          + '保留服务的生命周期：app 会话内有效（应用重启即全部回收）；用完可用 process_kill(port) 关闭。',
        inputSchema: {
          type: 'object',
          properties: {
            port: { type: 'number', description: '按监听端口保留（推荐，如 8080）' },
            pid: { type: 'number', description: '按进程 id 保留（须为本回合启动的进程组成员）' },
            pgid: { type: 'number', description: '按进程组 id 保留（来自 process_list）' },
          },
        },
      },
      {
        name: 'process_kill',
        description:
          '终止本回合用 bash 启动的后台进程（整组击杀，含 npm start 拉起的子进程树）。'
          + '三选一指定目标：port（推荐——直接按监听端口关服务）/ pid（组成员，杀其所在组）/ pgid（进程组 id，来自 process_list）。'
          + '只允许杀本回合自己启动的进程；关自己的服务优先用本工具（按端口整组关闭最稳）。bash 里也可以给自己启动的子进程发信号，但在 macOS 沙箱内给沙箱外的进程发信号会被拒。'
          + '注意：不 kill 时进程也会在回合结束时被平台统一回收——本工具用于回合内主动关闭（如释放端口重启服务）。',
        inputSchema: {
          type: 'object',
          properties: {
            port: { type: 'number', description: '按监听端口终止（推荐，如 8080）' },
            pid: { type: 'number', description: '按进程 id 终止（须为本回合启动的进程组成员）' },
            pgid: { type: 'number', description: '按进程组 id 终止（来自 process_list）' },
          },
        },
      },
    ];
  }

  getCatalog(): ToolCatalogEntry[] {
    return buildCatalog(this.getDefs(), PROCESS_CATALOG_META);
  }

  handles(name: string): boolean {
    return name === 'process_list' || name === 'process_kill' || name === 'process_keep';
  }

  async execute(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
    if (name === 'process_list') return this.executeList(ctx);
    if (name === 'process_kill') return this.executeKill(args, ctx);
    if (name === 'process_keep') return this.executeKeep(args, ctx);
    throw new Error(`未知进程工具: ${name}`);
  }

  private async executeList(ctx: ToolContext): Promise<string> {
    const res = await requestProcessList(ctx.streamSessionId, ctx.workspaceId);
    // 本回合的后台命令行排在进程组信息之前（状态短语与命令首行之间两个空格，命令取首行并去掉空白）
    const bgLines = listBgCommands(ctx.streamSessionId).map(
      (cmd) => `后台命令 ${cmd.bgId}：${bgStatusLabel(cmd)}  ${(cmd.command.split('\n')[0] ?? '').trim()}`,
    );
    if (bgLines.length === 0 && res.groups.length === 0) {
      return '（本回合无存活的后台进程组，无保留服务）';
    }
    const groupLines = res.groups.map((g) => {
      const head = g.kept
        ? `pgid ${g.pgid}${g.port !== undefined ? `（保留服务 :${g.port}）` : '（保留）'}`
        : `pgid ${g.pgid}`;
      return `${head}:\n` + g.members.map((mem) => `  pid ${mem.pid}  ${mem.command}`).join('\n');
    });
    return [...bgLines, ...groupLines].join('\n');
  }

  private async executeKill(args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
    const target: { pgid?: number; pid?: number; port?: number } = {};
    if (args.port !== undefined) {
      if (typeof args.port !== 'number' || !Number.isInteger(args.port) || args.port < 1 || args.port > 65535) {
        throw new Error('参数 "port" 必须是 1-65535 的整数');
      }
      target.port = args.port;
    }
    if (args.pid !== undefined) {
      if (typeof args.pid !== 'number' || !Number.isInteger(args.pid) || args.pid < 1) {
        throw new Error('参数 "pid" 必须是正整数');
      }
      target.pid = args.pid;
    }
    if (args.pgid !== undefined) {
      if (typeof args.pgid !== 'number' || !Number.isInteger(args.pgid) || args.pgid < 1) {
        throw new Error('参数 "pgid" 必须是正整数');
      }
      target.pgid = args.pgid;
    }
    if (Object.keys(target).length === 0) {
      throw new Error('需要 port / pid / pgid 三选一');
    }
    const res = await requestProcessKill(ctx.streamSessionId, target, ctx.workspaceId);
    const parts = [`已终止 ${res.killedGroups} 个进程组`];
    if (res.refused.length > 0) {
      parts.push(`拒绝（非本回合进程/本工作空间保留服务）: ${res.refused.join('；')}`);
    }
    if (res.error) {
      parts.push(`错误: ${res.error}`);
    }
    return parts.join('\n');
  }

  private async executeKeep(args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
    const target: { pgid?: number; pid?: number; port?: number } = {};
    if (args.port !== undefined) {
      if (typeof args.port !== 'number' || !Number.isInteger(args.port) || args.port < 1 || args.port > 65535) {
        throw new Error('参数 "port" 必须是 1-65535 的整数');
      }
      target.port = args.port;
    }
    if (args.pid !== undefined) {
      if (typeof args.pid !== 'number' || !Number.isInteger(args.pid) || args.pid < 1) {
        throw new Error('参数 "pid" 必须是正整数');
      }
      target.pid = args.pid;
    }
    if (args.pgid !== undefined) {
      if (typeof args.pgid !== 'number' || !Number.isInteger(args.pgid) || args.pgid < 1) {
        throw new Error('参数 "pgid" 必须是正整数');
      }
      target.pgid = args.pgid;
    }
    if (Object.keys(target).length === 0) {
      throw new Error('需要 port / pid / pgid 三选一');
    }
    const res = await requestProcessKeep(ctx.streamSessionId, ctx.workspaceId, target);
    // 应答的 pgid 命中本回合后台命令表时把它标成已保留（不在表里时是 undefined，照常返回文本）；
    // 命中的命令是 auto 模式（前台启动或到点转后台）时，返回文本尾追加保留提示——
    // 与说明里「前台启动的服务保留之后不保证长期存活」同一口径
    const keptCmd = markBgKeptByPgid(res.pgid);
    const addr = res.port !== undefined ? `（端口 ${res.port}）` : '';
    let text = `已保留进程组 pgid=${res.pgid}${addr}——回合结束后继续存活，用完可用 process_kill(port) 关闭；应用重启时自动回收`;
    if (keptCmd?.mode === 'auto') {
      text += '\n这条服务是前台启动或到点转后台的，保留之后不保证长期存活，要长期保留请用 run_in_background: true 重启并重新保留';
    }
    return text;
  }
}
