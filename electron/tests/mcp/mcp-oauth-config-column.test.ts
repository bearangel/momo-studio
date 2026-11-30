// electron/tests/mcp/mcp-oauth-config-column.test.ts
//
// Task 2：mcp_definitions.oauth_client_json 列（迁移 091）读写与生存周期断面。
//   - setMcpOAuthClientConfigJson / getMcpOAuthClientConfigJson：设置块原文
//     可写可读；registerMcpDefinition 的 INSERT OR REPLACE 整行覆盖不冲掉该列
//   - 未注册的名称写入抛中文错；读不存在的名称得 null
//   - deleteMcpDefinitionRow：删行并通知删除钩子；不存在的名称静默不通知
//   - 写路径收敛回归锁：插件模块不再直接 DELETE mcp_definitions，统一走
//     deleteMcpDefinitionRow（「删除钩子有生产者」的机械保证）
//
// DB 隔离沿用仓库既定模式（照抄 host-manager-edit.test.ts）：
//   - process.env.AP_USER_DATA_DIR 指向临时目录
//   - runMigrations() 经 getDb() 单例建表（真实跑全量迁移，含 091）
//   - afterEach 复位删除钩子（防跨用例残留）+ closeDb() 复位单例 + 删临时目录
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb } from '../../src/main/storage/db';
import { logger } from '../../src/main/logger';
import {
  registerMcpDefinition,
  getMcpConfig,
  getMcpOAuthClientConfigJson,
  setMcpOAuthClientConfigJson,
  deleteMcpDefinitionRow,
  setMcpDefinitionDeleteHook,
} from '../../src/main/mcp/host-manager';
import type { McpServerConfig } from '../../src/main/mcp/types';

const tmpRoot = path.join(os.tmpdir(), `ap-mcp-oauth-column-test-${Date.now()}`);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
});

afterEach(() => {
  setMcpDefinitionDeleteHook(null);
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('mcp_definitions.oauth_client_json 列（Task 2）', () => {
  it('设置列可写可读；整行覆盖同名行后仍在', () => {
    const cfg: McpServerConfig = { id: 'i-1', name: 'dape', version: '1.0.0', transport: 'streamable_http', command: '', args: [], url: 'https://example.com/dape/mcp/mcp', source: 'custom' };
    registerMcpDefinition(cfg);
    setMcpOAuthClientConfigJson('dape', '{"clientId":"momo-studio"}');
    expect(getMcpOAuthClientConfigJson('dape')).toBe('{"clientId":"momo-studio"}');
    registerMcpDefinition({ ...cfg, url: 'https://example.com/dape/mcp/mcp2' });   // INSERT OR REPLACE 整行覆盖
    expect(getMcpOAuthClientConfigJson('dape')).toBe('{"clientId":"momo-studio"}');
  });

  it('未注册的名称写入抛中文错；读不存在的名称得 null', () => {
    expect(() => setMcpOAuthClientConfigJson('nope', '{}')).toThrow(/MCP nope 未注册/);
    expect(getMcpOAuthClientConfigJson('nope')).toBeNull();
  });

  it('deleteMcpDefinitionRow 删行并通知钩子；不存在的名称不通知', () => {
    const seen: string[] = [];
    setMcpDefinitionDeleteHook((n) => seen.push(n));
    registerMcpDefinition({ id: 'i-2', name: 'dape', version: '1.0.0', transport: 'streamable_http', command: '', args: [], url: 'https://example.com/mcp', source: 'custom' });
    deleteMcpDefinitionRow('dape');
    deleteMcpDefinitionRow('ghost');
    expect(getMcpConfig('dape')).toBeNull();
    expect(seen).toEqual(['dape']);
  });

  it('插件模块不再直接 DELETE mcp_definitions（写路径收敛回归锁）', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../src/main/plugin/mcp-sync.ts'), 'utf-8');
    expect(src).not.toContain('DELETE FROM mcp_definitions');
    expect(src).toContain('deleteMcpDefinitionRow(');
  });

  it('钩子抛错：删除照常完成，只告警', () => {
    registerMcpDefinition({ id: 'i-3', name: 'dape', version: '1.0.0', transport: 'streamable_http', command: '', args: [], url: 'https://example.com/mcp', source: 'custom' });
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      setMcpDefinitionDeleteHook(() => {
        throw new Error('boom');
      });
      // 删除照常完成：钩子异常不让删除失败（研发红线：错误路径吞不掉主流程状态）
      expect(() => deleteMcpDefinitionRow('dape')).not.toThrow();
      expect(getMcpConfig('dape')).toBeNull();
      // 只告警：warn 恰一次，参数形状同 host-manager 实现——消息串 + { name, error }
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('删除钩子'),
        expect.objectContaining({ name: 'dape', error: 'boom' }),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});
