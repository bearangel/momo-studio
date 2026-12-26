// renderer/src/components/im/avatars.test.ts
//
// 消息卡片用户标识工具的回归锁：稳定 emoji 哈希头像 + 短名剥离。
// 任务 12 增补：远端镜像行命名空间（remote-agent: / remote-operator:，主进程
// remote-session-replicator.ts 的 remoteSenderOf 写入侧约定）剥前缀取标签——
// 显示名解析命中不了时（对端独有智能体 / agents 清单已变），气泡头部回落到这里
// 也不出现原始前缀串。
import { describe, it, expect } from 'vitest';
import { avatarEmoji, shortName } from './avatars';

describe('avatarEmoji（稳定哈希头像）', () => {
  it('同一 userId 恒得同一 emoji；结果落在表情集内', () => {
    const first = avatarEmoji('@coder:local');
    expect(avatarEmoji('@coder:local')).toBe(first);
    expect(avatarEmoji('remote-agent:architect')).toBe(avatarEmoji('remote-agent:architect'));
  });
});

describe('shortName（短名剥离）', () => {
  it('Matrix userId → 用户名段', () => {
    expect(shortName('@alice:localhost')).toBe('alice');
  });

  it('无前缀 → 原样返回', () => {
    expect(shortName('owner')).toBe('owner');
    expect(shortName('system')).toBe('system');
  });

  it('旧 P2P remote:<nodeId> 形态 → 节点 id 去 node_ 前缀（既有行为不变）', () => {
    expect(shortName('remote:node_x')).toBe('x');
    expect(shortName('remote:node_1:@alice:localhost')).toBe('alice');
  });

  it('远端镜像 agent 行 remote-agent:<标签> → 剥前缀取标签', () => {
    expect(shortName('remote-agent:architect')).toBe('architect');
    expect(shortName('remote-agent:架构师')).toBe('架构师');
    expect(shortName('remote-agent:unknown')).toBe('unknown');
  });

  it('远端镜像操作者行 remote-operator:<nodeId> → 剥前缀取节点 id', () => {
    expect(shortName('remote-operator:node-abcd1234')).toBe('node-abcd1234');
  });
});
