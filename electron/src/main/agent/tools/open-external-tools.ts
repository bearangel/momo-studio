// electron/src/main/agent/tools/open-external-tools.ts
//
// 沙箱「打开外部应用」申请工具（request_open_external，2026-12-24 设计 §5.4 / OE-R10）。
//   - 仅 macOS（darwin）有定义；其它平台 getDefs() / getCatalog() 均为空
//   - 独立登记（不进 unconditionalModules / 工具目录全集 64 项），由 tools/index 的
//     platformModules() 装入注册表；启动白名单由 spawn-helpers 恒注入
//   - 入参只用于卡片展示、不参与授权判定；形状非法抛中文错误、不发请求
//   - 实际申请经子进程桥 open-external-bridge.ts 往返主进程

import type { LLMToolDef } from '../llm-provider';
import type { ToolContext, ToolModule } from './types';
import { UnknownToolError } from './types';
import type { ToolCatalogEntry } from './catalog-entry';
import {
  REQUEST_OPEN_EXTERNAL_TOOL_NAME,
  normalizeOpenReason,
  normalizeOpenTarget,
  type OpenExternalOutcome,
} from '../../sandbox/open-external-protocol';
import { requestOpenExternal } from './open-external-bridge';

const TOOL_DESCRIPTION =
  '向用户申请打开外部应用（让系统启动应用、用默认应用打开文件或网页，例如 open、code）。macOS 沙箱默认不允许 agent 的命令这么做；需要时先调用本工具，用户在卡片上选择「拒绝 / 只这一次 / 本会话 / 本工作空间 / 永久」（只这一次只对接下来这一条 bash 命令生效，用不用都会消耗）。target 用一句话说明要打开什么（会展示给用户），reason 说明原因。用户同意后再执行打开命令；被拒绝就不要重复申请，告诉用户没能打开。';

const TOOL_INPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    target: { type: 'string', description: '要打开什么，一句话，最多 200 字' },
    reason: { type: 'string', description: '为什么需要打开，最多 300 字（可选）' },
  },
  required: ['target'],
};

const TEXT_ONCE_FRESH =
  '用户只允许接下来这一条 bash 命令打开外部应用：只对接下来这一条 bash 命令生效（用不用都会消耗）。现在可以执行打开命令（如 open …）；之后再需要时请重新申请。';
const TEXT_ONCE_ALREADY =
  '已允许接下来这一条 bash 命令打开外部应用，无需再次申请。现在可以执行打开命令（如 open …）。';
const TEXT_SESSION_FRESH =
  '用户已允许本会话打开外部应用。现在可以执行打开命令（如 open …）；本会话内后续命令不需要再次申请。';
const TEXT_SESSION_ALREADY =
  '本会话已允许打开外部应用，无需再次申请。现在可以执行打开命令（如 open …）。';
const TEXT_WORKSPACE_FRESH =
  '用户已允许本工作空间打开外部应用。现在可以执行打开命令（如 open …）；本工作空间内后续命令不需要再次申请。';
const TEXT_WORKSPACE_ALREADY =
  '本工作空间已允许打开外部应用，无需再次申请。现在可以执行打开命令（如 open …）。';
const TEXT_ALWAYS_FRESH =
  '用户已永久允许打开外部应用（可在 设置 › 安全沙箱 关闭）。现在可以执行打开命令。';
const TEXT_ALWAYS_ALREADY =
  '已永久允许打开外部应用（可在 设置 › 安全沙箱 关闭），无需再次申请。现在可以执行打开命令。';
const TEXT_NOT_APPLICABLE = '当前平台不需要申请：沙箱不限制打开外部应用。';

type FailureReason = Extract<OpenExternalOutcome, { ok: false }>['reason'];

/** 固定文案的失败原因（runtime-exit / bad-request 走主进程给的 message 原样返回） */
const FIXED_FAILURE_TEXT: Record<Exclude<FailureReason, 'runtime-exit' | 'bad-request'>, string> = {
  denied:
    '用户拒绝了这次申请。不要重复申请；告诉用户没能打开，并说明可以在 设置 › 安全沙箱 里开启，或在对话里明确同意后再试一次。',
  timeout: '申请 10 分钟内未处置，已按拒绝处理。',
  'no-window': '当前没有可用的应用窗口，无法向用户申请，已按拒绝处理。',
  superseded: '这次申请已被同一会话的新申请取代，按拒绝处理。',
  readonly: '当前会话是只读的委派会话，不能申请打开外部应用。',
  'session-gone': '会话已不存在，无法记录「本会话允许」，已按拒绝处理。',
};

function formatOutcome(outcome: OpenExternalOutcome): string {
  if (outcome.ok) {
    if (outcome.kind === 'not-applicable') return TEXT_NOT_APPLICABLE;
    if (outcome.scope === 'once') {
      return outcome.already ? TEXT_ONCE_ALREADY : TEXT_ONCE_FRESH;
    }
    if (outcome.scope === 'session') {
      return outcome.already ? TEXT_SESSION_ALREADY : TEXT_SESSION_FRESH;
    }
    if (outcome.scope === 'workspace') {
      return outcome.already ? TEXT_WORKSPACE_ALREADY : TEXT_WORKSPACE_FRESH;
    }
    return outcome.already ? TEXT_ALWAYS_ALREADY : TEXT_ALWAYS_FRESH;
  }
  if (outcome.reason === 'runtime-exit' || outcome.reason === 'bad-request') {
    return outcome.message;
  }
  return FIXED_FAILURE_TEXT[outcome.reason];
}

/**
 * 申请打开外部应用工具模块。仅 darwin 有定义、目录恒空（独立登记不进工具目录全集）。
 * 对所有角色恒可见、恒授权——运行时不按角色注入也不隐藏。
 */
export class OpenExternalTools implements ToolModule {
  getDefs(): LLMToolDef[] {
    if (process.platform !== 'darwin') return [];
    return [
      {
        name: REQUEST_OPEN_EXTERNAL_TOOL_NAME,
        description: TOOL_DESCRIPTION,
        inputSchema: TOOL_INPUT_SCHEMA,
      },
    ];
  }

  getCatalog(): ToolCatalogEntry[] {
    return [];
  }

  handles(name: string): boolean {
    return name === REQUEST_OPEN_EXTERNAL_TOOL_NAME;
  }

  async execute(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
    if (name !== REQUEST_OPEN_EXTERNAL_TOOL_NAME) throw new UnknownToolError(name);
    const target = normalizeOpenTarget(args['target']);
    if (target === null) {
      throw new Error('参数 "target" 非法：须为 1–200 个字符的非空字符串');
    }
    const reason = normalizeOpenReason(args['reason']);
    if (reason === null) {
      throw new Error('参数 "reason" 非法：最多 300 个字符');
    }
    const outcome = await requestOpenExternal(
      {
        streamSessionId: ctx.streamSessionId,
        target,
        ...(reason !== undefined ? { reason } : {}),
      },
      ctx.abortSignal,
    );
    return formatOutcome(outcome);
  }
}
