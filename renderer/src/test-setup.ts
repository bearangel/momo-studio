// renderer/src/test-setup.ts
//
// window.api 测试桩：存取器属性，赋值时把每个顶层命名空间对象 Object.freeze。
// 缘由：ipc（renderer/src/ipc/client.ts）是 Proxy，命名空间对象在组件首次访问时
// 经 wrapNamespace 按原始对象一次拷贝并缓存（namespaceCache）——测试里「安装
// window.api 之后再替换 mockApi.<命名空间>.<成员>」发生在拷贝之后，对组件不可见，
// 用例静默空转：2026-11-30 ResumeNotice 一个用例因此空转 11 天才被发现。
// 冻结后「安装后再替换成员」立刻抛 TypeError，这类写法在赋值那一刻就暴露。
//
// 保证范围：只覆盖经 `window.api = …` 安装的桩。不要整体替换 `globalThis.window`
// （`globalThis.window = { api }` / `Object.assign(globalThis, { window: … })`）——
// 那是裸对象上的数据属性，绕过本存取器，冻结保护失效（曾有 11 个测试文件这么写，
// 2026-12-01 已全部迁移）。
// 边界：freezeNamespaces 只在 `window.api =` 赋值时跑一次——安装之后经
// `window.api.<ns> = {…}` 整体替换进去的新命名空间对象不会被冻结（存取器只拦
// `api` 本身的赋值，拦不到其成员的二次赋值）。
//
// 安装后想改桩怎么办：① 在 `window.api = {…}` 赋值之前改成员——但只对本次新建的
// 对象成立：模块级 mockApi 若在 beforeEach 里反复改成员再重装，第二次起
// mockApi.<ns> 已被上次安装冻结，须每测新建桩对象、或改用 ② vi.fn 的 mock*
// 方法（mockResolvedValue 等改 mock 内部状态，不受冻结影响）。
// 附带效应：冻结使原始成员描述符变不可写，wrapNamespace 拷贝出的 ipc.<ns> 成员
// （保留原 writable）也随之不可写——「安装后经 ipc.<ns> 赋值替换」同样抛 TypeError。
// 只冻结顶层命名空间对象、不递归；vi.fn() 成员不受影响（mockResolvedValue 等
// 配置方法改的是 mock 内部状态，不是属性）。
import '@testing-library/jest-dom/vitest';
import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';

afterEach(() => {
  cleanup();
});

// jsdom 24 不提供 PointerEvent 构造函数：@testing-library/dom 的 fireEvent.pointer*
// 走 window.PointerEvent → window.Event 兜底，clientX/clientY/pointerId 等字段被
// 默默丢弃，组件依赖 e.clientX 的拖拽测试会拿到 undefined 产生 NaN。
// 用 MouseEvent 子类补一个最小 polyfill，仅承载 fireEvent 用得到的 clientX/Y/pointerId。
if (typeof window.PointerEvent === 'undefined') {
  class PointerEventPolyfill extends MouseEvent {
    public readonly pointerId: number;
    public readonly pointerType: string;
    public readonly isPrimary: boolean;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
      this.pointerType = init.pointerType ?? 'mouse';
      this.isPrimary = init.isPrimary ?? true;
    }
  }
  window.PointerEvent = PointerEventPolyfill as unknown as typeof PointerEvent;
}

// jsdom 不提供 ResizeObserver：被动 polyfill（observe/unobserve/disconnect no-op、
// 永不触发回调——需主动触发回调的测试自行覆写 globalThis.ResizeObserver，
// 见 BrowserSidebar.test.tsx）。MiddlePanel 经 BrowserSidebar 挂载后，任何
// 传递渲染 MiddlePanel 的测试都会走到 new ResizeObserver(...)。
if (typeof globalThis.ResizeObserver === 'undefined') {
  class ResizeObserverPolyfill {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  (globalThis as unknown as { ResizeObserver: typeof ResizeObserverPolyfill }).ResizeObserver =
    ResizeObserverPolyfill;
}

// window.api 测试桩：命名空间成员不可写（缘由见本文件头注释）。
type ApiLike = Record<string, unknown>;
let installedApi: unknown = undefined;
function freezeNamespaces(api: unknown): void {
  if (api === null || typeof api !== 'object') return;
  for (const value of Object.values(api as ApiLike)) {
    if (value !== null && typeof value === 'object') Object.freeze(value);
  }
}
// 守卫：vitest 恒跑在 jsdom 环境（vitest.config.ts environment: 'jsdom'），window
// 必存在；此判断仅为防御未来环境配置变化——非 DOM 环境跳过安装，不抛错。
if (typeof window !== 'undefined') {
  Object.defineProperty(window, 'api', {
    configurable: true,
    enumerable: true,
    get: () => installedApi,
    set: (next: unknown) => { freezeNamespaces(next); installedApi = next; },
  });
}
