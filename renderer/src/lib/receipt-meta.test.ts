// renderer/src/lib/receipt-meta.test.ts
//
// 回执行结构化标记的渲染层解析（spec 2026-11-26-autonomous-leader-continuous-reply §8）。
// 契约锁：渲染层解析器必须恰好接受主进程写出的东西。两个 workspace 不能互相
// import，故以与 electron 侧相同的字面量断言：
//   - 写侧：electron/src/main/agent/receipt-meta.ts `buildReceiptMeta` 键序固定
//     kind,taskId,round,status（显式逐键拼装）；形状由 electron/tests/agent/
//     receipt-meta.test.ts 与 dispatch-auto-delivery.test.ts（「context_json 是
//     合法回执标记」）锁定
//   - 读侧：本文件以同一键序的钉死字面量锁 parseReceiptMeta 必须解析成功
//   - **漂移必须两侧同改**：主进程改标记形状（键序 / 字段 / 枚举）时，本文件
//     与 renderer/src/lib/receipt-meta.ts 须同步跟进
// 拒绝形状与主进程 parseReceiptMeta 对称：round 非正整数 / status 不在四枚举 /
// taskId 为空 / 坏 JSON / 非对象 / kind 不对——一律返回 null（形状不合按无标记
// 处理，不进对话流）。
import { describe, it, expect } from 'vitest';
import type { ImMessage } from '../ipc/types';
import { parseReceiptMeta, isReceiptRow, RECEIPT_ROW_PREFIX } from './receipt-meta';

/** buildReceiptMeta 的钉死输出字面量（键序 kind,taskId,round,status——见文件头契约锁） */
const META_LITERAL = '{"kind":"receipt","taskId":"t-1","round":2,"status":"completed"}';

function makeMsg(overrides: Partial<ImMessage> = {}): ImMessage {
  return {
    id: 'm-1', sessionId: 'ses-1', sender: 'system', body: '', eventType: 'm.room.message',
    streamSessionId: null, parentStreamSessionId: null, segmentOf: null, segmentIndex: null,
    status: 'done', source: 'local', workspaceId: 'ws-1', taskId: null, contextJson: null,
    createdAt: 1, updatedAt: 1, rowId: 1, ...overrides,
  };
}

/** 与主进程 buildReceiptMeta 同一 JSON.stringify 键序（对象字面量书写序 = 输出键序） */
function meta(taskId: string, round: number, status: string): string {
  return JSON.stringify({ kind: 'receipt', taskId, round, status });
}

describe('parseReceiptMeta（context_json 解析——与主进程契约锁）', () => {
  it('buildReceiptMeta 键序字面量解析成功（kind,taskId,round,status——两端同字面量）', () => {
    expect(parseReceiptMeta(META_LITERAL)).toEqual({
      kind: 'receipt', taskId: 't-1', round: 2, status: 'completed',
    });
  });

  it('parseReceiptMeta：合法形状返回，其余为 null', () => {
    expect(parseReceiptMeta(JSON.stringify({ kind: 'receipt', taskId: 't-1', round: 2, status: 'completed' })))
      .toEqual({ kind: 'receipt', taskId: 't-1', round: 2, status: 'completed' });
    expect(parseReceiptMeta(null)).toBeNull();
    expect(parseReceiptMeta('not json')).toBeNull();
    expect(parseReceiptMeta(JSON.stringify({ kind: 'receipt', taskId: 't-1', round: '2', status: 'completed' }))).toBeNull();
    expect(parseReceiptMeta(JSON.stringify({ kind: 'receipt', taskId: 't-1', round: 2, status: 'queued' }))).toBeNull();
  });

  it('四个合法状态都解析成功（completed / failed / needs_input / cancelled）', () => {
    for (const status of ['completed', 'failed', 'needs_input', 'cancelled'] as const) {
      expect(parseReceiptMeta(meta('t-1', 1, status))).toEqual({
        kind: 'receipt', taskId: 't-1', round: 1, status,
      });
    }
  });

  it('拒绝形状与主进程对称：round 非正整数（0 / 负数 / 小数 / 非数值类型）', () => {
    expect(parseReceiptMeta('{"kind":"receipt","taskId":"t-1","round":0,"status":"completed"}')).toBeNull();
    expect(parseReceiptMeta('{"kind":"receipt","taskId":"t-1","round":-1,"status":"completed"}')).toBeNull();
    expect(parseReceiptMeta('{"kind":"receipt","taskId":"t-1","round":1.5,"status":"completed"}')).toBeNull();
    expect(parseReceiptMeta('{"kind":"receipt","taskId":"t-1","round":"1","status":"completed"}')).toBeNull();
  });

  it('拒绝形状与主进程对称：taskId 为空 / 缺键 / status 非法 / kind 不对', () => {
    expect(parseReceiptMeta('{"kind":"receipt","taskId":"","round":1,"status":"completed"}')).toBeNull();
    expect(parseReceiptMeta('{"kind":"receipt","taskId":"t-1","round":1}')).toBeNull();
    expect(parseReceiptMeta('{"kind":"receipt","taskId":"t-1","round":1,"status":"mystery"}')).toBeNull();
    expect(parseReceiptMeta('{"taskId":"t-1","round":1,"status":"completed"}')).toBeNull();
  });

  it('拒绝形状与主进程对称：坏 JSON / 非对象（数字 / 字符串 / null 字面量）/ undefined 入参', () => {
    expect(parseReceiptMeta('{not json')).toBeNull();
    expect(parseReceiptMeta('42')).toBeNull();
    expect(parseReceiptMeta('"str"')).toBeNull();
    expect(parseReceiptMeta('null')).toBeNull();
    expect(parseReceiptMeta(undefined)).toBeNull();
  });

  it('交接行标记（kind=handoff，AL-R23）不误读为回执——两标记互不串扰', () => {
    expect(parseReceiptMeta(JSON.stringify({ kind: 'handoff', taskId: 't-1', state: 'submitted' }))).toBeNull();
    expect(parseReceiptMeta(JSON.stringify({ kind: 'handoff', taskId: 't-1', state: 'waiting_leader' }))).toBeNull();
    expect(parseReceiptMeta(JSON.stringify({ kind: 'handoff', taskId: 't-1', state: 'waiting_user' }))).toBeNull();
  });
});

