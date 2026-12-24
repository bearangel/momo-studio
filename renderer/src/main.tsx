// Monaco 配置必须在所有其他 import 之前执行：注入中文 NLS 数据 + 配置 worker + 指向本地包。
import './monaco-setup';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { useUiStore } from './stores/ui.store';
import { useSessionStore } from './stores/session.store';
import { useStreamStore } from './stores/stream.store';
import './styles/globals.css';
import '@fontsource-variable/inter';
import { installRendererErrorForwarding } from './lib/renderer-error-forwarding';

// 渲染层未捕获错误 / 未处理 Promise 拒绝 → console.error → 主进程
// renderer-diagnostics 的 console-message 监听 → main.log（DevTools 关了也在）。
installRendererErrorForwarding();

// 性能测量驱动钩（spec 2026-12-12 会话切回渲染性能 §3.4）：CDP 测量脚本经
// Runtime.evaluate 直取三个 store 引用，驱动视图切换 / 会话切换与测量前置态，
// 不靠坐标点击。与 session.store 的 __momoDebug（DevTools 诊断）同款 window
// 注册先例——纯赋值、随 app 一次执行、无渲染成本。三个 store 在此处汇合无环
// （ui.store 零内部 import；session.store 已 import stream.store）。
if (typeof window !== 'undefined') {
  (globalThis as unknown as Record<string, unknown>).__momoPerf = {
    ui: useUiStore,
    session: useSessionStore,
    stream: useStreamStore,
  };
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
