// electron/tests/agent/receipt-meta.test.ts
//
// 回执结构化标记解析单源化（AL 补充 7）：读侧（turn-reconstructor）与线协议
// 载荷校验（runtime-entry / steer 重建）不再自抄四枚举——解析 / 校验收敛到
// 写侧 receipt-meta 单一来源，写侧将来加枚举值不会让读侧静默判假。
// 锁面：
//   parseReceiptMeta：context_json 形状（kind/taskId/round/status 四键）
//   parseSteerReceiptMeta：steer 载荷内嵌形状（taskId/round/status，无 kind）
//   isReceiptStatus：枚举守卫（两侧解析共用的单点）
import { describe, it, expect } from 'vitest';
import {
  buildReceiptMeta,
  parseReceiptMeta,
  parseSteerReceiptMeta,
  isReceiptStatus,
  buildHandoffMeta,
  parseHandoffMeta,
  receiptKey,
} from '../../src/main/agent/receipt-meta';

describe('parseReceiptMeta（context_json 解析——四个枚举值都成功）', () => {
  it.each(['completed', 'failed', 'needs_input', 'cancelled'] as const)(
    '状态 %s：逐字段解析成功',
    (status) => {
      const meta = parseReceiptMeta(
        buildReceiptMeta({ kind: 'receipt', taskId: 't-1', round: 2, status }),
      );
      expect(meta).toEqual({ kind: 'receipt', taskId: 't-1', round: 2, status });
    },
  );
});

// 契约锁镜像（三处对应——**漂移必须两侧同改**）：
//   ① 写侧构造：electron/src/main/agent/receipt-meta.ts `buildReceiptMeta`
//     （显式逐键拼装，键序固定 kind,taskId,round,status）
//   ② 主进程镜像用例：本条 toBe 字面量——钉死写侧输出
//   ③ 渲染层契约锁：renderer/src/lib/receipt-meta.test.ts 的 META_LITERAL
//     （同 taskId / 轮次 / 状态、逐字符相同——读侧 parseReceiptMeta 必须恰好
//     接受主进程写出的东西；两 workspace 不能互相 import，靠同字面量咬合）
// 主进程改标记形状（键序 / 字段 / 枚举）时：①② 与渲染层模块 + 契约锁同步跟进。
describe('buildReceiptMeta 键序钉死字面量（与渲染层契约锁镜像）', () => {
  it('输出与 renderer 契约锁 META_LITERAL 逐字符相同（t-1 / 第 2 轮 / completed）', () => {
    expect(
      buildReceiptMeta({ kind: 'receipt', taskId: 't-1', round: 2, status: 'completed' }),
    ).toBe('{"kind":"receipt","taskId":"t-1","round":2,"status":"completed"}');
  });

  it('L26：键序不依赖入参对象的书写序（乱序入参仍输出 kind,taskId,round,status）', () => {
    // 写侧是显式逐键拼装（receipt-meta.ts buildReceiptMeta 注释）——若改成
    // JSON.stringify(meta) 直序列化入参，乱序书写入参即产生乱序键序，本条红
    expect(
      buildReceiptMeta({ status: 'completed', round: 2, taskId: 't-1', kind: 'receipt' }),
    ).toBe('{"kind":"receipt","taskId":"t-1","round":2,"status":"completed"}');
  });

  it('L26：receiptKey 键序——taskId 在前、#round 后缀（去重键格式逐字锁）', () => {
    // 历史重建步骤② 与投递去重共用的身份键格式（receipt-meta.ts receiptKey）
    expect(receiptKey('t-1', 2)).toBe('t-1#2');
  });
});

describe('parseReceiptMeta（形状不合返回 null——按无标记处理）', () => {
  it('坏 JSON / 非对象 / 缺 kind 键', () => {
    expect(parseReceiptMeta('{not json')).toBeNull();
    expect(parseReceiptMeta('42')).toBeNull();
    expect(parseReceiptMeta('"str"')).toBeNull();
    expect(parseReceiptMeta(JSON.stringify({ taskId: 't-1', round: 1, status: 'completed' }))).toBeNull();
  });

  it('缺键（taskId / round / status）与空 taskId', () => {
    expect(parseReceiptMeta(JSON.stringify({ kind: 'receipt', round: 1, status: 'completed' }))).toBeNull();
    expect(parseReceiptMeta(JSON.stringify({ kind: 'receipt', taskId: 't-1', status: 'completed' }))).toBeNull();
    expect(parseReceiptMeta(JSON.stringify({ kind: 'receipt', taskId: 't-1', round: 1 }))).toBeNull();
    expect(
      parseReceiptMeta(JSON.stringify({ kind: 'receipt', taskId: '', round: 1, status: 'completed' })),
    ).toBeNull();
  });

  it('round 非正整数（0 / 负数 / 非整数 / 非数值）与非法枚举值', () => {
    const mk = (round: unknown, status: unknown): string =>
      JSON.stringify({ kind: 'receipt', taskId: 't-1', round, status });
    expect(parseReceiptMeta(mk(0, 'completed'))).toBeNull();
    expect(parseReceiptMeta(mk(-1, 'completed'))).toBeNull();
    expect(parseReceiptMeta(mk(1.5, 'completed'))).toBeNull();
    expect(parseReceiptMeta(mk('1', 'completed'))).toBeNull();
    expect(parseReceiptMeta(mk(1, 'mystery'))).toBeNull();
    expect(parseReceiptMeta(mk(1, undefined))).toBeNull();
  });

  it('null 入参（context_json 缺列）→ null 不抛', () => {
    expect(parseReceiptMeta(null)).toBeNull();
  });
});

