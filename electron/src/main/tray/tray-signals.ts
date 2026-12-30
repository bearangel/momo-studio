// electron/src/main/tray/tray-signals.ts
//
// 信号汇总（spec 2026-12-29-system-tray §5.2）：订阅六路既有监听口，按规则过滤后
// 转发给托盘 notify。叶子消费者——只 import 各业务模块的监听口与任务仓库，不
// import electron，也不被任何业务模块反向引用（托盘域单向依赖）。
//
// 过滤规则（spec §5.2.1 / §5.2.2，逐字）：
//   #1 human:changed          仅 inserted；answered / expired 不通知
//   #2 task:runChanged        仅 failed / submitted，且 origin ≠ dispatch；
//                             sessionId 取执行会话，退而取来源会话，都没有给 null
//   #3 扩权确认卡弹出          恒通知（载荷里没有会话 id → null）
//   #4 打开外部应用申请卡弹出  恒通知，透传载荷里的 sessionId
//   #5 browser:notice         仅 trust-request / agent-waiting-release；
//                             crash-reloaded 等不通知
//   #6 会话安静边沿            任何 kind 都通知
import type { AttentionInfo } from './tray-types';
import { addHumanChangedListener, addTaskRunChangedListener } from '../task/lifecycle-runs';
import { addAgentOpConfirmListener } from '../agent/agent-op-confirm';
import { addOpenExternalRequestListener } from '../sandbox/open-external';
import { addBrowserNoticeListener } from '../browser/ipc';
import { addSessionQuietListener } from '../agent/router-service';
import { getTask } from '../storage/tasks/repo';

export function connectTraySignals(notify: (info: AttentionInfo) => void): () => void {
  const offs = [
    // #1 human:changed——新的人工请求（inserted）点亮；已答复 / 已过期不通知
    addHumanChangedListener((e) => {
      if (e.kind !== 'inserted') return;
      notify({ source: 'human-request', sessionId: e.sessionId });
    }),
    // #2 task:runChanged——failed / submitted 点亮；派发链簿记行（origin=dispatch）
    //    不通知（链的结局由队长汇总卡 / 失败回执呈现）。会话 id 取执行会话，
    //    没有再看来源会话，都拿不到给 null。
    addTaskRunChangedListener((e) => {
      if (e.status !== 'failed' && e.status !== 'submitted') return;
      const task = getTask(e.taskId);
      if (task?.origin === 'dispatch') return;
      notify({
        source: 'run-status',
        sessionId: task?.executionSessionId ?? task?.sourceSessionId ?? null,
      });
    }),
    // #3 扩权确认卡弹出（登记进 pending 之后发射；载荷里没有会话 id）
    addAgentOpConfirmListener(() => {
      notify({ source: 'agent-op-confirm', sessionId: null });
    }),
    // #4 打开外部应用申请卡弹出（登记在途之后发射；透传载荷里的会话归属）
    addOpenExternalRequestListener((info) => {
      notify({ source: 'open-external', sessionId: info.sessionId });
    }),
    // #5 浏览器通知——只挑信任卡与「等待释放」两类；crash-reloaded 等不通知
    addBrowserNoticeListener((notice) => {
      if (notice.kind !== 'trust-request' && notice.kind !== 'agent-waiting-release') return;
      notify({ source: 'browser-notice', sessionId: null });
    }),
    // #6 会话安静边沿——任何 kind（done / budget_exhausted / forced）都通知
    addSessionQuietListener((e) => {
      notify({ source: 'session-quiet', sessionId: e.sessionId });
    }),
  ];
  // 断开：退订全部六路（托盘销毁 / 重建时调用）
  return () => {
    for (const off of offs) off();
  };
}
