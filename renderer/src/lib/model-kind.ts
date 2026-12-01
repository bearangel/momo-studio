// renderer/src/lib/model-kind.ts
//
// 模型用途（kind）过滤的公共小工具——agent 表单选择器（ProviderModelPicker）与
// 引导页供应商步（ProviderStep）共用，避免两处各写一份判定而漂移。
// 裁定口径（spec 2026-12-01 §7.2）：对话场景只列 kind === 'chat'；
// kind 为 null / undefined（远端未标注、预置缺省）按 chat 处理——与主进程
// resolve 链「不确定即 chat」一致；vision 不参与排除（只影响可用性，不排除选择）。
import type { ModelKind, ProviderModel } from '../ipc/types';

/** kind 是否可用于对话（null / undefined = 未标注，按 chat 处理） */
export function isChatKind(kind: ModelKind | null | undefined): boolean {
  return kind === undefined || kind === null || kind === 'chat';
}

/** 从供应商模型行中筛出可对话行（保持入参顺序；enabled 过滤由调用方自行决定） */
export function filterChatModels(models: ProviderModel[]): ProviderModel[] {
  return models.filter((m) => isChatKind(m.kind));
}
