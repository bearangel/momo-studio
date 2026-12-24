// electron/tests/ipc/preload-open-external-contract.test.ts
//
// 打开外部应用三条通道的跨进程契约锁（2026-12-24 设计 §5.4 / §5.5；终审修复波 I1）。
//
// 做法与同目录 preload-skill-category-contract.test.ts 一致：不起真 Electron，读取
// 两份源码机械比对。preload 运行于 sandbox（window.ts sandbox: true），不能运行时
// 导入主进程模块——通道名只能在 preload 与主进程协议叶子各写一份，任何一端单独
// 改名都必须让本测试变红。
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  OPEN_EXTERNAL_CARD_CHANNEL,
  OPEN_EXTERNAL_REPLY_INVOKE,
  OPEN_EXTERNAL_SETTLED_CHANNEL,
} from '../../src/main/sandbox/open-external-protocol';

function read(rel: string): string {
  return fs.readFileSync(path.join(__dirname, '../../..', rel), 'utf-8');
}

describe('打开外部应用通道跨进程契约（2026-12-24，含 I1 撤回通道）', () => {
  it('三条通道名在协议叶子、preload 与 renderer 类型面逐字一致', () => {
    // 协议叶子的值就是字面量契约（preload 与 types.d.ts 各自写同值字面量）
    expect(OPEN_EXTERNAL_CARD_CHANNEL).toBe('open-external:card');
    expect(OPEN_EXTERNAL_REPLY_INVOKE).toBe('open-external:reply');
    expect(OPEN_EXTERNAL_SETTLED_CHANNEL).toBe('open-external:settled');

    const preloadSrc = read('electron/src/preload/index.ts');
    expect(preloadSrc).toContain(`ipcRenderer.on('${OPEN_EXTERNAL_CARD_CHANNEL}'`);
    expect(preloadSrc).toContain(`invoke('${OPEN_EXTERNAL_REPLY_INVOKE}'`);
    expect(preloadSrc).toContain(`ipcRenderer.on('${OPEN_EXTERNAL_SETTLED_CHANNEL}'`);
    expect(preloadSrc).toContain('onOpenExternalCard:');
    expect(preloadSrc).toContain('replyOpenExternal:');
    expect(preloadSrc).toContain('onOpenExternalSettled:');

    const typesSrc = read('renderer/src/ipc/types.d.ts');
    expect(typesSrc).toContain(
      'onOpenExternalCard(callback: (payload: OpenExternalCardPayload) => void): () => void;',
    );
    expect(typesSrc).toContain(
      'onOpenExternalSettled(callback: (payload: OpenExternalSettledPayload) => void): () => void;',
    );
    expect(typesSrc).toContain('interface OpenExternalSettledPayload');
    expect(typesSrc).toContain('interface OpenExternalCardPayload');
  });
});