describe('isReceiptRow（四条件：sender=system、taskId 非空、正文以前缀开头、标记合法）', () => {
  const body = '【dispatch 回执自动送达】任务链 t-1（第 1 轮）已完成。';

  it('isReceiptRow：带标记的回执行为真，旧回执行为假', () => {
    expect(isReceiptRow(makeMsg({ sender: 'system', taskId: 't-1', body, contextJson: meta('t-1', 1, 'completed') }))).toBe(true);
    expect(isReceiptRow(makeMsg({ sender: 'system', taskId: 't-1', body, contextJson: null }))).toBe(false);
  });

  it('只带前缀没有标记的旧回执行不是（坏 JSON / handoff 标记的 contextJson 同样为假）', () => {
    expect(isReceiptRow(makeMsg({ sender: 'system', taskId: 't-1', body, contextJson: 'not json' }))).toBe(false);
    expect(isReceiptRow(makeMsg({
      sender: 'system', taskId: 't-1', body,
      contextJson: '{"kind":"handoff","taskId":"t-1","state":"submitted"}',
    }))).toBe(false);
  });

  it('四条件缺一即假：sender 非 system / taskId 为 null 或空串 / 正文非前缀开头', () => {
    expect(isReceiptRow(makeMsg({ sender: 'owner', taskId: 't-1', body, contextJson: meta('t-1', 1, 'completed') }))).toBe(false);
    expect(isReceiptRow(makeMsg({ sender: 'agent-coder', taskId: 't-1', body, contextJson: meta('t-1', 1, 'completed') }))).toBe(false);
    expect(isReceiptRow(makeMsg({ sender: 'system', taskId: null, body, contextJson: meta('t-1', 1, 'completed') }))).toBe(false);
    expect(isReceiptRow(makeMsg({ sender: 'system', taskId: '', body, contextJson: meta('t-1', 1, 'completed') }))).toBe(false);
    expect(isReceiptRow(makeMsg({ sender: 'system', taskId: 't-1', body: '其他正文', contextJson: meta('t-1', 1, 'completed') }))).toBe(false);
  });

  it('交接行（【待验收】/【需裁决】前缀 + handoff 标记）不是回执行', () => {
    for (const prefix of ['【待验收】', '【需裁决】']) {
      expect(
        isReceiptRow(makeMsg({
          sender: 'system',
          taskId: 't-1',
          body: `${prefix}任务链 t-1 ……`,
          contextJson: '{"kind":"handoff","taskId":"t-1","state":"submitted"}',
        })),
      ).toBe(false);
    }
  });

  it('RECEIPT_ROW_PREFIX 与锁定正文前缀一致（D13；locate-message 的过程行前缀单源自此处）', () => {
    expect(RECEIPT_ROW_PREFIX).toBe('【dispatch 回执自动送达】');
    expect(body.startsWith(RECEIPT_ROW_PREFIX)).toBe(true);
  });
});
