// renderer/src/lib/model-kind.test.ts
//
// 用途过滤公共小工具：对话场景只认 kind === 'chat'；
// kind 为 null / undefined（远端未标注 / 预置缺省）按 chat 处理——
// 与主进程 resolve 链「不确定即 chat」一致（kind 能力位 spec 2026-12-01 §7.2）。
import { describe, it, expect } from 'vitest';
import { isChatKind, filterChatModels } from './model-kind';
import type { ModelKind, ProviderModel } from '../ipc/types';

/** 构造全量字段 ProviderModel（契约对齐） */
function pm(modelId: string, kind: ModelKind): ProviderModel {
  return {
    providerId: 'p1', modelId, enabled: true, addedAt: 0, contextWindow: null,
    thinkingJson: null, reasoning: { kind: 'none' }, effectiveWindow: null, vision: false,
    kind, kindOverride: null, effectiveVision: false,
  };
}

describe('isChatKind', () => {
  it('chat → true；embedding / rerank → false', () => {
    expect(isChatKind('chat')).toBe(true);
    expect(isChatKind('embedding')).toBe(false);
    expect(isChatKind('rerank')).toBe(false);
  });

  it('null / undefined（未标注）按 chat 处理', () => {
    expect(isChatKind(null)).toBe(true);
    expect(isChatKind(undefined)).toBe(true);
  });
});

describe('filterChatModels', () => {
  it('只留 chat 行，保持入参顺序', () => {
    const rows = [pm('a', 'chat'), pm('b', 'embedding'), pm('c', 'rerank'), pm('d', 'chat')];
    expect(filterChatModels(rows).map((m) => m.modelId)).toEqual(['a', 'd']);
  });

  it('空列表 → 空列表', () => {
    expect(filterChatModels([])).toEqual([]);
  });
});
