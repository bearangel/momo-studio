// electron/tests/agent/cycle-state.test.ts
//
// 对话周期模型 C1 Task 1：周期数据地基单元测试（spec §4/§10）。
// 周期 = messages 表原生承载：sender='system'、event_type='cycle_anchor'、
// body=JSON {cycleNo, taskIds, status}——零新表零迁移。
// 覆盖（brief 四用例 + 第五防御用例）：
//   1. insertCycleAnchor 插入递增：同会话两条锚点 → cycleNo 1、2（跨会话独立递增）
//   2. hasOpenCycle 两态：有 open 锚点 → true+cycleNo；无锚点 / 全 closed → false
//   3. updateCycleAnchorStatus 幂等：重复 closed 不变；closed 后 hasOpenCycle=false
//   4. cycleTaskIds 载荷读取（未知 cycleNo / 会话 → []）
//   5. 查询失败防御：表不存在等异常 → {open:false} 不抛（宁少周期不可断会话）
//
// fixture 保真度（momo-test-rules）：真实 SQLite（锚点行真实落库）+ 真实 repo
// insertMessage；无进程边界依赖，零 mock。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession } from '../../src/main/storage/sessions/repo';
import { listMessagesBySession } from '../../src/main/storage/messages/repo';
import type { MessageRow } from '../../src/main/storage/messages/repo';
import {
  insertCycleAnchor,
  appendCycleTask,
  hasOpenCycle,
  updateCycleAnchorStatus,
  cycleTaskIds,
} from '../../src/main/agent/cycle-state';

