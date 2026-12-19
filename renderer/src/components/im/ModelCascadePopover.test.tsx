// renderer/src/components/im/ModelCascadePopover.test.tsx
//
// 两级联动的模型选择浮层（spec 2026-12-15-member-session-model-override-design §9.4，定值 §10）：
//   1. 经 portal 挂到 document.body；锚在被点的控件上——align="left" 左缘对齐（头部芯片），
//      align="right" 右缘对齐、整体向左展开（成员行贴近窗口右缘）；视口放不下时上翻
//   2. 两级联动：刚打开右栏默认展开当前生效模型所在的供应商、当前模型带勾；划过约 100ms 切换；
//      点击供应商立即切换（不被延迟吞掉）；斜着移向右栏不来回闪；离开约 150ms「关闭」
//   3. 数据：只列已启用的对话模型；一次打开内同一供应商只拉一次；listModels 失败与空输入各有专项
//   4. 多模态标记取 effectiveVision；键盘 ↑↓ → Enter Esc；恢复默认置灰
//   5. 定值契约：§10 逐项落到类名（jsdom 算不了布局，锁的是类名与图标尺寸）
//
// Mock 策略（momo-test-rules）：只 mock IPC 边界（window.api.provider），供应商 store 与
// filterChatModels 走真实实现；ProviderModel / ModelProvider 字段全量对齐真实契约。
// 定位：给锚元素装固定的 getBoundingClientRect，经真实的 window resize 监听重算后读行内样式。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useRef, useState } from 'react';
import type { ModelProvider, ProviderModel } from '../../ipc/types';
import { useProviderStore } from '../../stores/provider.store';
import {
  ModelCascadePopover,
  computeCascadePosition,
  HOVER_SWITCH_MS,
  HOVER_CLOSE_MS,
  type ModelCascadePopoverProps,
} from './ModelCascadePopover';

const listProviders = vi.fn();
const listModels = vi.fn();

function mkProvider(id: string, name: string): ModelProvider {
  return {
    id,
    name,
    baseUrl: `https://${id}.example.com`,
    defaultModel: null,
    isDefault: false,
    createdAt: '',
    platform: 'openai',
    presetKey: null,
    maxConcurrency: null,
  };
}

/** 构造全量字段 ProviderModel（契约对齐）；新字段取「未配置」真实值 */
function pm(
  providerId: string,
  modelId: string,
  enabled = true,
  extra: Partial<ProviderModel> = {},
): ProviderModel {
  return {
    providerId,
    modelId,
    enabled,
    addedAt: 0,
    contextWindow: null,
    thinkingJson: null,
    reasoning: { kind: 'none' },
    effectiveWindow: null,
    vision: false,
    kind: 'chat',
    kindOverride: null,
    effectiveVision: false,
    ...extra,
  };
}

const PROVIDERS: ModelProvider[] = [
  mkProvider('p-glm', '智谱 GLM'),
  mkProvider('p-ds', 'DeepSeek'),
  mkProvider('p-oai', 'OpenAI'),
  mkProvider('p-ant', 'Anthropic'),
  mkProvider('p-err', '坏供应商'),
];

const MODELS: Record<string, ProviderModel[]> = {
  'p-glm': [
    pm('p-glm', 'glm-5.3', true, { effectiveVision: true }),
    pm('p-glm', 'glm-4.7', true, { effectiveVision: true }),
    pm('p-glm', 'glm-4.5-air'),
  ],
  'p-ds': [pm('p-ds', 'deepseek-v4-pro', true, { effectiveVision: true }), pm('p-ds', 'deepseek-chat')],
  'p-oai': [
    pm('p-oai', 'gpt-5.2', true, { effectiveVision: true }),
    pm('p-oai', 'gpt-5-mini', true, { effectiveVision: true }),
    // 已停用 / 非对话用途：不列
    pm('p-oai', 'gpt-disabled', false),
    pm('p-oai', 'text-embedding-3-large', true, { kind: 'embedding' }),
  ],
  // 全部停用 → 没有已启用的对话模型
  'p-ant': [pm('p-ant', 'claude-sonnet-5', false)],
};

/** 当前生效模型：智谱 GLM 的 glm-4.7 */
const CURRENT = { providerId: 'p-glm', modelName: 'glm-4.7' };
const RESET_LABEL = '恢复默认（跟随配置 glm-4.7）';

const anchors: HTMLElement[] = [];

beforeEach(() => {
  listProviders.mockReset().mockResolvedValue(PROVIDERS);
  listModels.mockReset().mockImplementation(async (id: string) => {
    if (id === 'p-err') throw new Error('HTTP 500');
    return MODELS[id] ?? [];
  });
  (globalThis.window as unknown as { api: unknown }).api = {
    provider: { list: listProviders, listModels },
  };
  useProviderStore.setState({ providers: [], loading: false });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const a of anchors.splice(0)) a.remove();
});

