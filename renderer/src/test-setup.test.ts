import { describe, it, expect, vi } from 'vitest';

type ApiStub = { task: { resume: ReturnType<typeof vi.fn> }; hub: Record<string, unknown> };
const win = window as unknown as { api: ApiStub };

describe('window.api 测试桩', () => {
  it('安装后替换命名空间成员立刻报错（不再静默失效）', () => {
    win.api = { task: { resume: vi.fn() }, hub: {} };
    expect(() => { win.api.task.resume = vi.fn(); }).toThrow(TypeError);
  });

  it('vi.fn 成员的配置方法照常可用；整体重新赋值照常可用', () => {
    win.api = { task: { resume: vi.fn() }, hub: {} };
    expect(() => win.api.task.resume.mockResolvedValue({ ok: true })).not.toThrow();
    win.api = { task: { resume: vi.fn().mockResolvedValue(1) }, hub: {} };
    expect(win.api.task.resume).not.toThrow();
  });
});
