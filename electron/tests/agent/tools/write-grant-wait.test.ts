// electron/tests/agent/tools/write-grant-wait.test.ts
// 写门控结果文案（Phase 1）：旧等待循环 / write-grant-denied 订阅已退役，本模块只保留
// denied / timeout 两个统一文案（bash 写门控与文件工具权限闸共用）。
import { describe, it, expect } from 'vitest';
import * as waitModule from '../../../src/main/agent/tools/write-grant-wait';
import {
  formatWriteDeniedResult,
  formatWriteTimeoutResult,
} from '../../../src/main/agent/tools/write-grant-wait';

describe('写门控文案与旧等待循环退役', () => {
  it('formatWriteDeniedResult 逐字（spec §7）', () => {
    expect(formatWriteDeniedResult(['/a', '/b'])).toBe(
      '用户已拒绝授权（目录：/a、/b）。请勿重试同一目标；如确需写入请与用户协商其他方案。',
    );
    expect(formatWriteDeniedResult([])).toBe(
      '用户已拒绝授权（目录：未能定位）。请勿重试同一目标；如确需写入请与用户协商其他方案。',
    );
  });

  it('formatWriteTimeoutResult 文案含超时成因与目录', () => {
    const text = formatWriteTimeoutResult(['/ws/out']);
    expect(text).toContain('授权等待超时');
    expect(text).toContain('/ws/out');
    expect(formatWriteTimeoutResult([])).toContain('未能定位');
  });

  it('模块只导出两个文案函数（旧 waitForWriteGrant / notifyWriteGrantDenied / __clearDeniedWaitersForTest 已移除）', () => {
    expect(Object.keys(waitModule).sort()).toEqual([
      'formatWriteDeniedResult',
      'formatWriteTimeoutResult',
    ]);
  });
});