function renderPopover(props: Partial<ModelCascadePopoverProps> = {}) {
  const anchor = document.createElement('button');
  document.body.appendChild(anchor);
  anchors.push(anchor);
  const onSelect = vi.fn();
  const onReset = vi.fn();
  const onClose = vi.fn();
  const utils = render(
    <ModelCascadePopover
      anchorEl={anchor}
      align="left"
      current={CURRENT}
      resetLabel={RESET_LABEL}
      resetDisabled={false}
      onSelect={onSelect}
      onReset={onReset}
      onClose={onClose}
      {...props}
    />,
  );
  return { anchor, onSelect, onReset, onClose, ...utils };
}

/** 等到右栏出现指定模型（模型列表经 IPC 异步落地；须在装假定时器之前调用） */
async function settled(): Promise<void> {
  await screen.findByTestId('model-option-glm-4.7');
}

/** 假定时器下推进 n 毫秒并把期间的异步加载（模型列表落地）冲完 */
async function tick(n: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(n);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
}

const popover = (): HTMLElement => screen.getByTestId('model-cascade-popover');
const providerRow = (id: string): HTMLElement => screen.getByTestId(`model-provider-${id}`);
const modelRow = (id: string): HTMLElement => screen.getByTestId(`model-option-${id}`);
const panes = (): HTMLElement => screen.getByTestId('model-cascade-panes');
const modelList = (): HTMLElement => screen.getByRole('listbox', { name: '模型' });

/** 类名按空白拆开后排序（与书写顺序无关） */
function classes(className: string | undefined): string[] {
  return (className ?? '').split(/\s+/).filter((c) => c !== '').sort();
}

/** el 的类名包含 expected 的每一个类（允许 el 另有别的类） */
function expectClasses(el: Element, expected: string): void {
  const own = new Set(classes(el.getAttribute('class') ?? undefined));
  for (const c of classes(expected)) {
    expect(own.has(c), `类名缺「${c}」（实际：${el.getAttribute('class')}）`).toBe(true);
  }
}

/** 鼠标离开 row、进入两级区域之内的另一处 into（不离开两级区域）——React 的 enter/leave 按 relatedTarget 算公共祖先 */
function leaveRowInto(row: HTMLElement, into: HTMLElement): void {
  fireEvent.mouseOut(row, { relatedTarget: into });
}

interface MockRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/** 给指定元素装一个固定的 getBoundingClientRect（其余元素回零尺寸） */
function mockRect(el: Element, rect: MockRect): void {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const base = { x: 0, y: 0, top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, toJSON: () => ({}) };
    return (this === el ? { ...base, ...rect } : base) as unknown as DOMRect;
  });
}

/** 触发一次 window resize（浮层在 resize 时重定位） */
function resize(): void {
  act(() => {
    window.dispatchEvent(new Event('resize'));
  });
}

async function expectShownProvider(id: string): Promise<void> {
  await waitFor(() => {
    expect(providerRow(id)).toHaveAttribute('aria-selected', 'true');
  });
}

