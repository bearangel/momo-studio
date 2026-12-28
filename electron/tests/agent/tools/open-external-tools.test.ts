// electron/tests/agent/tools/open-external-tools.test.ts
//
// 打开外部应用申请工具（request_open_external，2026-12-24 设计 §5.4）：
//   - 仅 darwin 有定义、目录恒空（独立登记，不进工具全集）
//   - 入参校验（target / reason）先于发请求
//   - 十几种 OpenExternalOutcome 逐字映射到给模型的人话文本

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { OpenExternalTools } from '../../../src/main/agent/tools/open-external-tools';
import {
  handleOpenExternalResult,
  __pendingOpenExternalCountForTest,
  __resetOpenExternalBridgeForTest,
} from '../../../src/main/agent/tools/open-external-bridge';
import {
  REQUEST_OPEN_EXTERNAL_TOOL_NAME,
  OPEN_EXTERNAL_REQUEST_TYPE,
  OPEN_EXTERNAL_RESULT_TYPE,
  OPEN_TARGET_MAX,
  OPEN_REASON_MAX,
  type OpenExternalOutcome,
} from '../../../src/main/sandbox/open-external-protocol';
import type { ToolContext } from '../../../src/main/agent/tools/types';

const TOOL_DESCRIPTION =
  '向用户申请打开外部应用（让系统启动应用、用默认应用打开文件或网页，例如 open、code）。macOS 沙箱默认不允许 agent 的命令这么做；需要时先调用本工具，用户在卡片上选择「拒绝 / 只这一次 / 本会话 / 本工作空间 / 永久」（只这一次只对接下来这一条 bash 命令生效，用不用都会消耗）。target 用一句话说明要打开什么（会展示给用户），reason 说明原因。用户同意后再执行打开命令；被拒绝就不要重复申请，告诉用户没能打开。';

/** 临时改 process.platform 并在 afterEach 还原 */
function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

function makeCtx(streamSessionId: string, abortSignal?: AbortSignal): ToolContext {
  return {
    streamSessionId,
    ...(abortSignal !== undefined ? { abortSignal } : {}),
  } as unknown as ToolContext;
}

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
const originalSend = process.send;

