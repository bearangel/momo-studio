// electron/tests/window-close-protocol.test.ts
//
// 关闭询问线协议叶子（spec 2026-12-29-system-tray §5.6）：通道名常量逐字 + 回答
// 解析的四条中文错误与判定顺序。纯逻辑，无任何 mock。
import { describe, it, expect } from 'vitest';
import {
  WINDOW_CLOSE_REQUESTED_CHANNEL,
  WINDOW_RESOLVE_CLOSE_CHANNEL,
  parseCloseAnswer,
} from '../src/main/window-close-protocol';

describe('window-close-protocol', () => {
  it('两个通道名常量逐字正确', () => {
    expect(WINDOW_CLOSE_REQUESTED_CHANNEL).toBe('window:closeRequested');
    expect(WINDOW_RESOLVE_CLOSE_CHANNEL).toBe('window:resolveClose');
  });

  it('parseCloseAnswer：合法输入原样返回；四种非法各抛对应中文文案', () => {
    // 合法输入原样返回（三个 action 各验一遍 + remember 两态）
    expect(parseCloseAnswer({ requestId: 3, action: 'tray', remember: true })).toEqual({
      requestId: 3,
      action: 'tray',
      remember: true,
    });
    expect(parseCloseAnswer({ requestId: 0, action: 'quit', remember: false })).toEqual({
      requestId: 0,
      action: 'quit',
      remember: false,
    });
    expect(parseCloseAnswer({ requestId: 12, action: 'cancel', remember: true })).toEqual({
      requestId: 12,
      action: 'cancel',
      remember: true,
    });

    // 非对象（含字符串 / null / 数字）
    expect(() => parseCloseAnswer('nope')).toThrow('关闭询问的回答格式不正确');
    expect(() => parseCloseAnswer(null)).toThrow('关闭询问的回答格式不正确');
    expect(() => parseCloseAnswer(42)).toThrow('关闭询问的回答格式不正确');

    // action 非法
    expect(() => parseCloseAnswer({ requestId: 1, action: 'minimize', remember: true })).toThrow(
      'action 只支持 tray / quit / cancel',
    );
    expect(() => parseCloseAnswer({ requestId: 1, remember: true })).toThrow(
      'action 只支持 tray / quit / cancel',
    );

    // requestId 非有限数（含非数字类型）
    expect(() => parseCloseAnswer({ requestId: Number.NaN, action: 'tray', remember: true })).toThrow(
      'requestId 非法',
    );
    expect(() => parseCloseAnswer({ requestId: Number.POSITIVE_INFINITY, action: 'tray', remember: true })).toThrow(
      'requestId 非法',
    );
    expect(() => parseCloseAnswer({ requestId: '1', action: 'tray', remember: true })).toThrow(
      'requestId 非法',
    );

    // remember 非布尔（含缺省）
    expect(() => parseCloseAnswer({ requestId: 1, action: 'tray', remember: 'yes' })).toThrow(
      'remember 非法',
    );
    expect(() => parseCloseAnswer({ requestId: 1, action: 'tray' })).toThrow('remember 非法');

    // 判定顺序：多个字段同时非法时按「非对象 → action → requestId → remember」报第一处
    expect(() => parseCloseAnswer({})).toThrow('action 只支持 tray / quit / cancel');
    expect(() => parseCloseAnswer({ action: 'tray' })).toThrow('requestId 非法');
  });
});