describe('parseSteerReceiptMeta（steer 载荷内嵌形状——无 kind 键）', () => {
  it('四个枚举值都解析成功', () => {
    for (const status of ['completed', 'failed', 'needs_input', 'cancelled'] as const) {
      expect(parseSteerReceiptMeta({ taskId: 't-2', round: 3, status })).toEqual({
        kind: 'receipt',
        taskId: 't-2',
        round: 3,
        status,
      });
    }
  });

  it('非对象 / 缺键 / 非法枚举 / round 非正整数 → null', () => {
    expect(parseSteerReceiptMeta(undefined)).toBeNull();
    expect(parseSteerReceiptMeta('receipt')).toBeNull();
    expect(parseSteerReceiptMeta({ round: 1, status: 'completed' })).toBeNull();
    expect(parseSteerReceiptMeta({ taskId: 't-2', status: 'completed' })).toBeNull();
    expect(parseSteerReceiptMeta({ taskId: 't-2', round: 1 })).toBeNull();
    expect(parseSteerReceiptMeta({ taskId: 't-2', round: 0, status: 'completed' })).toBeNull();
    expect(parseSteerReceiptMeta({ taskId: 't-2', round: 1, status: 'weird' })).toBeNull();
    // L43：空串 taskId / 非整数 round 两条子谓词在 steer 侧也有锁（与
    // parseReceiptMeta 侧的空 taskId / 1.5 round 同形——hasValidReceiptFields
    // 单点的两侧覆盖；变异摘掉对应子谓词时本两条红）
    expect(parseSteerReceiptMeta({ taskId: '', round: 1, status: 'completed' })).toBeNull();
    expect(parseSteerReceiptMeta({ taskId: 't-2', round: 1.5, status: 'completed' })).toBeNull();
  });
});

describe('isReceiptStatus（枚举守卫单点）', () => {
  it('四个合法值判真，其余判假', () => {
    for (const s of ['completed', 'failed', 'needs_input', 'cancelled'] as const) {
      expect(isReceiptStatus(s)).toBe(true);
    }
    expect(isReceiptStatus('in_progress')).toBe(false);
    expect(isReceiptStatus('injected')).toBe(false);
    expect(isReceiptStatus('')).toBe(false);
    expect(isReceiptStatus(null)).toBe(false);
    expect(isReceiptStatus(1)).toBe(false);
  });
});

describe('parseHandoffMeta（交接行 context_json 解析——AL-R23）', () => {
  it('三个合法 state 逐字段解析成功：两态走 build / parse 往返，submitted 直读（历史行——写侧已收窄）', () => {
    // 写侧 buildHandoffMeta 只产 waiting_leader / waiting_user（派发链摘出任务
    // 看板 P1 Task 5——「【待验收】」交接行不再生产）；submitted 仅存在于旧
    // 会话的落库行，读侧照常解析（历史数据只读不改）
    for (const state of ['waiting_leader', 'waiting_user'] as const) {
      const meta = parseHandoffMeta(buildHandoffMeta({ kind: 'handoff', taskId: 't-1', state }));
      expect(meta).toEqual({ kind: 'handoff', taskId: 't-1', state });
    }
    expect(parseHandoffMeta('{"kind":"handoff","taskId":"t-1","state":"submitted"}')).toEqual({
      kind: 'handoff',
      taskId: 't-1',
      state: 'submitted',
    });
  });

  it('buildHandoffMeta 键序固定：kind, taskId, state', () => {
    expect(buildHandoffMeta({ kind: 'handoff', taskId: 't-1', state: 'waiting_leader' })).toBe(
      '{"kind":"handoff","taskId":"t-1","state":"waiting_leader"}',
    );
  });

  it('形状不合返回 null：坏 JSON / 非对象 / 缺 kind 键', () => {
    expect(parseHandoffMeta('{not json')).toBeNull();
    expect(parseHandoffMeta('42')).toBeNull();
    expect(parseHandoffMeta('"str"')).toBeNull();
    expect(parseHandoffMeta('null')).toBeNull();
    expect(parseHandoffMeta(JSON.stringify({ taskId: 't-1', state: 'submitted' }))).toBeNull();
  });

  it('形状不合返回 null：缺键（taskId / state）与空 taskId', () => {
    expect(parseHandoffMeta(JSON.stringify({ kind: 'handoff', state: 'submitted' }))).toBeNull();
    expect(parseHandoffMeta(JSON.stringify({ kind: 'handoff', taskId: 't-1' }))).toBeNull();
    expect(parseHandoffMeta(JSON.stringify({ kind: 'handoff', taskId: '', state: 'submitted' }))).toBeNull();
  });

  it('形状不合返回 null：state 非法枚举（回执状态词 / 未知值 / 非字符串）', () => {
    expect(parseHandoffMeta(JSON.stringify({ kind: 'handoff', taskId: 't-1', state: 'completed' }))).toBeNull();
    expect(parseHandoffMeta(JSON.stringify({ kind: 'handoff', taskId: 't-1', state: 'in_flight' }))).toBeNull();
    expect(parseHandoffMeta(JSON.stringify({ kind: 'handoff', taskId: 't-1', state: 'meh' }))).toBeNull();
    expect(parseHandoffMeta(JSON.stringify({ kind: 'handoff', taskId: 't-1', state: 7 }))).toBeNull();
  });

  it('kind 为 receipt 的标记不误读为 handoff（两标记互不串扰）', () => {
    expect(
      parseHandoffMeta(buildReceiptMeta({ kind: 'receipt', taskId: 't-1', round: 1, status: 'completed' })),
    ).toBeNull();
  });
});
