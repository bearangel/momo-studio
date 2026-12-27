// electron/tests/hub/session-wire-sync.test.ts
//
// session-wire 镜像 ↔ momo-hub-protocol 协议包同步锁（hub 1.15 任务 4）——pin 升到
// 提供 session.* 常量的协议版本后自动生效：逐项核对镜像常量与协议包导出值，名字或
// 数值任一漂移即红（studio 镜像按设计稿与 hub 侧协议文件逐字对齐）。
//
// 当前 pin（v0.7.7 / 协议 1.14.0）不带任何 session.* 导出，整个文件 skip 并 console.info
// 一行说明；升 pin 之后本锁自动转实——记得跑一遍确认绿灯（skip 数清零）。
//
// 探测方式：同步 require 协议包实装 dist（引法同 protocol-pin.test.ts 的 hubDirRequire），
// 取不到的导出就是 undefined、不会抛——任一常量取不到即整文件 skip（vitest 计 skip
// 不计 fail）。仓纪律「协议引用一律经 hub/protocol.ts」约束的是产品消费面；本锁与
// protocol-pin.test.ts 同类，探测的是 pin 实装本身，直接从包名取。
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import {
  SESSION_AGENTS_MAX,
  SESSION_CONTROL_FORWARD_TIMEOUT_MS,
  SESSION_EVENTS_FORWARD_TIMEOUT_MS,
  SESSION_EVENTS_PAGE_BYTES_MAX,
  SESSION_EVENTS_PAGE_ENVELOPE_MAX,
  SESSION_EVENTS_PAGE_MAX,
  SESSION_EVENT_WIRE_MAX,
  SESSION_HEAD_BODY_MAX,
  SESSION_RPC,
  SESSION_RPC_REQUIRED_MINOR,
  SESSION_SEND_BODY_MAX,
} from '../../src/main/hub/session-wire';

/** 协议包应有（镜像也应有）的 session.* 常量名全集——任一取不到即整文件 skip。 */
const PROTOCOL_CONSTANTS = [
  'SESSION_RPC',
  'SESSION_RPC_REQUIRED_MINOR',
  'SESSION_SEND_BODY_MAX',
  'SESSION_EVENTS_PAGE_MAX',
  'SESSION_EVENTS_PAGE_BYTES_MAX',
  'SESSION_EVENTS_PAGE_ENVELOPE_MAX',
  'SESSION_HEAD_BODY_MAX',
  'SESSION_EVENT_WIRE_MAX',
  'SESSION_AGENTS_MAX',
  'SESSION_EVENTS_FORWARD_TIMEOUT_MS',
  'SESSION_CONTROL_FORWARD_TIMEOUT_MS',
] as const;

type ProtocolModule = Record<string, unknown>;

const hubProtocolRequire = createRequire(`${__dirname}/../../src/main/hub/`);
const protocol = hubProtocolRequire('momo-hub-protocol') as unknown as ProtocolModule;
const missing = PROTOCOL_CONSTANTS.filter((name) => protocol[name] === undefined);

if (missing.length > 0) {
  console.info(
    `session-wire 同步锁跳过：当前 pin 的 momo-hub-protocol 未导出 session.* 常量（缺 ${missing.length} 项），协议包升到 1.15 后本锁自动生效`,
  );
}

describe.skipIf(missing.length > 0)('session-wire 镜像与 momo-hub-protocol 同步（协议 1.15）', () => {
  it('既有五常量逐项一致（RPC 名单 / 版本门 / 正文与分页上限）', () => {
    expect(protocol.SESSION_RPC_REQUIRED_MINOR).toBe(SESSION_RPC_REQUIRED_MINOR);
    expect(protocol.SESSION_SEND_BODY_MAX).toBe(SESSION_SEND_BODY_MAX);
    expect(protocol.SESSION_EVENTS_PAGE_MAX).toBe(SESSION_EVENTS_PAGE_MAX);
    expect(protocol.SESSION_EVENTS_PAGE_BYTES_MAX).toBe(SESSION_EVENTS_PAGE_BYTES_MAX);
  });

  it('四个线上上限常量逐项一致（信封预算 / 头正文 / 单事件 / 成员清单）', () => {
    expect(protocol.SESSION_EVENTS_PAGE_ENVELOPE_MAX).toBe(SESSION_EVENTS_PAGE_ENVELOPE_MAX);
    expect(protocol.SESSION_HEAD_BODY_MAX).toBe(SESSION_HEAD_BODY_MAX);
    expect(protocol.SESSION_EVENT_WIRE_MAX).toBe(SESSION_EVENT_WIRE_MAX);
    expect(protocol.SESSION_AGENTS_MAX).toBe(SESSION_AGENTS_MAX);
  });

  it('两个转发超时常量逐项一致（events 30s / send·stop 15s）', () => {
    expect(protocol.SESSION_EVENTS_FORWARD_TIMEOUT_MS).toBe(SESSION_EVENTS_FORWARD_TIMEOUT_MS);
    expect(protocol.SESSION_CONTROL_FORWARD_TIMEOUT_MS).toBe(SESSION_CONTROL_FORWARD_TIMEOUT_MS);
  });

  it('SESSION_RPC 三个方法名逐字一致', () => {
    const remote = protocol.SESSION_RPC as Record<string, unknown> | undefined;
    expect(remote?.send).toBe(SESSION_RPC.send);
    expect(remote?.stop).toBe(SESSION_RPC.stop);
    expect(remote?.events).toBe(SESSION_RPC.events);
  });
});