describe('OpenExternalTools', () => {
  let sent: unknown[];

  beforeEach(() => {
    sent = [];
  });

  afterEach(() => {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    process.send = originalSend;
    __resetOpenExternalBridgeForTest();
  });

  function installSendMock(): void {
    process.send = function (this: unknown, msg: unknown): boolean {
      if (this === undefined || this === null) {
        throw new TypeError("Cannot read properties of undefined (reading 'connected')");
      }
      sent.push(msg);
      return true;
    } as NonNullable<typeof process.send>;
  }

  /** 发出一次申请并投递主进程结果，返回工具最终文本与请求载荷 */
  async function runWithOutcome(
    outcome: OpenExternalOutcome,
    args: Record<string, unknown> = { target: '打开 Safari' },
  ): Promise<{ text: string; msg: Record<string, unknown> }> {
    installSendMock();
    const tools = new OpenExternalTools();
    const p = tools.execute(
      REQUEST_OPEN_EXTERNAL_TOOL_NAME,
      args,
      makeCtx('ssn-tool-1'),
    );
    await Promise.resolve();
    expect(sent).toHaveLength(1);
    const msg = sent[0] as Record<string, unknown>;
    expect(msg['type']).toBe(OPEN_EXTERNAL_REQUEST_TYPE);
    handleOpenExternalResult({
      type: OPEN_EXTERNAL_RESULT_TYPE,
      requestId: msg['requestId'],
      outcome,
    });
    const text = await p;
    return { text, msg };
  }

  it('非 darwin：getDefs() 与 getCatalog() 均为 []', () => {
    setPlatform('linux');
    const tools = new OpenExternalTools();
    expect(tools.getDefs()).toEqual([]);
    expect(tools.getCatalog()).toEqual([]);
  });

  it('darwin：恰一个定义，名称等于 REQUEST_OPEN_EXTERNAL_TOOL_NAME，schema 与描述逐字', () => {
    setPlatform('darwin');
    const tools = new OpenExternalTools();
    const defs = tools.getDefs();
    expect(defs).toHaveLength(1);
    expect(defs[0]!.name).toBe(REQUEST_OPEN_EXTERNAL_TOOL_NAME);
    expect(defs[0]!.description).toBe(TOOL_DESCRIPTION);
    expect(defs[0]!.inputSchema).toEqual({
      type: 'object',
      properties: {
        target: { type: 'string', description: '要打开什么，一句话，最多 200 字' },
        reason: { type: 'string', description: '为什么需要打开，最多 300 字（可选）' },
      },
      required: ['target'],
    });
    // 目录恒为空（独立登记，不进工具全集）
    expect(tools.getCatalog()).toEqual([]);
  });

  it('入参校验：target 缺失 / 空白 / 201 字、reason 301 字 → 抛中文错误，不发请求', async () => {
    setPlatform('darwin');
    installSendMock();
    const tools = new OpenExternalTools();
    const ctx = makeCtx('ssn-validate');
    const cases: Array<{ label: string; args: Record<string, unknown>; pattern: RegExp }> = [
      { label: 'target 缺失', args: {}, pattern: /target/ },
      { label: 'target 非字符串', args: { target: 42 }, pattern: /target/ },
      { label: 'target 空白', args: { target: '   ' }, pattern: /target/ },
      { label: 'target 201 字', args: { target: 'a'.repeat(OPEN_TARGET_MAX + 1) }, pattern: /target/ },
      {
        label: 'reason 非字符串',
        args: { target: '打开 Safari', reason: 7 },
        pattern: /reason/,
      },
      {
        label: 'reason 301 字',
        args: { target: '打开 Safari', reason: 'r'.repeat(OPEN_REASON_MAX + 1) },
        pattern: /reason/,
      },
    ];
    for (const c of cases) {
      await expect(
        tools.execute(REQUEST_OPEN_EXTERNAL_TOOL_NAME, c.args, ctx),
        c.label,
      ).rejects.toThrow(c.pattern);
    }
    expect(sent).toHaveLength(0);
    expect(__pendingOpenExternalCountForTest()).toBe(0);
  });

  it('请求载荷带 trim 后的 target / reason；空 reason 不传键', async () => {
    setPlatform('darwin');
    const a = await runWithOutcome(
      { ok: true, kind: 'not-applicable' },
      { target: '  打开 Safari  ', reason: '  需要看网页  ' },
    );
    expect(a.msg['streamSessionId']).toBe('ssn-tool-1');
    expect(a.msg['target']).toBe('打开 Safari');
    expect(a.msg['reason']).toBe('需要看网页');

    __resetOpenExternalBridgeForTest();
    sent = [];
    const b = await runWithOutcome(
      { ok: true, kind: 'not-applicable' },
      { target: '打开 Safari', reason: '   ' },
    );
    expect('reason' in b.msg).toBe(false);
  });

  it.each<[string, OpenExternalOutcome, string]>([
    [
      'allowed/once 非 already',
      { ok: true, kind: 'allowed', scope: 'once', already: false },
      '用户只允许接下来这一条 bash 命令打开外部应用：只对接下来这一条 bash 命令生效（用不用都会消耗）。现在可以执行打开命令（如 open …）；之后再需要时请重新申请。',
    ],
    [
      'allowed/once already',
      { ok: true, kind: 'allowed', scope: 'once', already: true },
      '已允许接下来这一条 bash 命令打开外部应用，无需再次申请。现在可以执行打开命令（如 open …）。',
    ],
    [
      'allowed/session 非 already',
      { ok: true, kind: 'allowed', scope: 'session', already: false },
      '用户已允许本会话打开外部应用。现在可以执行打开命令（如 open …）；本会话内后续命令不需要再次申请。',
    ],
    [
      'allowed/session already',
      { ok: true, kind: 'allowed', scope: 'session', already: true },
      '本会话已允许打开外部应用，无需再次申请。现在可以执行打开命令（如 open …）。',
    ],
    [
      'allowed/workspace 非 already',
      { ok: true, kind: 'allowed', scope: 'workspace', already: false },
      '用户已允许本工作空间打开外部应用。现在可以执行打开命令（如 open …）；本工作空间内后续命令不需要再次申请。',
    ],
    [
      'allowed/workspace already',
      { ok: true, kind: 'allowed', scope: 'workspace', already: true },
      '本工作空间已允许打开外部应用，无需再次申请。现在可以执行打开命令（如 open …）。',
    ],
    [
      'allowed/always 非 already',
      { ok: true, kind: 'allowed', scope: 'always', already: false },
      '用户已永久允许打开外部应用（可在 设置 › 安全沙箱 关闭）。现在可以执行打开命令。',
    ],
    [
      'allowed/always already',
      { ok: true, kind: 'allowed', scope: 'always', already: true },
      '已永久允许打开外部应用（可在 设置 › 安全沙箱 关闭），无需再次申请。现在可以执行打开命令。',
    ],
    [
      'not-applicable',
      { ok: true, kind: 'not-applicable' },
      '当前平台不需要申请：沙箱不限制打开外部应用。',
    ],
    [
      'denied',
      { ok: false, reason: 'denied', message: '用户拒绝了这次申请。' },
      '用户拒绝了这次申请。不要重复申请；告诉用户没能打开，并说明可以在 设置 › 安全沙箱 里开启，或在对话里明确同意后再试一次。',
    ],
    [
      'timeout',
      { ok: false, reason: 'timeout', message: '主进程给的超时文案' },
      '申请 10 分钟内未处置，已按拒绝处理。',
    ],
    [
      'no-window',
      { ok: false, reason: 'no-window', message: '主进程给的无窗口文案' },
      '当前没有可用的应用窗口，无法向用户申请，已按拒绝处理。',
    ],
    [
      'superseded',
      { ok: false, reason: 'superseded', message: '主进程给的取代文案' },
      '这次申请已被同一会话的新申请取代，按拒绝处理。',
    ],
    [
      'readonly',
      { ok: false, reason: 'readonly', message: '主进程给的只读文案' },
      '当前会话是只读的委派会话，不能申请打开外部应用。',
    ],
    [
      'session-gone',
      { ok: false, reason: 'session-gone', message: '主进程给的会话已不存在文案' },
      '会话已不存在，无法记录「本会话允许」，已按拒绝处理。',
    ],
    [
      'runtime-exit 原样返回 message',
      { ok: false, reason: 'runtime-exit', message: '请求方运行时已退出，申请已取消，按拒绝处理。' },
      '请求方运行时已退出，申请已取消，按拒绝处理。',
    ],
    [
      'bad-request 原样返回 message',
      { ok: false, reason: 'bad-request', message: '请求编号重复。' },
      '请求编号重复。',
    ],
  ])('%s 映射到对应文本', async (_label, outcome, expected) => {
    setPlatform('darwin');
    const { text } = await runWithOutcome(outcome);
    expect(text).toBe(expected);
  });

  it('工具描述含四粒度（拒绝 / 只这一次 / 本会话 / 本工作空间 / 永久与一次消耗说明）', () => {
    expect(TOOL_DESCRIPTION).toContain('拒绝 / 只这一次 / 本会话 / 本工作空间 / 永久');
    expect(TOOL_DESCRIPTION).toContain('用不用都会消耗');
  });

  it('handles(request_open_external) 为 true，其它为 false', () => {
    const tools = new OpenExternalTools();
    expect(tools.handles('request_open_external')).toBe(true);
    expect(tools.handles('bash')).toBe(false);
    expect(tools.handles('')).toBe(false);
  });

  it('ctx.abortSignal 触发 → 以 AbortError 拒绝（透传到底层桥）', async () => {
    setPlatform('darwin');
    installSendMock();
    const ac = new AbortController();
    const tools = new OpenExternalTools();
    const p = tools.execute(
      REQUEST_OPEN_EXTERNAL_TOOL_NAME,
      { target: '打开 Safari' },
      makeCtx('ssn-abort', ac.signal),
    );
    ac.abort();
    const err = await p.catch((e: unknown) => e);
    expect((err as Error).name).toBe('AbortError');
    expect(__pendingOpenExternalCountForTest()).toBe(0);
  });
});
