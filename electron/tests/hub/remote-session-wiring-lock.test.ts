// electron/tests/hub/remote-session-wiring-lock.test.ts
//
// hub 接线源码读取型锁（远端会话 · 步 1 任务 8b；先例 tests/agent/runner-lookup-lock.test.ts）：
//   - hub/index.ts：onEvent 的 EVT.taskProgress 分支先回写投影再调引擎 onProgress
//     （fire-and-forget 挂 catch）；EVT.nodeOnline 分支调 onNodeOnline（在 presenceSeed
//     upsert 之后——nodeOnline 端口读的就是它）；onHelloSnapshot 里调 onHubOnline
//     （整个 onStateChange 回调块都不调它——那时在线节点快照还没到）；stopHub 里
//     destroy 引擎；EVT.viewAppended 既有广播保留
//   - hub/index.ts 导出 remoteSessionEngine()（Task 9 的 IPC 装配取用）
//   - remote-session-engine-ports.ts 与 remote-session-engine.ts 都不 import
//     hub/index、electron（防静态导入环 / 子进程静态图混入 electron）
// 只读源码不运行代码；注释剥离后再匹配（注释里提到名字不算数）。
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const HUB_DIR = path.resolve(__dirname, '../../src/main/hub');
const HUB_INDEX = path.join(HUB_DIR, 'index.ts');
const PORTS_FILE = path.join(HUB_DIR, 'remote-session-engine-ports.ts');
const ENGINE_FILE = path.join(HUB_DIR, 'remote-session-engine.ts');
const SESSION_SERVER_PORTS_FILE = path.join(HUB_DIR, 'session-server-ports.ts');

/**
 * 去注释并保留字符位置（换行保留、注释字符换空格）：只在 code 态里扫
 * `//` / `/* *\/`，跳过单 / 双引号与模板串里的同形字符。行号与偏移不变，
 * 便于按索引截块并把断言落在代码上而不是注释上。
 */
function stripComments(src: string): string {
  let out = '';
  let i = 0;
  let mode: 'code' | 'line' | 'block' | 'single' | 'double' | 'template' = 'code';
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (mode === 'code') {
      if (ch === '/' && next === '/') {
        mode = 'line';
        out += '  ';
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        mode = 'block';
        out += '  ';
        i += 2;
        continue;
      }
      if (ch === "'") mode = 'single';
      else if (ch === '"') mode = 'double';
      else if (ch === '`') mode = 'template';
      out += ch;
      i += 1;
      continue;
    }
    if (mode === 'line') {
      if (ch === '\n') {
        mode = 'code';
        out += '\n';
      } else {
        out += ' ';
      }
      i += 1;
      continue;
    }
    if (mode === 'block') {
      if (ch === '*' && next === '/') {
        mode = 'code';
        out += '  ';
        i += 2;
        continue;
      }
      out += ch === '\n' ? '\n' : ' ';
      i += 1;
      continue;
    }
    // 字符串态：转义对原样保留，遇到同种引号结束；内容不参与注释形态判断
    if (ch === '\\' && next !== undefined) {
      out += ch + next;
      i += 2;
      continue;
    }
    if (
      (mode === 'single' && ch === "'") ||
      (mode === 'double' && ch === '"') ||
      (mode === 'template' && ch === '`')
    ) {
      mode = 'code';
    }
    out += ch;
    i += 1;
  }
  return out;
}

function readCode(file: string): string {
  return stripComments(fs.readFileSync(file, 'utf8'));
}

/** 从 `{` 起按花括号计数截出整块（含首尾花括号）；找不到 → 空串 */
function braceBlock(code: string, openBrace: number): string {
  if (openBrace < 0) return '';
  let depth = 0;
  for (let i = openBrace; i < code.length; i += 1) {
    if (code[i] === '{') depth += 1;
    else if (code[i] === '}') {
      depth -= 1;
      if (depth === 0) return code.slice(openBrace, i + 1);
    }
  }
  return '';
}