// 锚点行推送 spy（验收 P0 回归锁）：cycle-state 只落库不推送时 renderer
// 永远收不到锚点行 → 周期呈现断链。mock 只替进程边界（BrowserWindow webContents），
// 落库与重查全部走真实 SQLite（momo-test-rules：mock 收窄到边界）。
const { pushSessionMessageMock } = vi.hoisted(() => ({
  pushSessionMessageMock: vi.fn<(msg: unknown) => void>(),
}));
vi.mock('../../src/main/agent/stream-relay', () => ({
  pushSessionMessage: pushSessionMessageMock,
}));

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-cycle-state-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let sessChatId = '';
let sessOtherId = '';

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb()
    .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`)
    .run();
  sessChatId = insertSession({ workspaceId: 'ws', title: 'cycle' }).id;
  sessOtherId = insertSession({ workspaceId: 'ws', title: 'cycle-other' }).id;
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('insertCycleAnchor 插入递增', () => {
  it('同会话两条锚点 → cycleNo 1、2；跨会话独立递增；行形状锁（sender/event_type/body/taskId）', () => {
    const no1 = insertCycleAnchor(sessChatId, ['T-a', 'T-b']);
    const no2 = insertCycleAnchor(sessChatId, ['T-c']);
    expect(no1).toBe(1);
    expect(no2).toBe(2);

    // 跨会话独立：另一会话从 1 起
    expect(insertCycleAnchor(sessOtherId, ['T-x'])).toBe(1);

    // 行形状锁（消费者：hasOpenCycle / cycleTaskIds / C3 渲染层）
    const anchors = listMessagesBySession(sessChatId).filter(
      (m) => m.eventType === 'cycle_anchor',
    );
    expect(anchors).toHaveLength(2);
    for (const row of anchors) {
      expect(row.sender).toBe('system');
      expect(row.taskId).toBeNull(); // 锚点行无 taskId（brief 约定）
    }
    expect(JSON.parse(anchors[0]!.body)).toEqual({
      cycleNo: 1,
      taskIds: ['T-a', 'T-b'],
      status: 'open',
    });
    expect(JSON.parse(anchors[1]!.body)).toEqual({
      cycleNo: 2,
      taskIds: ['T-c'],
      status: 'open',
    });
  });
});

describe('hasOpenCycle 两态', () => {
  it('无锚点 → {open:false}；open 锚点 → true+cycleNo；全 closed → false；closed 不遮蔽新周期', () => {
    expect(hasOpenCycle(sessChatId)).toEqual({ open: false });

    insertCycleAnchor(sessChatId, ['T-a']);
    const probe = hasOpenCycle(sessChatId);
    expect(probe.open).toBe(true);
    expect(probe.cycleNo).toBe(1);
    expect(typeof probe.anchorRowId).toBe('number');

    updateCycleAnchorStatus(sessChatId, 1, 'closed');
    expect(hasOpenCycle(sessChatId).open).toBe(false);

    // 周期 2 开启后：最新锚点 open → 又 true（closed 历史不遮蔽新周期）
    insertCycleAnchor(sessChatId, ['T-b']);
    expect(hasOpenCycle(sessChatId)).toMatchObject({ open: true, cycleNo: 2 });
  });

  it('会话隔离：A 会话 open 不影响 B 会话判定', () => {
    insertCycleAnchor(sessChatId, ['T-a']);
    expect(hasOpenCycle(sessChatId).open).toBe(true);
    expect(hasOpenCycle(sessOtherId)).toEqual({ open: false });
  });
});

describe('updateCycleAnchorStatus 幂等', () => {
  it('open→closed 生效；重复 closed 载荷不破坏；closed 后 hasOpenCycle=false；无目标行 no-op 不抛', () => {
    insertCycleAnchor(sessChatId, ['T-a', 'T-b']);

    updateCycleAnchorStatus(sessChatId, 1, 'closed');
    expect(hasOpenCycle(sessChatId).open).toBe(false);

    // 重复 closed：幂等，载荷仍是合法 JSON（taskIds 不丢——C2 问题包/汇总要用）
    updateCycleAnchorStatus(sessChatId, 1, 'closed');
    expect(hasOpenCycle(sessChatId).open).toBe(false);
    expect(cycleTaskIds(sessChatId, 1)).toEqual(['T-a', 'T-b']);

    // 同状态重复（open→open）：不改行，仍 open
    insertCycleAnchor(sessChatId, ['T-c']);
    updateCycleAnchorStatus(sessChatId, 2, 'open');
    expect(hasOpenCycle(sessChatId)).toMatchObject({ open: true, cycleNo: 2 });

    // 错误路径：目标行不存在（未知 cycleNo / 未知会话）→ no-op 不抛
    expect(() => updateCycleAnchorStatus(sessChatId, 99, 'closed')).not.toThrow();
    expect(() => updateCycleAnchorStatus('sess-unknown', 1, 'closed')).not.toThrow();
  });
});

describe('cycleTaskIds 载荷读取', () => {
  it('按 (sessionId, cycleNo) 读取 taskIds；未知 cycleNo / 会话 → []', () => {
    insertCycleAnchor(sessChatId, ['T-a', 'T-b']);
    insertCycleAnchor(sessChatId, ['T-c']);
    expect(cycleTaskIds(sessChatId, 1)).toEqual(['T-a', 'T-b']);
    expect(cycleTaskIds(sessChatId, 2)).toEqual(['T-c']);
    expect(cycleTaskIds(sessChatId, 99)).toEqual([]);
    expect(cycleTaskIds('sess-unknown', 1)).toEqual([]);
  });

  it('闭合后仍可读取（周期任务集是持久事实，不随状态翻转消失）', () => {
    insertCycleAnchor(sessChatId, ['T-a']);
    updateCycleAnchorStatus(sessChatId, 1, 'closed');
    expect(cycleTaskIds(sessChatId, 1)).toEqual(['T-a']);
  });
});

describe('hasOpenCycle 查询失败防御', () => {
  it('messages 表不存在等异常 → {open:false} 不抛（宁少周期不可断会话）', () => {
    // 切到空 DB（无 messages 表）——模拟迁移前/异常库等查询失败场景
    closeDb();
    process.env.AP_USER_DATA_DIR = path.join(tmpRoot, 'bare');
    expect(() => hasOpenCycle(sessChatId)).not.toThrow();
    expect(hasOpenCycle(sessChatId)).toEqual({ open: false });
  });
});

describe('锚点行实时推送（验收 P0 回归锁）', () => {
  // pushSessionMessage 是进程边界（BrowserWindow webContents.send）——
  // spy 替换后落库/重查仍走真实 SQLite；mockReset 同时清调用记录与实现。
  beforeEach(() => {
    pushSessionMessageMock.mockReset();
  });

  it('insertCycleAnchor 推送落库行：sender/event_type 正确，body JSON 含 {cycleNo, taskIds, status:open}', () => {
    const no = insertCycleAnchor(sessChatId, ['T-a', 'T-b']);
    expect(pushSessionMessageMock).toHaveBeenCalledTimes(1);
    const pushed = pushSessionMessageMock.mock.calls[0]![0] as MessageRow;
    expect(pushed.id).toBeTruthy();
    expect(pushed.sessionId).toBe(sessChatId);
    expect(pushed.sender).toBe('system');
    expect(pushed.eventType).toBe('cycle_anchor');
    expect(JSON.parse(pushed.body)).toEqual({ cycleNo: no, taskIds: ['T-a', 'T-b'], status: 'open' });
  });

  it('appendCycleTask 推送改写后行（重查行）：taskIds 已追加', () => {
    insertCycleAnchor(sessChatId, ['T-a']);
    pushSessionMessageMock.mockReset();
    appendCycleTask(sessChatId, 1, 'T-b');
    expect(pushSessionMessageMock).toHaveBeenCalledTimes(1);
    const pushed = pushSessionMessageMock.mock.calls[0]![0] as MessageRow;
    expect(pushed.eventType).toBe('cycle_anchor');
    expect(JSON.parse(pushed.body)).toEqual({ cycleNo: 1, taskIds: ['T-a', 'T-b'], status: 'open' });
  });

  it('updateCycleAnchorStatus 推送改写后行（重查行）：status=closed 且 taskIds 保留', () => {
    insertCycleAnchor(sessChatId, ['T-a', 'T-b']);
    pushSessionMessageMock.mockReset();
    updateCycleAnchorStatus(sessChatId, 1, 'closed');
    expect(pushSessionMessageMock).toHaveBeenCalledTimes(1);
    const pushed = pushSessionMessageMock.mock.calls[0]![0] as MessageRow;
    expect(JSON.parse(pushed.body)).toEqual({ cycleNo: 1, taskIds: ['T-a', 'T-b'], status: 'closed' });
  });

  it('no-op 路径零推送：taskId 已在集合 / 同状态翻转 / 目标行不存在', () => {
    insertCycleAnchor(sessChatId, ['T-a']);
    pushSessionMessageMock.mockReset();
    appendCycleTask(sessChatId, 1, 'T-a'); // 已在集合 → no-op
    updateCycleAnchorStatus(sessChatId, 1, 'open'); // 同状态 → no-op
    updateCycleAnchorStatus(sessChatId, 99, 'closed'); // 未知 cycleNo → no-op
    appendCycleTask(sessChatId, 99, 'T-x'); // 未知 cycleNo → no-op
    expect(pushSessionMessageMock).not.toHaveBeenCalled();
  });

  it('推送抛错不外溢（fire-safe）：三路径均不抛，落库照常生效', () => {
    pushSessionMessageMock.mockImplementation(() => {
      throw new Error('webContents 推送失败');
    });
    expect(() => insertCycleAnchor(sessChatId, ['T-a'])).not.toThrow();
    expect(() => appendCycleTask(sessChatId, 1, 'T-b')).not.toThrow();
    expect(() => updateCycleAnchorStatus(sessChatId, 1, 'closed')).not.toThrow();
    // closed 已落库（推送失败不影响周期主链路）
    expect(hasOpenCycle(sessChatId)).toMatchObject({ open: false });
  });
});
