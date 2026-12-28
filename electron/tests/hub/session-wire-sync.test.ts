// electron/tests/hub/session-wire-sync.test.ts
//
// session-wire 镜像 ↔ momo-hub-protocol 协议包同步锁（hub 1.15 任务 4）——pin 升到
// 提供 session.* 常量的协议版本后自动生效：逐项核对镜像常量与协议包导出值，名字或
// 数值任一漂移即红（studio 镜像按设计稿与 hub 侧协议文件逐字对齐）。
//
// skip 严格等价于「pin 的协议版本早于 1.15」（hub 1.15 任务 9a 收口）：按协议包自报的
// PROTOCOL_VERSION 判（decideSyncLockMode，major、minor 字典序）。当前 pin（v0.7.7 / 协议 1.14.0）
// 不带任何 session.* 导出，整个文件 skip 并 console.info 一行说明（列出缺的名字）；不早于 1.15
// 却缺导出 → 抛错（pin 与协议包内容不一致，不再被 skip 掩盖）。判定本身由文末一组不随 pin
// 跳过的用例把守——否则「该 fail」那条分支在升 pin 之前从未被跑到过。
//
// 探测方式：同步 require 协议包实装 dist（引法同 protocol-pin.test.ts 的 hubDirRequire），
// 取不到的导出就是 undefined、不会抛。仓纪律「协议引用一律经 hub/protocol.ts」约束的是产品
// 消费面；本锁与 protocol-pin.test.ts 同类，探测的是 pin 实装本身，直接从包名取。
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

/** 协议包应有（镜像也应有）的 session.* 常量名全集。 */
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

/** session.* 进协议的版本（1.15.0）——本锁的启停按「pin 是否早于它」判（写字面量而不取镜像常量：本锁验的正是镜像）。 */
const SESSION_RPC_INTRODUCED_VERSION = { major: 1, minor: 15 } as const;

type ProtocolModule = Record<string, unknown>;

type SyncLockMode = 'run' | 'skip' | 'fail';

/**
 * 同步锁的启停判定。skip 只在「协议包自报的版本早于 1.15」时成立——严格等价于 pin < 1.15
 * （按 major、minor 字典序比：major 跳到 2 不算更旧）；其余情形缺导出即 fail（自报版本读不到 /
 * 不成形时不下「pin < 1.15」的结论，同样不 skip）。
 */
function decideSyncLockMode(protoVer: unknown, missing: readonly string[]): SyncLockMode {
  const m = typeof protoVer === 'string' ? /^(\d+)\.(\d+)/.exec(protoVer) : null;
  if (m !== null) {
    const major = Number(m[1]);
    const minor = Number(m[2]);
    const introduced = SESSION_RPC_INTRODUCED_VERSION;
    if (major < introduced.major || (major === introduced.major && minor < introduced.minor)) return 'skip';
  }
  return missing.length > 0 ? 'fail' : 'run';
}

const hubProtocolRequire = createRequire(`${__dirname}/../../src/main/hub/`);
const protocol = hubProtocolRequire('momo-hub-protocol') as unknown as ProtocolModule;
const missing = PROTOCOL_CONSTANTS.filter((name) => protocol[name] === undefined);
const lockMode = decideSyncLockMode(protocol.PROTOCOL_VERSION, missing);

if (lockMode === 'fail') {
  throw new Error(
    `session-wire 同步锁：当前 pin 的 momo-hub-protocol 自报协议版本 ${String(protocol.PROTOCOL_VERSION)}`
    + `（不早于 ${SESSION_RPC_INTRODUCED_VERSION.major}.${SESSION_RPC_INTRODUCED_VERSION.minor}）`
    + `却缺 session.* 导出（缺 ${missing.join(', ')}）——pin 与协议包内容不一致，本锁不再跳过`,
  );
}
if (lockMode === 'skip') {
  console.info(
    `session-wire 同步锁跳过：当前 pin 的 momo-hub-protocol 自报协议版本 ${String(protocol.PROTOCOL_VERSION)}`
    + `（早于 ${SESSION_RPC_INTRODUCED_VERSION.major}.${SESSION_RPC_INTRODUCED_VERSION.minor}），`
    + `未导出 session.* 常量（缺 ${missing.join(', ')}）`
    + `；协议包升到 ${SESSION_RPC_INTRODUCED_VERSION.major}.${SESSION_RPC_INTRODUCED_VERSION.minor} 后本锁自动生效`,
  );
}

describe.skipIf(lockMode !== 'run')('session-wire 镜像与 momo-hub-protocol 同步（协议 1.15）', () => {
  it('既有四常量逐项一致（版本门 / 正文上限 / 分页条数与分页字节上限）', () => {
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

  it('SESSION_RPC 的键集与三个方法名逐字一致（多一个键 / 少一个键 / 改名都红）', () => {
    expect(protocol.SESSION_RPC).toStrictEqual(SESSION_RPC);
  });
});

// 判定本身的锁——不随 pin 跳过：skip 必须严格等价于「pin 的协议版本早于 1.15」
describe('session-wire 同步锁的启停判定（hub 1.15 任务 9a）', () => {
  const cases: Array<{ protoVer: unknown; missing: string[]; expected: SyncLockMode; note: string }> = [
    { protoVer: '1.14.0', missing: ['SESSION_RPC'], expected: 'skip', note: 'pin < 1.15 且缺导出 → skip（当前 pin 的情形）' },
    { protoVer: '1.14.0', missing: [], expected: 'skip', note: 'pin < 1.15 即使导出齐全也 skip（本锁只为 1.15 起的常量而设）' },
    { protoVer: '1.9', missing: ['SESSION_RPC'], expected: 'skip', note: '两位版本串照常取 minor' },
    { protoVer: '0.20.0', missing: ['SESSION_RPC'], expected: 'skip', note: 'major 更小 → 更旧 → skip' },
    { protoVer: '1.15.0', missing: [], expected: 'run', note: 'pin ≥ 1.15 且导出齐全 → run' },
    { protoVer: '1.16.3', missing: [], expected: 'run', note: '更高的 minor 同样 run' },
    { protoVer: '2.0.0', missing: [], expected: 'run', note: 'major 跳版不算更旧（按 major、minor 字典序比）→ run' },
    { protoVer: '1.15.0', missing: ['SESSION_RPC'], expected: 'fail', note: 'pin ≥ 1.15 却缺导出 → fail（此前被 skip 掩盖）' },
    { protoVer: '2.0.0', missing: ['SESSION_RPC'], expected: 'fail', note: 'major 跳版、minor 是 0 也不算更旧 → 缺导出即 fail' },
    { protoVer: undefined, missing: ['SESSION_RPC'], expected: 'fail', note: '协议包不自报版本且缺导出 → 不下结论、fail' },
    { protoVer: 'not-a-version', missing: ['SESSION_RPC'], expected: 'fail', note: '版本串不成形且缺导出 → fail' },
  ];

  it.each(cases)('自报 $protoVer、缺 $missing → $expected（$note）', ({ protoVer, missing: missingNames, expected }) => {
    expect(decideSyncLockMode(protoVer, missingNames)).toBe(expected);
  });
});
