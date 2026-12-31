// electron/tests/hub/session-wire-sync.test.ts
//
// session-wire 镜像 ↔ momo-hub-protocol 协议包同步锁（hub 1.15 任务 4）——pin 升到
// 提供 session.* 常量的协议版本后自动生效：逐项核对镜像常量与协议包导出值，名字或
// 数值任一漂移即红（studio 镜像按设计稿与 hub 侧协议文件逐字对齐）。
//
// 按协议 minor 拆面（远端会话步 2 + 步 3 设计 §4.2）：镜像先于 pin 落 1.16 面（四个新
// 方法、三个 SESSION_OPEN_* 常量、两个事件名），同步锁随之拆成「1.15 面（send / stop /
// events 与既有常量——pin ≥ 1.15 即 run）」与「1.16 面（四新方法与新常量与事件名——
// protocolSupports(自报版本, 16) 才 run，pin 未升时整组 skip，升到 #v0.7.9 后自动生效）」；
// 另有一组「本地镜像的 1.16 面常量值锁」不依赖协议包、不随 pin skip——pin 未升的窗口里
// 镜像值也有人看着。
//
// 1.15 面的 skip 严格等价于「pin 的协议版本早于 1.15」（hub 1.15 任务 9a 收口）：按协议包自报的
// PROTOCOL_VERSION 判（decideSyncLockMode，major、minor 字典序）。pin 早于 1.15 时 1.15 面整组
// skip 并 console.info 一行说明（列出缺的名字）；不早于 1.15 却缺导出 → 抛错（pin 与协议包内容
// 不一致，不再被 skip 掩盖）。判定本身由文末一组不随 pin 跳过的用例把守——否则「该 fail」那条
// 分支在升 pin 之前从未被跑到过。
//
// 探测方式：同步 require 协议包实装 dist（引法同 protocol-pin.test.ts 的 hubDirRequire），
// 取不到的导出就是 undefined、不会抛。仓纪律「协议引用一律经 hub/protocol.ts」约束的是产品
// 消费面；本锁与 protocol-pin.test.ts 同类，探测的是 pin 实装本身，直接从包名取。
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import {
  SESSION_AGENTS_MAX,
  SESSION_CONTROL_FORWARD_TIMEOUT_MS,
  SESSION_EVENT_NAMES,
  SESSION_EVENTS_FORWARD_TIMEOUT_MS,
  SESSION_EVENTS_PAGE_BYTES_MAX,
  SESSION_EVENTS_PAGE_ENVELOPE_MAX,
  SESSION_EVENTS_PAGE_MAX,
  SESSION_EVENT_WIRE_MAX,
  SESSION_HEAD_BODY_MAX,
  SESSION_INTERVENTIONS_REQUIRED_MINOR,
  SESSION_OPEN_MEMBERS_MAX,
  SESSION_OPEN_TITLE_MAX,
  SESSION_OPEN_WORKSPACE_MAX,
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

/** 协议包导出的窄化读取（对象形态 → 键值记录；缺导出 / 非对象 → undefined）。 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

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

// ── 1.16 面的启停判定（按协议 minor 拆面）──
//
// 协议包的 protocolSupports 自报版本支持 minor 16 才 run；其余情形（旧 pin / 版本串不成形 /
// 探测不到 protocolSupports）整组 skip。skip 的口径不需要 fail 兜底：真升到 ≥ 1.16 的包上，
// 缺键 / 缺常量会让面内的逐值比较自己红（undefined ≠ 期望值）——不存在「被 skip 掩盖的
// 漂移」。protocolSupports 探测不到时按不支持处理并留一行说明（它远早于 session.* 的
// 1.15 就在协议包里，任何带 1.16 面的包必然带它；这个分支实际不可达，防御性留着）。

/** 协议包的 protocolSupports 实装（探测不到 → null）。 */
const protocolSupportsOf =
  typeof protocol.protocolSupports === 'function'
    ? (protocol.protocolSupports as (peerVersion: string, requiredMinor: number) => boolean)
    : null;

/** 1.16 面（session.open / intervene / interventions / answer 与配套常量、事件名）进协议的 minor。 */
const SESSION_OPEN_INTRODUCED_MINOR = 16;

/** 1.16 面启停：只看协议包自报版本——支持 minor 16 → run，否则 skip（pin 未升到提供 1.16 面的版本时整组 skip）。 */
function decideFace16Mode(): 'run' | 'skip' {
  if (protocolSupportsOf === null || typeof protocol.PROTOCOL_VERSION !== 'string') return 'skip';
  return protocolSupportsOf(protocol.PROTOCOL_VERSION, SESSION_OPEN_INTRODUCED_MINOR) ? 'run' : 'skip';
}

const face16Mode = decideFace16Mode();

if (face16Mode === 'skip') {
  console.info(
    `session-wire 同步锁 1.16 面跳过：当前 pin 的 momo-hub-protocol 自报协议版本 ${String(protocol.PROTOCOL_VERSION)}`
    + `（protocolSupports ${protocolSupportsOf === null ? '探测不到，视为' : '探测结果'}不支持 minor ${SESSION_OPEN_INTRODUCED_MINOR}）`
    + `，session.open / intervene / interventions / answer 与配套常量、事件名无从核对`
    + `；协议包升到提供 1.16 面的版本后本组自动生效`,
  );
}

describe.skipIf(lockMode !== 'run')('session-wire 镜像与 momo-hub-protocol 同步（1.15 面：send / stop / events 与既有常量）', () => {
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

  it('SESSION_RPC 的三个老方法名逐字一致（1.15 面只比 send / stop / events——镜像的四个新方法在 1.16 面比）', () => {
    const protoRpc = asRecord(protocol.SESSION_RPC);
    expect(protoRpc?.send).toBe(SESSION_RPC.send);
    expect(protoRpc?.stop).toBe(SESSION_RPC.stop);
    expect(protoRpc?.events).toBe(SESSION_RPC.events);
  });
});

describe.skipIf(face16Mode !== 'run')('session-wire 镜像与 momo-hub-protocol 同步（1.16 面：open / intervene / interventions / answer）', () => {
  it('SESSION_RPC 的四个新方法名与协议包逐值一致', () => {
    const protoRpc = asRecord(protocol.SESSION_RPC);
    expect(protoRpc?.open).toBe(SESSION_RPC.open);
    expect(protoRpc?.intervene).toBe(SESSION_RPC.intervene);
    expect(protoRpc?.interventions).toBe(SESSION_RPC.interventions);
    expect(protoRpc?.answer).toBe(SESSION_RPC.answer);
    // 键集精确（恢复拆面前整体 toStrictEqual 的强度：协议包多一个键也红）
    expect(Object.keys(protoRpc ?? {}).sort()).toStrictEqual(Object.keys(SESSION_RPC).sort());
  });

  it('三个 session.open 线上上限常量与协议包逐值一致', () => {
    expect(protocol.SESSION_OPEN_TITLE_MAX).toBe(SESSION_OPEN_TITLE_MAX);
    expect(protocol.SESSION_OPEN_WORKSPACE_MAX).toBe(SESSION_OPEN_WORKSPACE_MAX);
    expect(protocol.SESSION_OPEN_MEMBERS_MAX).toBe(SESSION_OPEN_MEMBERS_MAX);
  });

  it('四个新方法的门槛常量与协议包逐值一致（小修 D——hub 侧没有同名常量，门槛登记在 METHOD_REQUIRED_MINOR[RPC.session.*]）', () => {
    // pin 升到 v0.7.9 后本面首次实跑：hub 协议包不导出 SESSION_INTERVENTIONS_REQUIRED_MINOR，
    // 门槛的权威表示是 METHOD_REQUIRED_MINOR[RPC.session.<方法>]（src/methods.ts）——四个新方法都是 16
    const methodMinor = asRecord(protocol.METHOD_REQUIRED_MINOR);
    const rpc = asRecord(protocol.RPC);
    const sessionRpc = asRecord(rpc?.session);
    expect(methodMinor?.[String(sessionRpc?.interventions)]).toBe(SESSION_INTERVENTIONS_REQUIRED_MINOR);
    expect(methodMinor?.[String(sessionRpc?.open)]).toBe(SESSION_INTERVENTIONS_REQUIRED_MINOR);
    expect(methodMinor?.[String(sessionRpc?.intervene)]).toBe(SESSION_INTERVENTIONS_REQUIRED_MINOR);
    expect(methodMinor?.[String(sessionRpc?.answer)]).toBe(SESSION_INTERVENTIONS_REQUIRED_MINOR);
  });

  it('两个事件名与协议包 EVT 逐值一致（键名照 hub 侧 EVT：sessionIntervention / sessionInterventionAnswered）', () => {
    const evt = asRecord(protocol.EVT);
    expect(evt?.sessionIntervention).toBe(SESSION_EVENT_NAMES.intervention);
    expect(evt?.sessionInterventionAnswered).toBe(SESSION_EVENT_NAMES.interventionAnswered);
  });
});

// 本地镜像的 1.16 面常量值锁——不依赖协议包、不随 pin skip：pin 未升的窗口里（协议包
// 还是 1.15.0、1.16 面整组 skip），镜像自身的值也有人看着；pin 升级后与上面 1.16 面的
// 协议包逐值比较互为补充（本地锁防止「镜像自己先漂」，协议面锁防止「与 hub 侧漂」）。
describe('session-wire 本地镜像的 1.16 面常量值锁（不依赖协议包）', () => {
  it('三个 session.open 线上上限常量为协议 1.16.0 的定值', () => {
    expect(SESSION_OPEN_TITLE_MAX).toBe(200);
    expect(SESSION_OPEN_WORKSPACE_MAX).toBe(255);
    expect(SESSION_OPEN_MEMBERS_MAX).toBe(8);
  });

  it('session.interventions 的门槛常量为 16（小修 D——登记进本地值锁，窗口期有人看着）', () => {
    expect(SESSION_INTERVENTIONS_REQUIRED_MINOR).toBe(16);
  });

  it('SESSION_RPC 恰为七个键、方法名逐键一致（多一个键 / 少一个键 / 改名都红）', () => {
    expect(Object.keys(SESSION_RPC).sort()).toStrictEqual([
      'answer',
      'events',
      'intervene',
      'interventions',
      'open',
      'send',
      'stop',
    ]);
    expect(SESSION_RPC.send).toBe('session.send');
    expect(SESSION_RPC.stop).toBe('session.stop');
    expect(SESSION_RPC.events).toBe('session.events');
    expect(SESSION_RPC.open).toBe('session.open');
    expect(SESSION_RPC.intervene).toBe('session.intervene');
    expect(SESSION_RPC.interventions).toBe('session.interventions');
    expect(SESSION_RPC.answer).toBe('session.answer');
  });

  it('两个事件名镜像逐字一致（pin 未升前的本地单源——hub 侧 EVT.sessionIntervention{,Answered} 同值）', () => {
    expect(SESSION_EVENT_NAMES.intervention).toBe('session.intervention');
    expect(SESSION_EVENT_NAMES.interventionAnswered).toBe('session.interventionAnswered');
  });
});

// 判定本身的锁——不随 pin 跳过：skip 必须严格等价于「pin 的协议版本早于 1.15」
describe('session-wire 同步锁的启停判定（hub 1.15 任务 9a）', () => {
  const cases: Array<{ protoVer: unknown; missing: string[]; expected: SyncLockMode; note: string }> = [
    { protoVer: '1.14.0', missing: ['SESSION_RPC'], expected: 'skip', note: 'pin < 1.15 且缺导出 → skip' },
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
