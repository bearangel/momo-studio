// electron/tests/agent/resource-ops-restart.test.ts
//
// 定义级配置变更的「池内重配置」语义锁（2026-12-02 池内换芯设计 §3.3——原
// respawn-on-idle 归零边沿与 stop-only 停机语义已退役）。updateProfile /
// updateCapabilities 的 definition 分支：
//   - 运行实例不再停机：last_running 保持 1（旧语义 stopAgentRuntime 会翻 0——
//     本文件红 = 停机回潮）；在跑回合不受影响，下一轮生效
//   - 自改（caller 是该 def 的运行成员）豁免批量重配置，由 callerReconfigureNow
//     即时池内重配置并返回 'next-turn'（'next-turn' 语义立即成立，不再等归零边沿）
//
// 替身边界（momo-test-rules）：本文件不注册任何运行时（注册表无活作用域）→
// reconfigure 自然 no-op，不需要 spawn 替身；runtime-status 走真实现——成员夹具
// last_running 走 schema 默认 1 =「在跑」形态，isAgentRunning 的真实读库即判定面。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { setKeychainImpl, type KeychainImpl } from '../../src/main/storage/keychain';
import { executeResourceOp } from '../../src/main/agent/resource-ops';
import type { UpdateCapabilitiesResult, UpdateProfileResult } from '../../src/main/agent/resource-ops';

const tmpRoot = path.join(os.tmpdir(), `ap-restart-${Date.now()}`);
const memStore = new Map<string, string>();
const memKeychain: KeychainImpl = {
  async setSecret(k, v) {
    memStore.set(k, v);
  },
  async getSecret(k) {
    return memStore.get(k) ?? null;
  },
  async deleteSecret(k) {
    memStore.delete(k);
  },
};

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
  runMigrations();
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES ('ws-x', 'w', '', '/tmp', 0, '@o:s', '📁')`,
  ).run();
  db.prepare(
    `INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name)
     VALUES ('def-1', '一', 'agent-1', '1', 'p', 'm')`,
  ).run();
  // instance_id 是 TEXT 主键（UUID 语义）——显式给值。last_running 走 schema 默认 1
  // ——「在跑」形态的起点电平（isAgentRunning 真实读库即真）。
  db.prepare(
    `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
     VALUES ('mem-1', 'ws-x', 'def-1', '@a:1')`,
  ).run();
  // updateCapabilities 的 MCP 引用校验读源（listRegistered 读 mcp_definitions）
  db.prepare(
    `INSERT INTO mcp_definitions (id, name, version, transport, command)
     VALUES ('mcp-1', 'github', '1.0.0', 'stdio', 'npx')`,
  ).run();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  memStore.clear();
  delete process.env.AP_USER_DATA_DIR;
});

/** 读成员 last_running 电平（不再停机的可观测面——stopAgentRuntime 会翻 0） */
function lastRunningOf(instanceId: string): number {
  const row = getDb()
    .prepare('SELECT last_running FROM workspace_agent_members WHERE instance_id = ?')
    .get(instanceId) as { last_running: number } | undefined;
  return Number(row?.last_running ?? -1);
}

describe('定义级配置变更 → 池内重配置、不再停机（2026-12-02 设计 §3.3）', () => {
  it('updateProfile 正值路径（目标在跑、caller 缺席）：不再停机——last_running 保持 1，计数仍返回', async () => {
    const r = (await executeResourceOp('updateProfile', { agent: 'mem-1', name: '新名' }, 'ws-x')) as UpdateProfileResult;
    // D10：计数字段保持原名，值 = 已重配置的运行实例数
    expect(r.stoppedInstances).toBe(1);
    // 不再停机：last_running 保持 1（旧语义这里会翻 0——停机回潮即本条红）
    expect(lastRunningOf('mem-1')).toBe(1);
    expect(r.effectiveFrom).toBeUndefined();
  });

  it('updateProfile 自改（caller 是该 def 的运行成员）：即时重配置 + next-turn（不再等归零边沿）', async () => {
    const r = (await executeResourceOp('updateProfile', { agent: 'mem-1', name: '换名' }, 'ws-x', undefined, {
      background: false,
      callerInstanceId: 'mem-1',
    })) as UpdateProfileResult;
    expect(r.stoppedInstances).toBe(0); // 发起者被豁免批量重配置
    expect(r.effectiveFrom).toBe('next-turn');
    expect(lastRunningOf('mem-1')).toBe(1);
  });

  it('updateCapabilities definition 分支正值路径：重配置不停机——stoppedInstances 计数、last_running 保持 1', async () => {
    const r = (await executeResourceOp(
      'updateCapabilities',
      { agent: 'mem-1', scope: 'definition', add: { mcps: ['github'] } },
      'ws-x',
      undefined,
      { background: false, callerInstanceId: 'unrelated-caller' },
    )) as UpdateCapabilitiesResult;
    expect(r.appliedTo).toBe('definition');
    expect(r.stoppedInstances).toBeGreaterThanOrEqual(1);
    // 不再停机（旧语义断言的是 stopAgentRuntime 以 {by:'system',cause:'配置变更'} 被调）
    expect(lastRunningOf('mem-1')).toBe(1);
  });

  it('updateCapabilities definition 分支自改：豁免批量重配置 + 即时重配置（effectiveFrom next-turn）', async () => {
    const r = (await executeResourceOp(
      'updateCapabilities',
      { agent: 'mem-1', scope: 'definition', add: { mcps: ['github'] } },
      'ws-x',
      undefined,
      { background: false, callerInstanceId: 'mem-1' },
    )) as UpdateCapabilitiesResult;
    expect(r.appliedTo).toBe('definition');
    expect(r.stoppedInstances).toBe(0);
    expect(r.effectiveFrom).toBe('next-turn');
    expect(lastRunningOf('mem-1')).toBe(1);
  });
});
