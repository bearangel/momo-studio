// renderer/src/lib/remote-names.test.ts
//
// 镜像行发送者的显示解析（远端会话 · 步 1 任务 12，设计 §7.7「名字解析」）：
//   - 'remote-agent:<x>' → 对端 agents 先按 slug、再按 name 匹配；命中后本地同 slug
//     成员的名字优先于对端给的 name；都不命中 → null
//   - 'remote-operator:<nodeId>' → remote.nodeName ?? shortNodeId(nodeId)
//   - 头像半边：本地同 slug 成员的 iconEmoji，取不到 → null（调用方回落哈希头像）
import { describe, it, expect } from 'vitest';
import {
  isRemoteSender,
  remoteDisplayName,
  remoteAvatarEmoji,
  type LocalMemberInfo,
} from './remote-names';

const remote = {
  origin: 'delegation' as const,
  groupId: 'g-1',
  nodeId: 'node-abcd1234',
  nodeName: '办公机',
  workspaceName: '投标项目部',
  state: 'live' as const,
  agents: [
    { slug: 'architect', name: '架构师', isLeader: true, modelName: 'gpt-5.2' },
    { slug: 'researcher', name: '研究员', isLeader: false, modelName: null },
  ],
};

/** 本地成员查找替身：按 slug 返回本地成员信息（name + iconEmoji） */
function localOf(slug: string): LocalMemberInfo | null {
  if (slug === 'architect') return { name: '本地架构师', iconEmoji: '🧭' };
  return null;
}

describe('isRemoteSender', () => {
  it('remote-agent: 与 remote-operator: 前缀为真；owner / system / Matrix userId / 旧 remote: 前缀为假', () => {
    expect(isRemoteSender('remote-agent:architect')).toBe(true);
    expect(isRemoteSender('remote-agent:unknown')).toBe(true);
    expect(isRemoteSender('remote-operator:node-abcd1234')).toBe(true);
    expect(isRemoteSender('owner')).toBe(false);
    expect(isRemoteSender('system')).toBe(false);
    expect(isRemoteSender('@coder:local')).toBe(false);
    expect(isRemoteSender('remote:node_x')).toBe(false);
  });
});

describe('remoteDisplayName（名字解析）', () => {
  it('remote-agent:<slug> 在 agents 里按 slug 命中；本地成员表里有同 slug 成员 → 用本地的名字', () => {
    expect(remoteDisplayName('remote-agent:architect', remote, localOf)).toBe('本地架构师');
  });

  it('本地没有同 slug 成员 → 用对端给的 name', () => {
    expect(remoteDisplayName('remote-agent:researcher', remote, localOf)).toBe('研究员');
  });

  it('localNameOfSlug 缺省（没接本地成员表）→ 用对端 name', () => {
    expect(remoteDisplayName('remote-agent:architect', remote)).toBe('架构师');
  });

  it('sender 带的是 name（对端没报 slug 的行）→ 按 name 命中，本地优先照样生效', () => {
    expect(remoteDisplayName('remote-agent:研究员', remote, localOf)).toBe('研究员');
    expect(remoteDisplayName('remote-agent:架构师', remote, localOf)).toBe('本地架构师');
  });

  it('agents 里都命中不了（slug / name 都不匹配）→ null（调用方回落剥前缀的标签）', () => {
    expect(remoteDisplayName('remote-agent:unknown', remote, localOf)).toBeNull();
    expect(remoteDisplayName('remote-agent:ghost', remote, localOf)).toBeNull();
  });

  it('remote-operator:<nodeId> → nodeName；nodeName 为 null → shortNodeId', () => {
    expect(remoteDisplayName('remote-operator:node-abcd1234', remote, localOf)).toBe('办公机');
    expect(
      remoteDisplayName('remote-operator:node-abcd1234', { ...remote, nodeName: null }, localOf),
    ).toBe('node…1234');
  });

  it('remote 为 null（本地会话）或 sender 不是镜像行 → null', () => {
    expect(remoteDisplayName('remote-agent:architect', null, localOf)).toBeNull();
    expect(remoteDisplayName('owner', remote, localOf)).toBeNull();
    expect(remoteDisplayName('system', remote, localOf)).toBeNull();
    expect(remoteDisplayName('remote-agent:', remote, localOf)).toBeNull();
  });
});

describe('remoteAvatarEmoji（头像半边）', () => {
  it('命中 agents 且本地有同 slug 成员 → 本地成员的 iconEmoji', () => {
    expect(remoteAvatarEmoji('remote-agent:architect', remote, localOf)).toBe('🧭');
  });

  it('本地没有同 slug 成员（对端独有智能体）→ null，调用方回落 avatarEmoji(sender) 哈希', () => {
    expect(remoteAvatarEmoji('remote-agent:researcher', remote, localOf)).toBeNull();
    expect(remoteAvatarEmoji('remote-agent:unknown', remote, localOf)).toBeNull();
  });

  it('remote-operator 行与本地会话行 → null（没有本地面孔可取）', () => {
    expect(remoteAvatarEmoji('remote-operator:node-abcd1234', remote, localOf)).toBeNull();
    expect(remoteAvatarEmoji('remote-agent:architect', null, localOf)).toBeNull();
    expect(remoteAvatarEmoji('owner', remote, localOf)).toBeNull();
  });
});