// ═══════════ 1. 挂载与定位 ═══════════
describe('ModelCascadePopover · 挂载与定位', () => {
  it('经 portal 挂到 document.body（不在渲染容器里），带一层透明遮罩', async () => {
    const { container } = renderPopover();
    await settled();
    expect(container).not.toContainElement(popover());
    expect(document.body).toContainElement(popover());
    expectClasses(screen.getByTestId('model-cascade-backdrop'), 'fixed inset-0 z-40');
  });

  it('align="left"（头部）：浮层左缘对齐锚、顶部 = 锚底 + 4px（top-full mt-1 left-0）', async () => {
    const { anchor } = renderPopover();
    await settled();
    mockRect(anchor, { top: 40, bottom: 64, left: 120, right: 420 });
    resize(); // 经真实的 window 监听重定位（mount 时的布局效应走同一条 computeCascadePosition）
    expect(popover().style.left).toBe('120px');
    expect(popover().style.top).toBe('68px');
  });

  it('align="right"（成员行）：右缘对齐锚、整体向左展开（top-full mt-1 right-0）', async () => {
    const { anchor } = renderPopover({ align: 'right' });
    await settled();
    mockRect(anchor, { top: 100, bottom: 120, left: 700, right: 900 });
    resize();
    // 900 − 352 = 548
    expect(popover().style.left).toBe('548px');
    expect(popover().style.top).toBe('124px');
    expect(popover()).toHaveAttribute('data-align', 'right');
  });

  it('computeCascadePosition：左右都钳在视口内；下方放不下 → 上翻到锚的上方；上下都放不下 → 贴视口底', () => {
    // 右缘对齐 390（视口 400 宽）：left = 390 − 352 = 38，在 [8, 40] 内不动；下方放得下
    expect(computeCascadePosition({ top: 10, bottom: 30, left: 200, right: 390 }, 'right', 100, 400, 600)).toEqual({
      left: 38,
      top: 34,
    });
    // 右缘对齐贴到视口右缘：left = 48 > 400 − 352 − 8 = 40 → 钳到 40
    expect(computeCascadePosition({ top: 10, bottom: 30, left: 300, right: 400 }, 'right', 100, 400, 600).left).toBe(
      40,
    );
    // 左缘对齐伸出视口右侧 → 同样钳回
    expect(computeCascadePosition({ top: 10, bottom: 30, left: 390, right: 395 }, 'left', 100, 400, 600).left).toBe(
      40,
    );
    // 下方只剩 600 − 8 − 524 = 68 < 300 高 → 上翻：top = 锚顶 500 − 4 − 300 = 196
    expect(
      computeCascadePosition({ top: 500, bottom: 520, left: 10, right: 20 }, 'left', 300, 1000, 600),
    ).toEqual({ left: 10, top: 196 });
    // 上下都放不下（锚很靠上、面板比剩余空间高）→ 贴视口底：600 − 8 − 560 = 32
    expect(computeCascadePosition({ top: 30, bottom: 50, left: 10, right: 20 }, 'left', 560, 1000, 600).top).toBe(
      32,
    );
    // 下方放得下 → 不上翻
    expect(computeCascadePosition({ top: 500, bottom: 520, left: 10, right: 20 }, 'left', 60, 1000, 600).top).toBe(
      524,
    );
  });

  it('点遮罩 → onClose', async () => {
    const { onClose } = renderPopover();
    await settled();
    fireEvent.click(screen.getByTestId('model-cascade-backdrop'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('打开即把焦点移进浮层（键盘可直接用）', async () => {
    renderPopover();
    await settled();
    expect(document.activeElement).toBe(popover());
  });
});

// ═══════════ 2. 两级联动 ═══════════
describe('ModelCascadePopover · 两级联动', () => {
  it('默认展开当前供应商：current 属于「智谱 GLM」→ 右栏是它的模型、当前模型带勾、该供应商行高亮', async () => {
    renderPopover();
    await settled();
    expect(providerRow('p-glm')).toHaveAttribute('aria-selected', 'true');
    expect(providerRow('p-oai')).toHaveAttribute('aria-selected', 'false');
    expect(within(modelList()).getAllByRole('option')).toHaveLength(3);
    const current = modelRow('glm-4.7');
    expect(current).toHaveAttribute('aria-selected', 'true');
    expect(current.querySelector('svg.lucide-check')).toBeInTheDocument();
    const other = modelRow('glm-5.3');
    expect(other).toHaveAttribute('aria-selected', 'false');
    expect(other.querySelector('svg.lucide-check')).toBeNull();
  });

  it('只列已启用的对话模型（复用 filterChatModels）：停用的与 embedding 不出现在右栏', async () => {
    renderPopover();
    await settled();
    fireEvent.click(providerRow('p-oai'));
    await screen.findByTestId('model-option-gpt-5.2');
    expect(screen.getByTestId('model-option-gpt-5-mini')).toBeInTheDocument();
    expect(screen.queryByTestId('model-option-gpt-disabled')).not.toBeInTheDocument();
    expect(screen.queryByTestId('model-option-text-embedding-3-large')).not.toBeInTheDocument();
  });

  it('划过约 100ms 切换：鼠标进入「OpenAI」行，99ms 时右栏不变，100ms 到点换成 OpenAI 的模型', async () => {
    expect(HOVER_SWITCH_MS).toBe(100);
    renderPopover();
    await settled();
    vi.useFakeTimers();
    try {
      fireEvent.mouseEnter(providerRow('p-oai'));
      act(() => vi.advanceTimersByTime(99));
      expect(modelRow('glm-4.7')).toBeInTheDocument();
      expect(screen.queryByTestId('model-option-gpt-5.2')).not.toBeInTheDocument();
      await tick(1);
      expect(modelRow('gpt-5.2')).toBeInTheDocument();
      expect(screen.queryByTestId('model-option-glm-4.7')).not.toBeInTheDocument();
      expect(providerRow('p-oai')).toHaveAttribute('aria-selected', 'true');
      expect(providerRow('p-glm')).toHaveAttribute('aria-selected', 'false');
    } finally {
      vi.useRealTimers();
    }
  });

  it('点击供应商立即切换：延迟未到就点击 → 右栏立刻按 OpenAI 渲染（不被延迟吞掉）', async () => {
    renderPopover();
    await settled();
    vi.useFakeTimers();
    try {
      const oai = providerRow('p-oai');
      fireEvent.mouseEnter(oai);
      act(() => vi.advanceTimersByTime(30));
      fireEvent.click(oai);
      // 点击当场：右栏已换成 OpenAI（它的列表还没落地，旧供应商的模型不能再出现在右栏——防点错）
      expect(screen.queryByTestId('model-option-glm-4.7')).not.toBeInTheDocument();
      await tick(0);
      expect(modelRow('gpt-5.2')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('斜着移向右栏不来回闪：在一行上停留不到 100ms 就离开（移进右栏）→ 不切换', async () => {
    renderPopover();
    await settled();
    vi.useFakeTimers();
    try {
      const oai = providerRow('p-oai');
      fireEvent.mouseEnter(oai);
      act(() => vi.advanceTimersByTime(40));
      leaveRowInto(oai, modelList());
      await tick(500);
      expect(modelRow('glm-4.7')).toBeInTheDocument();
      expect(screen.queryByTestId('model-option-gpt-5.2')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('离开约 150ms 关闭：切到 OpenAI 后鼠标离开两级区域，149ms 时仍是 OpenAI，150ms 到点回到当前模型所在的供应商', async () => {
    expect(HOVER_CLOSE_MS).toBe(150);
    renderPopover();
    await settled();
    vi.useFakeTimers();
    try {
      fireEvent.mouseEnter(providerRow('p-oai'));
      await tick(100);
      expect(modelRow('gpt-5.2')).toBeInTheDocument();

      fireEvent.mouseLeave(panes());
      act(() => vi.advanceTimersByTime(149));
      expect(modelRow('gpt-5.2')).toBeInTheDocument();
      act(() => vi.advanceTimersByTime(1));
      expect(modelRow('glm-4.7')).toBeInTheDocument();
      expect(screen.queryByTestId('model-option-gpt-5.2')).not.toBeInTheDocument();
      expect(providerRow('p-glm')).toHaveAttribute('aria-selected', 'true');
    } finally {
      vi.useRealTimers();
    }
  });

  it('离开不到 150ms 就回到两级区域（斜着移进右栏）→ 取消关闭，右栏保持', async () => {
    renderPopover();
    await settled();
    vi.useFakeTimers();
    try {
      fireEvent.mouseEnter(providerRow('p-oai'));
      await tick(100);
      fireEvent.mouseLeave(panes());
      act(() => vi.advanceTimersByTime(100));
      fireEvent.mouseEnter(panes());
      await tick(500);
      expect(modelRow('gpt-5.2')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('从供应商行移进右栏不算「离开」：切到 OpenAI 后停在该行 100ms 以上再移进右栏，等过 150ms 右栏仍是 OpenAI', async () => {
    renderPopover();
    await settled();
    vi.useFakeTimers();
    try {
      const oai = providerRow('p-oai');
      fireEvent.mouseEnter(oai);
      await tick(120);
      expect(modelRow('gpt-5.2')).toBeInTheDocument();
      leaveRowInto(oai, modelList());
      await tick(500);
      expect(modelRow('gpt-5.2')).toBeInTheDocument();
      expect(providerRow('p-oai')).toHaveAttribute('aria-selected', 'true');
    } finally {
      vi.useRealTimers();
    }
  });

  it('同一供应商的模型列表在一次打开内只拉一次（缓存）', async () => {
    renderPopover();
    await settled();
    fireEvent.click(providerRow('p-oai'));
    await screen.findByTestId('model-option-gpt-5.2');
    fireEvent.click(providerRow('p-glm'));
    await screen.findByTestId('model-option-glm-4.7');
    fireEvent.click(providerRow('p-oai'));
    await screen.findByTestId('model-option-gpt-5.2');
    expect(listModels.mock.calls.filter((c) => c[0] === 'p-glm')).toHaveLength(1);
    expect(listModels.mock.calls.filter((c) => c[0] === 'p-oai')).toHaveLength(1);
  });

  it('空态（Review Focus 3）：供应商没有已启用的对话模型 → 右栏显示「该供应商暂无可用的对话模型」，不是空白', async () => {
    renderPopover();
    await settled();
    fireEvent.click(providerRow('p-ant'));
    expect(await screen.findByText('该供应商暂无可用的对话模型')).toBeInTheDocument();
  });

  it('listModels 失败 → 右栏显示错误（主进程原话）；不缓存，重新划过会重试', async () => {
    renderPopover();
    await settled();
    fireEvent.click(providerRow('p-err'));
    expect(await screen.findByRole('alert')).toHaveTextContent('加载模型列表失败：HTTP 500');
    // 换走再换回 → 重新拉
    fireEvent.click(providerRow('p-glm'));
    await screen.findByTestId('model-option-glm-4.7');
    fireEvent.click(providerRow('p-err'));
    await screen.findByRole('alert');
    expect(listModels.mock.calls.filter((c) => c[0] === 'p-err')).toHaveLength(2);
  });

  it('空输入：没有任何供应商 → 左栏「暂无模型供应商」', async () => {
    listProviders.mockResolvedValue([]);
    renderPopover();
    expect(await screen.findByText('暂无模型供应商')).toBeInTheDocument();
  });

  it('错误路径：供应商列表拉取失败 → 左栏报「供应商列表加载失败」', async () => {
    listProviders.mockRejectedValue(new Error('IPC 断开'));
    renderPopover();
    expect(await screen.findByText('供应商列表加载失败')).toBeInTheDocument();
  });

  it('current 为 null（成员未配置模型）→ 默认展开第一个供应商，没有带勾的行', async () => {
    renderPopover({ current: null });
    await settled();
    expect(providerRow('p-glm')).toHaveAttribute('aria-selected', 'true');
    expect(popover().querySelector('svg.lucide-check')).toBeNull();
  });

  it('current 不在列表第一个供应商上：打开时右栏展开它的供应商（不是机械取第一个）、它带勾；键盘 ↓ / ↑ 从它出发', async () => {
    renderPopover({ current: { providerId: 'p-oai', modelName: 'gpt-5.2' } });
    await screen.findByTestId('model-option-gpt-5.2');
    expect(providerRow('p-oai')).toHaveAttribute('aria-selected', 'true');
    expect(providerRow('p-glm')).toHaveAttribute('aria-selected', 'false');
    expect(modelRow('gpt-5.2').querySelector('svg.lucide-check')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    await expectShownProvider('p-ant');
    fireEvent.keyDown(window, { key: 'ArrowUp' });
    await expectShownProvider('p-oai');
  });

  it('current 的供应商不在列表里（已被删）→ 回落第一个供应商', async () => {
    renderPopover({ current: { providerId: 'p-gone', modelName: 'gone-1' } });
    await settled();
    expect(providerRow('p-glm')).toHaveAttribute('aria-selected', 'true');
    expect(popover().querySelector('svg.lucide-check')).toBeNull();
  });

  it('供应商 store 已有缓存时先渲染缓存，打开时仍无条件后台刷新一次', async () => {
    useProviderStore.setState({ providers: [mkProvider('p-old', '旧缓存')] });
    renderPopover();
    expect(screen.getByText('旧缓存')).toBeInTheDocument();
    await screen.findByText('智谱 GLM');
    expect(screen.queryByText('旧缓存')).not.toBeInTheDocument();
    expect(listProviders).toHaveBeenCalledTimes(1);
  });

  it('点模型行 → onSelect(该供应商 + 模型名) 并 onClose；点浮层空白处不关闭', async () => {
    const { onSelect, onClose } = renderPopover();
    await settled();
    fireEvent.click(popover());
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(modelRow('glm-4.5-air'));
    expect(onSelect).toHaveBeenCalledWith({ providerId: 'p-glm', modelName: 'glm-4.5-air' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

// ═══════════ 3. 多模态标记 ═══════════
describe('ModelCascadePopover · 多模态标记', () => {
  it('effectiveVision: true 的模型行有「多模态」文字与眼睛图标（Eye 12px、title="支持图片输入"）；false 的没有', async () => {
    renderPopover();
    await settled();
    const tag = within(modelRow('glm-4.7')).getByText('多模态');
    expect(tag).toHaveAttribute('title', '支持图片输入');
    const eye = tag.querySelector('svg.lucide-eye');
    expect(eye).toBeInTheDocument();
    expect(eye).toHaveAttribute('width', '12');
    expect(eye).toHaveAttribute('height', '12');

    const plain = modelRow('glm-4.5-air');
    expect(within(plain).queryByText('多模态')).toBeNull();
    expect(plain.querySelector('svg.lucide-eye')).toBeNull();
  });

  it('多模态标记取 effectiveVision（resolve 生效值），不取用户覆盖列 vision：覆盖列为 true、生效值为 false → 没有标记', async () => {
    listModels.mockImplementation(async (id: string) =>
      id === 'p-glm' ? [pm('p-glm', 'glm-4.7', true, { vision: true, effectiveVision: false })] : [],
    );
    renderPopover();
    await settled();
    expect(screen.queryByText('多模态')).toBeNull();
  });

  it('多模态标记取 effectiveVision：覆盖列为 false、生效值为 true → 有标记', async () => {
    listModels.mockImplementation(async (id: string) =>
      id === 'p-glm' ? [pm('p-glm', 'glm-4.7', true, { vision: false, effectiveVision: true })] : [],
    );
    renderPopover();
    await settled();
    expect(screen.getByText('多模态')).toBeInTheDocument();
  });
});

// ═══════════ 4. 键盘 ═══════════
describe('ModelCascadePopover · 键盘', () => {
  it('↓ 移到下一个供应商：右栏随之切换、焦点在该行', async () => {
    renderPopover();
    await settled();
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    const ds = providerRow('p-ds');
    expect(ds).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(ds);
    expect(await screen.findByTestId('model-option-deepseek-v4-pro')).toBeInTheDocument();
  });

  it('↑ 在第一个供应商上不动（不循环）；↓ 在最后一个上不动', async () => {
    renderPopover();
    await settled();
    fireEvent.keyDown(window, { key: 'ArrowUp' });
    expect(providerRow('p-glm')).toHaveAttribute('aria-selected', 'true');
    for (const id of ['p-ds', 'p-oai', 'p-ant', 'p-err']) {
      fireEvent.keyDown(window, { key: 'ArrowDown' });
      await expectShownProvider(id);
    }
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(providerRow('p-err')).toHaveAttribute('aria-selected', 'true');
  });

  it('→ 焦点进入右栏首个模型；Enter 触发 onSelect 并 onClose', async () => {
    const { onSelect, onClose } = renderPopover();
    await settled();
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    const first = modelRow('glm-5.3');
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith({ providerId: 'p-glm', modelName: 'glm-5.3' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('进入右栏后 ↓ / ↑ 在模型之间移动（到头不循环），Enter 选的是停住的那一个', async () => {
    const { onSelect } = renderPopover();
    await settled();
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(modelRow('glm-4.7'));
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(modelRow('glm-4.5-air'));
    fireEvent.keyDown(window, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(modelRow('glm-4.7'));
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith({ providerId: 'p-glm', modelName: 'glm-4.7' });
  });

  it('← 回到供应商栏（焦点在当前供应商行）；Enter 在供应商栏 = 进入模型列表首个', async () => {
    renderPopover();
    await settled();
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(modelRow('glm-5.3'));
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(providerRow('p-glm'));
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(document.activeElement).toBe(modelRow('glm-5.3'));
  });

  it('Esc → onClose', async () => {
    const { onClose, onSelect } = renderPopover();
    await settled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('键盘停在右栏某一行时鼠标划了别的供应商 → 键盘高亮清掉：回车是进入新列表的首个，不选同下标的行', async () => {
    const { onSelect } = renderPopover();
    await settled();
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    // 键盘停在 glm-4.7（下标 1；它是当前模型，底色是选中态，所以按真实焦点断言）
    expect(document.activeElement).toBe(modelRow('glm-4.7'));
    fireEvent.mouseEnter(providerRow('p-ds'));
    await screen.findByTestId('model-option-deepseek-chat');
    // 新列表里没有任何一行带键盘底色；此时回车 = 进入首个模型（下标 0），不是下标 1 的 deepseek-chat
    expect(modelRow('deepseek-v4-pro')).not.toHaveClass('bg-surface-2');
    expect(modelRow('deepseek-chat')).not.toHaveClass('bg-surface-2');
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onSelect).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(modelRow('deepseek-v4-pro'));
  });

  it('当前供应商没有可用模型时 → 不进入右栏（焦点留在供应商行），Enter 也不选', async () => {
    const { onSelect } = renderPopover();
    await settled();
    // 键盘走到「Anthropic」（全部模型停用）
    for (const id of ['p-ds', 'p-oai', 'p-ant']) {
      fireEvent.keyDown(window, { key: 'ArrowDown' });
      await expectShownProvider(id);
    }
    await screen.findByText('该供应商暂无可用的对话模型');
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(providerRow('p-ant'));
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onSelect).not.toHaveBeenCalled();
    // → 没有把键盘切进（空的）模型栏：之后的 ↓ 照常换供应商
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    await expectShownProvider('p-err');
    // 鼠标点过去的情形同理：→ 之后焦点仍在供应商栏、右栏没有模型行
    fireEvent.click(providerRow('p-ant'));
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(popover().querySelector('[aria-label="模型"] [role="option"]')).toBeNull();
    expect(popover()).toContainElement(document.activeElement as HTMLElement | null);
  });

  it('焦点在浮层之外的输入框上时不抢方向键', async () => {
    renderPopover();
    await settled();
    const outside = document.createElement('input');
    document.body.appendChild(outside);
    try {
      outside.focus();
      fireEvent.keyDown(window, { key: 'ArrowDown' });
      expect(providerRow('p-glm')).toHaveAttribute('aria-selected', 'true');
      expect(providerRow('p-ds')).toHaveAttribute('aria-selected', 'false');
    } finally {
      outside.remove();
    }
  });
});

// ═══════════ 5. 恢复默认 ═══════════
describe('ModelCascadePopover · 恢复默认', () => {
  it('resetDisabled 时置灰（disabled + text-disabled）：点击不触发 onReset', async () => {
    const { onReset, onClose } = renderPopover({ resetDisabled: true });
    await settled();
    const reset = screen.getByTestId('model-cascade-reset');
    expect(reset).toBeDisabled();
    expectClasses(reset, 'text-disabled');
    fireEvent.click(reset);
    expect(onReset).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('可点时 → onReset 并 onClose；文案取 resetLabel', async () => {
    const { onReset, onClose } = renderPopover({ resetDisabled: false });
    await settled();
    const reset = screen.getByTestId('model-cascade-reset');
    expect(reset).not.toBeDisabled();
    expect(reset).toHaveTextContent(RESET_LABEL);
    expectClasses(reset, 'text-secondary');
    fireEvent.click(reset);
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('不传 onReset → 不渲染恢复默认行', async () => {
    renderPopover({ onReset: undefined });
    await settled();
    expect(screen.queryByTestId('model-cascade-reset')).not.toBeInTheDocument();
  });
});

// ═══════════ 6. 定值契约（设计 §10）═══════════
describe('ModelCascadePopover · 定值契约（设计 §10，逐项落到类名）', () => {
  it('浮层：宽 352px；rounded-lg border border-subtle bg-surface-1 shadow-lg', async () => {
    renderPopover();
    await settled();
    expectClasses(popover(), 'fixed z-50 w-[352px] rounded-lg border border-subtle bg-surface-1 shadow-lg');
  });

  it('头部：px-3 pt-2 pb-0.5 text-xs text-tertiary，右侧「下一轮生效」11px', async () => {
    renderPopover();
    await settled();
    const header = screen.getByTestId('model-cascade-header');
    expectClasses(header, 'flex items-center justify-between gap-2 px-3 pt-2 pb-0.5 text-xs text-tertiary');
    expectClasses(within(header).getByText('下一轮生效'), 'text-[11px]');
    expect(within(header).getByText('本会话模型')).toBeInTheDocument();
  });

  it('左栏：宽 136px、border-r border-subtle；行 flex items-center gap-1 py-1 pl-3 pr-2 text-[13px] leading-5；划过的行 bg-surface-active；ChevronRight 12px 次要色', async () => {
    renderPopover();
    await settled();
    expectClasses(screen.getByRole('listbox', { name: '模型供应商' }), 'w-[136px] border-r border-subtle');
    const active = providerRow('p-glm');
    expectClasses(active, 'flex items-center gap-1 py-1 pl-3 pr-2 text-[13px] leading-5');
    expectClasses(active, 'bg-surface-active');
    expect(classes(providerRow('p-ds').getAttribute('class') ?? '')).not.toContain('bg-surface-active');
    const chevron = active.querySelector('svg.lucide-chevron-right');
    expect(chevron).toHaveAttribute('width', '12');
    expect(chevron).toHaveAttribute('height', '12');
    expectClasses(chevron as Element, 'shrink-0 text-tertiary');
  });

  it('右栏行：px-2.5 py-1 text-[13px] leading-5；未选中行带 hover:bg-surface-2；选中 bg-surface-active + Check 14px 强调色', async () => {
    renderPopover();
    await settled();
    expectClasses(modelRow('glm-5.3'), 'px-2.5 py-1 text-[13px] leading-5 hover:bg-surface-2');
    const selected = modelRow('glm-4.7');
    expectClasses(selected, 'bg-surface-active');
    const check = selected.querySelector('svg.lucide-check') as Element;
    expect(check).toHaveAttribute('width', '14');
    expect(check).toHaveAttribute('height', '14');
    expectClasses(check, 'shrink-0 text-accent-600 dark:text-accent-300');
  });

  it('多模态标记：Eye 12px +「多模态」11px，均为次要色，title="支持图片输入"；带标记的选中行对勾间距 8px，不带的靠右', async () => {
    const first = renderPopover();
    await settled();
    const tag = within(modelRow('glm-4.7')).getByText('多模态');
    expectClasses(tag, 'text-[11px] text-tertiary');
    expectClasses(tag.querySelector('svg.lucide-eye') as Element, 'shrink-0');
    // 夹具里 glm-4.7 的用户覆盖列 vision=false、生效值 effectiveVision=true——间距跟生效值走
    expectClasses(modelRow('glm-4.7').querySelector('svg.lucide-check') as Element, 'ml-2');
    first.unmount();

    // 选中的是不支持图片输入的模型：没有标记，对勾 ml-auto
    renderPopover({ current: { providerId: 'p-glm', modelName: 'glm-4.5-air' } });
    await screen.findByTestId('model-option-glm-4.5-air');
    expect(within(modelRow('glm-4.5-air')).queryByText('多模态')).toBeNull();
    expectClasses(modelRow('glm-4.5-air').querySelector('svg.lucide-check') as Element, 'ml-auto');
  });

  it('恢复默认行：RotateCcw 12px；在 border-t border-subtle 之下；置灰时 text-disabled、不置灰 text-secondary', async () => {
    const first = renderPopover({ resetDisabled: true });
    await settled();
    let reset = screen.getByTestId('model-cascade-reset');
    expectClasses(reset, 'text-disabled');
    const rotate = reset.querySelector('svg.lucide-rotate-ccw') as Element;
    expect(rotate).toHaveAttribute('width', '12');
    expect(rotate).toHaveAttribute('height', '12');
    expectClasses(reset.parentElement as Element, 'border-t border-subtle');
    first.unmount();

    renderPopover({ resetDisabled: false });
    await settled();
    reset = screen.getByTestId('model-cascade-reset');
    expectClasses(reset, 'text-secondary');
    expect(classes(reset.getAttribute('class') ?? '')).not.toContain('text-disabled');
  });

  it('图标全部 strokeWidth 1.75、shrink-0（svg 的 stroke-width 属性与类名）', async () => {
    renderPopover();
    await settled();
    const svgs = Array.from(popover().querySelectorAll('svg'));
    expect(svgs.length).toBeGreaterThan(0);
    for (const svg of svgs) {
      expect(svg.getAttribute('stroke-width'), svg.outerHTML.slice(0, 80)).toBe('1.75');
      expect(svg.getAttribute('class') ?? '', svg.outerHTML.slice(0, 80)).toContain('shrink-0');
    }
  });

  it('定值常量：划过 100ms 切换 / 150ms 关闭', () => {
    expect(HOVER_SWITCH_MS).toBe(100);
    expect(HOVER_CLOSE_MS).toBe(150);
  });
});

// ═══════════ 7. 可达性（评审跟进）：焦点归还、Esc 不再外传 ═══════════
describe('ModelCascadePopover · 可达性：关闭后焦点还给触发件；Esc 不再往更外层传', () => {
  /** 触发件 + 受控开关的浮层：锚就是触发件本身（生产里头部芯片 / 成员行的模型控件） */
  function Harness({ removeTriggerOnClose = false }: { removeTriggerOnClose?: boolean }) {
    const [open, setOpen] = useState(false);
    /** 打开过一次：removeTriggerOnClose 时，关闭之后触发件随之消失（模拟切走了会话） */
    const [opened, setOpened] = useState(false);
    const anchorRef = useRef<HTMLButtonElement>(null);
    const hideTrigger = removeTriggerOnClose && opened && !open;
    return (
      <>
        {!hideTrigger && (
          <button
            ref={anchorRef}
            type="button"
            data-testid="focus-trigger"
            onClick={() =>
              setOpen((v) => {
                const next = !v;
                if (next) setOpened(true);
                return next;
              })
            }
          >
            触发件
          </button>
        )}
        {open && anchorRef.current !== null && (
          <ModelCascadePopover
            anchorEl={anchorRef.current}
            align="left"
            current={CURRENT}
            resetLabel={RESET_LABEL}
            resetDisabled={false}
            onSelect={() => undefined}
            onReset={() => undefined}
            onClose={() => setOpen(false)}
          />
        )}
      </>
    );
  }

  /** 打开浮层：触发件先拿到焦点再被点开（与鼠标点按钮的真实顺序一致） */
  async function openFromTrigger(): Promise<HTMLElement> {
    const trigger = screen.getByTestId('focus-trigger');
    trigger.focus();
    fireEvent.click(trigger);
    await screen.findByTestId('model-option-glm-4.7');
    expect(document.activeElement).toBe(screen.getByTestId('model-cascade-popover'));
    return trigger;
  }

  it('Esc 关闭后焦点回到触发件', async () => {
    render(<Harness />);
    const trigger = await openFromTrigger();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('model-cascade-popover')).not.toBeInTheDocument());
    expect(document.activeElement).toBe(trigger);
  });

  it('选完模型关闭后焦点回到触发件', async () => {
    render(<Harness />);
    const trigger = await openFromTrigger();
    fireEvent.click(screen.getByTestId('model-option-glm-5.3'));
    await waitFor(() => expect(screen.queryByTestId('model-cascade-popover')).not.toBeInTheDocument());
    expect(document.activeElement).toBe(trigger);
  });

  it('点遮罩关闭后焦点回到触发件', async () => {
    render(<Harness />);
    const trigger = await openFromTrigger();
    fireEvent.click(screen.getByTestId('model-cascade-backdrop'));
    await waitFor(() => expect(screen.queryByTestId('model-cascade-popover')).not.toBeInTheDocument());
    expect(document.activeElement).toBe(trigger);
  });

  it('触发件在关闭前已经不在文档里（如切走了会话）→ 不抛错，焦点不乱还', async () => {
    render(<Harness removeTriggerOnClose />);
    await openFromTrigger();
    // 触发件随浮层关闭一并消失
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('model-cascade-popover')).not.toBeInTheDocument());
    expect(screen.queryByTestId('focus-trigger')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(document.body);
  });

  it('关闭时焦点还指着浮层里的元素（聚焦的元素刚被移除、浏览器还没把 activeElement 修正回 body 的那一拍）→ 照常还给触发件', async () => {
    render(<Harness />);
    const trigger = await openFromTrigger();
    const inside = popover();
    // jsdom 在聚焦元素被移除的同步段就把 activeElement 修正回 body，造不出那一拍——这里直接桩住读取
    Object.defineProperty(document, 'activeElement', { configurable: true, get: () => inside });
    try {
      fireEvent.keyDown(window, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByTestId('model-cascade-popover')).not.toBeInTheDocument());
    } finally {
      // 原 getter 在 Document.prototype 上：删掉这层自己的桩即恢复（trigger.focus() 写的是真实焦点，不受桩影响）
      Reflect.deleteProperty(document, 'activeElement');
    }
    expect(document.activeElement).toBe(trigger);
  });

  it('关闭前焦点已经去了浮层外的别处（如另一个输入框）→ 不抢回来，焦点留在那里', async () => {
    render(<Harness />);
    await openFromTrigger();
    const elsewhere = document.createElement('input');
    document.body.appendChild(elsewhere);
    try {
      elsewhere.focus();
      fireEvent.keyDown(window, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByTestId('model-cascade-popover')).not.toBeInTheDocument());
      // 改前：清理里无条件把焦点还给触发件——别的界面（如 ⌘N 打开的会话发起器搜索框）刚拿到的焦点被抢走
      expect(document.activeElement).toBe(elsewhere);
    } finally {
      elsewhere.remove();
    }
  });

  it('Esc：preventDefault + stopPropagation 都被调用（不再传给更外层的 Esc 监听器；同在 window 上的其它监听器不在本用例的保证之内）', async () => {
    render(<Harness />);
    await openFromTrigger();
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    const prevent = vi.spyOn(event, 'preventDefault');
    const stop = vi.spyOn(event, 'stopPropagation');
    act(() => {
      window.dispatchEvent(event);
    });
    expect(prevent).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByTestId('model-cascade-popover')).not.toBeInTheDocument());
  });

  it('输入法组字中的 Esc（isComposing）不关浮层', async () => {
    render(<Harness />);
    await openFromTrigger();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
    });
    expect(screen.getByTestId('model-cascade-popover')).toBeInTheDocument();
  });

  it('方向键同样 preventDefault（不滚动页面）', async () => {
    render(<Harness />);
    await openFromTrigger();
    const event = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
    act(() => {
      window.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
  });
});
