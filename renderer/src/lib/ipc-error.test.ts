// renderer/src/lib/ipc-error.test.ts
// ipcErrorMessage / normalizeIpcError 回归锁：剥离 Electron IPC rejection 的
// Error 包装文案。真机发现（qa-reports/2026-10-11-file-area-real-acceptance D1）：
// alert 出现三层前缀——renderer 前缀 + "Error invoking remote method '<channel>': Error: "
// + 主进程原始中文消息。2026-10-12 D11 起归一收敛到 ipc client 代理层
// （normalizeIpcError），本文件锁两个入口的剥离语义。
import { describe, it, expect } from 'vitest';
import { ipcErrorMessage, normalizeIpcError } from './ipc-error';

describe('ipcErrorMessage', () => {
  it('剥离标准双层包装（含嵌套 Error: 前缀）——真机 D1 形态', () => {
    const e = new Error(
      "Error invoking remote method 'file:openWithDefaultApp': Error: 外部应用打开失败: Failed to open path",
    );
    expect(ipcErrorMessage(e)).toBe('外部应用打开失败: Failed to open path');
  });

  it('剥离无嵌套 Error: 前缀的形态（部分 Electron 版本/错误类型）', () => {
    const e = new Error("Error invoking remote method 'file:revealInFolder': 路径越界: ../x 不在 workspace 内");
    expect(ipcErrorMessage(e)).toBe('路径越界: ../x 不在 workspace 内');
  });

  it('非 IPC 包装的 message 原样返回（本地错误/裸 throw）', () => {
    expect(ipcErrorMessage(new Error('boom'))).toBe('boom');
    expect(ipcErrorMessage(new Error('Error invoking something else'))).toBe(
      'Error invoking something else',
    );
  });

  it('非 Error 输入走 String()（防御 IPC 边界的任意 rejection 值）', () => {
    expect(ipcErrorMessage('plain string')).toBe('plain string');
    expect(ipcErrorMessage(undefined)).toBe('undefined');
  });

  it('通道名含特殊字符也能匹配（惰性通配，不吞正文）', () => {
    const e = new Error("Error invoking remote method 'a:b-c:d': Error: 中文消息正文");
    expect(ipcErrorMessage(e)).toBe('中文消息正文');
  });
});

describe('类名前缀归一（2026-12-02 验收 D1：OAuthFailure）', () => {
  it('IPC 包装内的自定义错误类前缀也剥净（OAuthFailure）', () => {
    const e = new Error(
      "Error invoking remote method 'mcp:authorize': OAuthFailure: 授权服务器不认可这个客户端，请检查 Client ID 与回调地址",
    );
    expect(ipcErrorMessage(e)).toBe('授权服务器不认可这个客户端，请检查 Client ID 与回调地址');
  });

  it('裸 Error: 前缀剥掉，正文原样保留', () => {
    expect(ipcErrorMessage(new Error('Error: x'))).toBe('x');
    expect(ipcErrorMessage(new Error('Error: 外部应用打开失败: Failed to open path'))).toBe(
      '外部应用打开失败: Failed to open path',
    );
  });

  it('非 Error / Failure 结尾的前缀不剥（冒号不是类名分隔符）', () => {
    expect(ipcErrorMessage(new Error('Timeout: 5000ms'))).toBe('Timeout: 5000ms');
    expect(ipcErrorMessage(new Error('OAuth: 需要授权'))).toBe('OAuth: 需要授权');
  });

  it('正文里含 : 不被改坏（无前缀时原样）', () => {
    expect(ipcErrorMessage(new Error('回调失败：timeout'))).toBe('回调失败：timeout');
    expect(ipcErrorMessage(new Error('回调失败: timeout'))).toBe('回调失败: timeout');
  });

  it('剥完为空时回退原文（只由前缀组成的消息不被显示成空白）', () => {
    // 理论窗口：消息就是前缀本身，剥净后成空串——显示成空白比留前缀更糟
    expect(ipcErrorMessage(new Error('Error: '))).toBe('Error: ');
    expect(ipcErrorMessage(new Error("Error invoking remote method 'mcp:start': Error: "))).toBe(
      "Error invoking remote method 'mcp:start': Error: ",
    );
    // normalizeIpcError 同口径：剥空不改 message（保留原样）
    const e = new Error('Error: ');
    expect(normalizeIpcError(e)).toBe(e);
    expect(e.message).toBe('Error: ');
  });

  it('normalizeIpcError 同样剥自定义错误类前缀，且返回同一实例', () => {
    const e = new Error("Error invoking remote method 'mcp:authorize': OAuthFailure: 元数据发现失败");
    expect(normalizeIpcError(e)).toBe(e);
    expect(e.message).toBe('元数据发现失败');
  });
});

describe('normalizeIpcError（D11：client 代理层归一）', () => {
  it('命中包装前缀 → 原地剥净 message，且返回同一 Error 实例（身份与栈保留）', () => {
    const e = new Error(
      "Error invoking remote method 'provider:list': Error: 供应商不可达",
    );
    const out = normalizeIpcError(e);
    expect(out).toBe(e);
    expect(e.message).toBe('供应商不可达');
  });

  it('非 IPC 包装的 Error → message 原样（不误伤）', () => {
    const e = new Error('boom');
    expect(normalizeIpcError(e)).toBe(e);
    expect(e.message).toBe('boom');
  });

  it('非 Error 输入原样返回（不吞不包——消费方语义不变）', () => {
    expect(normalizeIpcError('plain string')).toBe('plain string');
    expect(normalizeIpcError(undefined)).toBe(undefined);
    expect(normalizeIpcError(null)).toBe(null);
  });
});
