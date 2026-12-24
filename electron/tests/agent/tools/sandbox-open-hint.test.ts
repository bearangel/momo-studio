// electron/tests/agent/tools/sandbox-open-hint.test.ts
// 打开外部应用未获同意时的提示判定（2026-12-24 设计 §5.7 / 附录 A）：
// 叶子模块 sandbox-open-hint 的三条件矩阵（未允许 / 命中签名 / seatbelt tag）与文案逐字锁。
// 三处追加点（前台 / 显式后台握手 / 后台读取）与 run_js 变体的接线锁在各自工具测试里。
import { describe, it, expect } from 'vitest';
import {
  OPEN_DENIED_SIGNATURES,
  OPEN_EXTERNAL_HINT,
  OPEN_EXTERNAL_HINT_RUN_JS,
  hitsOpenDeniedSignature,
  isOpenAllowedTag,
  openHintFor,
} from '../../../src/main/agent/tools/sandbox-open-hint';

const HIT_STDERR =
  'The application Foo.app cannot be opened for an unexpected reason, error=Error Domain=NSOSStatusErrorDomain Code=-10827 "kLSNoExecutableErr: The executable is missing"';

describe('sandbox-open-hint（2026-12-24 设计 §5.7）', () => {
  it('文案逐字（bash 与 run_js 两个变体）', () => {
    expect(OPEN_EXTERNAL_HINT).toBe(
      '打开外部应用需要用户同意（当前未同意）：请调用 request_open_external 申请，或请用户在 设置 › 安全沙箱 中开启。',
    );
    expect(OPEN_EXTERNAL_HINT_RUN_JS).toBe(
      '打开外部应用需要用户同意：请用户在 设置 › 安全沙箱 里开启「始终允许」。',
    );
  });

  it('Task 1 定稿的六条签名逐条命中', () => {
    expect(OPEN_DENIED_SIGNATURES).toEqual([
      'kLSNoExecutableErr',
      'cannot be opened for an unexpected reason',
      'could not be launched because it is corrupt',
      'kLSExecutableIncorrectFormat',
      'No application knows how to open URL',
      'LSCopyApplicationURLsForBundleIdentifier() failed',
    ]);
    for (const sig of OPEN_DENIED_SIGNATURES) {
      expect(hitsOpenDeniedSignature(`前文 ${sig} 后文`), sig).toBe(true);
    }
  });

  it('未允许 + 命中签名 → 返回 OPEN_EXTERNAL_HINT（stderr 与 stdout 都参与命中）', () => {
    expect(openHintFor('seatbelt/net-on', HIT_STDERR, '', 'bash')).toBe(OPEN_EXTERNAL_HINT);
    expect(openHintFor('seatbelt/net-off', '', 'kLSExecutableIncorrectFormat: No compatible executable was found', 'bash')).toBe(
      OPEN_EXTERNAL_HINT,
    );
    expect(openHintFor('seatbelt/net-on/fdw', HIT_STDERR, '', 'bash')).toBe(OPEN_EXTERNAL_HINT);
  });

  it('已允许（tag 带 /open）+ 命中 → null', () => {
    for (const tag of ['seatbelt/net-on/open', 'seatbelt/net-on/fdw/open', 'seatbelt/net-off/open']) {
      expect(isOpenAllowedTag(tag), tag).toBe(true);
      expect(openHintFor(tag, HIT_STDERR, '', 'bash'), tag).toBeNull();
      expect(openHintFor(tag, HIT_STDERR, '', 'run_js'), tag).toBeNull();
    }
  });

  it('未允许 + 不命中 → null', () => {
    expect(isOpenAllowedTag('seatbelt/net-on')).toBe(false);
    expect(isOpenAllowedTag('seatbelt/net-on/fdw')).toBe(false);
    expect(openHintFor('seatbelt/net-on', 'hello world', 'ok', 'bash')).toBeNull();
    expect(openHintFor('seatbelt/net-off', '', 'ok', 'bash')).toBeNull();
  });

  it('非 seatbelt tag 恒 null（bwrap / unsandboxed / win32）', () => {
    for (const tag of ['bwrap/net-on', 'bwrap/net-on/fdw', 'unsandboxed:bwrap 未安装', 'win-powershell']) {
      expect(openHintFor(tag, HIT_STDERR, '', 'bash'), tag).toBeNull();
      expect(openHintFor(tag, HIT_STDERR, '', 'run_js'), tag).toBeNull();
    }
  });

  it('run_js 变体返回 OPEN_EXTERNAL_HINT_RUN_JS', () => {
    expect(openHintFor('seatbelt/net-on', HIT_STDERR, '', 'run_js')).toBe(OPEN_EXTERNAL_HINT_RUN_JS);
    expect(openHintFor('seatbelt/net-off', HIT_STDERR, '', 'run_js')).toBe(OPEN_EXTERNAL_HINT_RUN_JS);
  });

  it('空串 → 不命中（空输入专项）', () => {
    expect(hitsOpenDeniedSignature('')).toBe(false);
    expect(hitsOpenDeniedSignature('\n')).toBe(false);
    expect(openHintFor('seatbelt/net-on', '', '', 'bash')).toBeNull();
    expect(openHintFor('', HIT_STDERR, '', 'bash')).toBeNull();
  });
});