/** 截出 needle 之后紧跟的第一个 `{` 起的花括号块；找不到 → 空串 */
function blockAfter(code: string, needle: string, from = 0): string {
  const at = code.indexOf(needle, from);
  if (at < 0) return '';
  const open = code.indexOf('{', at + needle.length);
  return braceBlock(code, open);
}

/** 收集源码里的导入 / 动态导入 / require 模块说明符 */
function moduleSpecifiers(code: string): string[] {
  const specs: string[] = [];
  const patterns = [
    /\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const m of code.matchAll(pattern)) {
      const spec = m[1];
      if (spec !== undefined) specs.push(spec);
    }
  }
  return specs;
}

/** 禁用说明符：electron 本体 / hub/index（含同目录的 './index'） */
function isForbiddenSpecifier(spec: string): boolean {
  const s = spec.replace(/\\/g, '/');
  if (s === 'electron' || s.startsWith('electron/')) return true;
  if (s === './index' || s === './hub/index' || s.endsWith('/hub/index')) return true;
  return false;
}

describe('hub/index.ts 事件接线', () => {
  const code = readCode(HUB_INDEX);

  it('EVT.taskProgress 分支：handleProgress 之后以 fire-and-forget 调 onProgress(p.taskId, p.sessionId) 并挂 catch', () => {
    const block = blockAfter(code, 'if (evt.method === EVT.taskProgress)');
    expect(block).not.toBe('');
    const handleAt = block.indexOf('ensureDelegationSync().handleProgress(');
    expect(handleAt).toBeGreaterThanOrEqual(0);
    expect(block).toMatch(/remoteSessionEngine\(\)/);
    expect(block).toMatch(
      /\.onProgress\(\s*p\.taskId\s*,\s*p\.sessionId\s*\)\s*\.catch\(/,
    );
    expect(block.indexOf('.onProgress(')).toBeGreaterThan(handleAt);
  });

  it('EVT.nodeOnline 分支：在 presenceSeed upsert 之后调 onNodeOnline(p.nodeId)', () => {
    const block = blockAfter(code, 'if (evt.method === EVT.nodeOnline)');
    expect(block).not.toBe('');
    const upsertAt = block.indexOf('presenceSeed = [');
    expect(upsertAt).toBeGreaterThanOrEqual(0);
    expect(block).toMatch(/remoteSessionEngine\(\)\.onNodeOnline\(\s*p\.nodeId\s*\)/);
    expect(block.indexOf('.onNodeOnline(')).toBeGreaterThan(upsertAt);
  });

  it('group.changed：在桥 renderer（bridgeGroupChanged）之后、以 evt.method === EVT.groupChanged 为条件调 onGroupChanged(groupId)，包在同步异常守卫里（复验残留 D5，hub 1.15 Task 13）；事件所属的组按「是字符串才带」交给引擎（整分支终审修复波 S5）', () => {
    const bridgeAt = code.indexOf('bridgeGroupChanged(evt, broadcast)');
    expect(bridgeAt).toBeGreaterThanOrEqual(0);
    const guardAt = code.search(/safelyRunRemoteSessionHook\([^\n]*remoteSessionEngine\(\)\.onGroupChanged\(/);
    expect(guardAt).toBeGreaterThan(bridgeAt);
    // 以 group.changed 事件为条件（不是每个 hub 事件都触发）
    const block = blockAfter(code, 'evt.method === EVT.groupChanged');
    expect(block).not.toBe('');
    // 守卫包住的那一次调用带着事件所属的组：载荷里的 groupId 是字符串才带（异形载荷不带）
    expect(block).toMatch(/safelyRunRemoteSessionHook\([^\n]*remoteSessionEngine\(\)\.onGroupChanged\(changedGroupId\)/);
    expect(block).toMatch(/const changedGroupId = typeof p\.groupId === 'string' \? p\.groupId : undefined;/);
    // 引擎接口上有这个入口（可选的 groupId 参数）、实现里返回的对象带它（接线与实现两头都在）
    const engineCode = readCode(ENGINE_FILE);
    expect(engineCode).toMatch(/onGroupChanged\(groupId\?: string\): void;/);
    // 实现体按组过滤：带了 groupId 就跳过别的组的绑定（事件不带时维持处理全部）
    const implAt = engineCode.indexOf('function onGroupChanged(groupId?: string): void {');
    expect(implAt).toBeGreaterThanOrEqual(0);
    const impl = braceBlock(engineCode, engineCode.indexOf('{', implAt));
    expect(impl).toMatch(/if \(groupId !== undefined && binding\.groupId !== groupId\) continue;/);
    const finalReturnAt = engineCode.lastIndexOf('\n  return {');
    expect(finalReturnAt).toBeGreaterThanOrEqual(0);
    expect(braceBlock(engineCode, finalReturnAt + '\n  return '.length)).toMatch(/(^|\s)onGroupChanged,/);
  });

  it('onHelloSnapshot 回调体：在 presenceSeed 写入与 broadcastPresenceSeed 之后调 onHubOnline()', () => {
    // client 先 setState('online') 再回调 onHelloSnapshot——快照到达才是对端在线
    // 集合就绪的时刻（onStateChange 的 online 分支里 nodeOnline(对端) 恒假）。
    const block = blockAfter(code, 'onHelloSnapshot(nodes)');
    expect(block).not.toBe('');
    const seedAt = block.indexOf('presenceSeed = ');
    const broadcastAt = block.indexOf('broadcastPresenceSeed(presenceSeed)');
    expect(seedAt).toBeGreaterThanOrEqual(0);
    expect(broadcastAt).toBeGreaterThan(seedAt);
    expect(block).toMatch(/remoteSessionEngine\(\)\.onHubOnline\(\)/);
    expect(block.indexOf('.onHubOnline(')).toBeGreaterThan(broadcastAt);
    // 仍包在同步异常守卫里（hub 事件分发不因引擎失败而中断）
    expect(block).toMatch(/safelyRunRemoteSessionHook\([^\n]*remoteSessionEngine\(\)\.onHubOnline\(\)/);
  });

  it('整个 onStateChange 回调块都不调 onHubOnline()（那时在线节点快照还没到）', () => {
    const stateAt = code.indexOf('onStateChange(state');
    expect(stateAt).toBeGreaterThanOrEqual(0);
    const callbackBlock = blockAfter(code, 'onStateChange(state');
    expect(callbackBlock).not.toBe('');
    expect(callbackBlock).not.toMatch(/onHubOnline/);
  });

  it('stopHub 里 destroy 引擎', () => {
    const stopBlock = blockAfter(code, 'export function stopHub(): void');
    expect(stopBlock).not.toBe('');
    expect(stopBlock).toMatch(/remoteSessionEngine[\w()]*\s*\??\.destroy\(\)/);
  });

  it('initHub 里 bootRemoteSessionChildSide fire-and-forget（void 调用带 .catch，不挡 startClient）', () => {
    const at = code.indexOf('void bootRemoteSessionChildSide()');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(code.slice(at, at + 120)).toMatch(
      /^void bootRemoteSessionChildSide\(\)\s*\.catch\(/,
    );
  });

  it('handleHubRequest 的 session.* 分支：分发前 await loadRemoteSessionChildDeps()', () => {
    const block = blockAfter(
      code,
      '(Object.values(SESSION_RPC) as readonly string[]).includes(req.method)',
    );
    expect(block).not.toBe('');
    const loadAt = block.indexOf('await loadRemoteSessionChildDeps()');
    expect(loadAt).toBeGreaterThanOrEqual(0);
    expect(block.indexOf('handleSessionRequest')).toBeGreaterThan(loadAt);
  });

  it('EVT.viewAppended 的既有 hub:viewAppended 广播原样保留', () => {
    expect(code).toMatch(/evt\.method === EVT\.viewAppended/);
    expect(code).toContain("broadcast('hub:viewAppended'");
  });

  it('导出 remoteSessionEngine()（模块级懒构造）并经装配点传入 hub 能力', () => {
    expect(code).toMatch(/export function remoteSessionEngine\(\)\s*:\s*RemoteSessionEngine/);
    const factory = blockAfter(code, 'export function remoteSessionEngine()');
    expect(factory).toMatch(/createRemoteSessionEngine\(\s*createRemoteSessionEnginePorts\(/);
    expect(factory).toMatch(/clientState\s*:/);
    expect(factory).toMatch(/hubRequest\s*:/);
    expect(factory).toMatch(/nodeOnline\s*:/);
    expect(factory).toMatch(/hubProtoVer\s*:/);
    expect(factory).toContain('hubGetStatus().hubProtoVer');
    // 模块级实例变量（懒构造，不每次新建）
    expect(code).toMatch(/let\s+remoteSessionEngineInstance\s*:\s*RemoteSessionEngine\s*\|\s*null/);
  });
});

describe('依赖边界（防静态导入环 / electron 进子进程静态图）', () => {
  it('remote-session-engine-ports.ts 不 import hub/index、electron', () => {
    const specs = moduleSpecifiers(readCode(PORTS_FILE));
    expect(specs.length).toBeGreaterThan(0);
    const bad = specs.filter(isForbiddenSpecifier);
    expect(bad, `禁止的导入：${bad.join(', ')}`).toEqual([]);
  });

  it('remote-session-engine.ts 不 import hub/index、electron', () => {
    const specs = moduleSpecifiers(readCode(ENGINE_FILE));
    expect(specs.length).toBeGreaterThan(0);
    const bad = specs.filter(isForbiddenSpecifier);
    expect(bad, `禁止的导入：${bad.join(', ')}`).toEqual([]);
  });

  it('session-server-ports.ts 五条重依赖只经动态 import 预加载（不静态成环）', () => {
    const portsCode = readCode(SESSION_SERVER_PORTS_FILE);
    expect(portsCode).toContain('export function loadRemoteSessionChildDeps');
    for (const spec of [
      '../agent/stream-relay',
      '../agent/session-lane',
      '../agent/member-model',
      '../agent/router-bootstrap',
      '../im/session-service',
    ]) {
      let at = portsCode.indexOf(`'${spec}'`);
      expect(at, `缺少重依赖引用：${spec}`).toBeGreaterThanOrEqual(0);
      while (at >= 0) {
        const before = portsCode.slice(Math.max(0, at - 12), at);
        expect(before, `${spec} 只允许动态 import（静态导入会闭合主进程大环）`).toMatch(
          /import\s*\($/,
        );
        at = portsCode.indexOf(`'${spec}'`, at + 1);
      }
    }
  });

  it('hub/index.ts 装配引擎（导入两模块）', () => {
    const specs = moduleSpecifiers(readCode(HUB_INDEX));
    expect(specs).toContain('./remote-session-engine');
    expect(specs).toContain('./remote-session-engine-ports');
  });

  it('生产端口的 ownProtoVer 返回协议包的 PROTOCOL_VERSION（自身版本预检读的是 pin 的版本，不写死数字）', () => {
    // 验收缺陷 D6（2026-12-27）：引擎的自身版本预检只认本机协议包版本——生产端口必须是
    // 协议包导出的 PROTOCOL_VERSION 本身：写死数字会让 pin 升级后预检与协议包脱节
    const portsCode = readCode(PORTS_FILE);
    expect(portsCode).toMatch(/ownProtoVer:\s*\(\)\s*=>\s*PROTOCOL_VERSION\b/);
    expect(portsCode).not.toMatch(/ownProtoVer:\s*\(\)\s*=>\s*['"]/);
    // 经 ./protocol 取（仓纪律：协议引用一律经 hub/protocol.ts）
    expect(moduleSpecifiers(portsCode)).toContain('./protocol');
  });
});
