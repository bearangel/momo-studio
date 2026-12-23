// electron/tests/util/error-prefix-contract.test.ts
//
// A3 双侧契约：electron 侧产生的用户可见错误前缀（主进程文案）必须被 renderer
// 侧已知前缀集合覆盖，否则 TypePageShell 会再拼一层「加载失败：」形成双前缀。
//
// 跨 workspace 无共享 import（生产代码两侧各自常量，避免 electron/renderer 依赖
// 反向耦合）；本测试同时 import 两侧常量做包含关系断言——任一侧改字面量都会红。

import { describe, it, expect } from 'vitest';
import {
  ELECTRON_ERROR_PREFIXES,
  DOWNLOAD_RESOURCE_FAILURE_PREFIX,
  DOWNLOAD_HTTP_FALLBACK_PREFIX,
  SKILL_ARCHIVE_DOWNLOAD_FAILURE_PREFIX,
} from '../../src/main/util/error-prefix';
import { KNOWN_ERROR_PREFIXES } from '../../../renderer/src/lib/error-prefix';

describe('错误文案前缀双侧契约（electron ⊆ renderer）', () => {
  it('electron 侧前缀集合非空', () => {
    expect(ELECTRON_ERROR_PREFIXES.length).toBeGreaterThan(0);
  });

  it('renderer 侧已知前缀集合非空', () => {
    expect(KNOWN_ERROR_PREFIXES.length).toBeGreaterThan(0);
  });

  it('electron 产生的每个前缀都在 renderer 已知集合中', () => {
    for (const prefix of ELECTRON_ERROR_PREFIXES) {
      expect(KNOWN_ERROR_PREFIXES as readonly string[]).toContain(prefix);
    }
  });

  it('下载资源包失败前缀两侧字面量一致', () => {
    expect(DOWNLOAD_RESOURCE_FAILURE_PREFIX).toBe('下载资源包失败：');
    expect(KNOWN_ERROR_PREFIXES as readonly string[]).toContain(DOWNLOAD_RESOURCE_FAILURE_PREFIX);
  });

  it('非 2xx 下载兜底前缀两侧字面量一致（M3.0 T2：旧「下载失败:」直出形态退役）', () => {
    expect(DOWNLOAD_HTTP_FALLBACK_PREFIX).toBe('下载失败，');
    expect(KNOWN_ERROR_PREFIXES as readonly string[]).toContain(DOWNLOAD_HTTP_FALLBACK_PREFIX);
    // 半角冒号的旧形态零生产者，两侧集合不得残留（防同文案两种标点双前缀复发）
    expect(KNOWN_ERROR_PREFIXES as readonly string[]).not.toContain('下载失败:');
    expect(ELECTRON_ERROR_PREFIXES as readonly string[]).not.toContain('下载失败:');
  });

  // 终审修复波 E6（台账 L249 / M8）：全角冒号的「下载失败：」自 2026-12-22 起有生产者——技能归档下载的
  // 网络层失败（git-import 的 rethrowAsNetworkFailure：`下载失败：<人话>——请检查网络或代理后重试`）。
  // 此前两侧注释写它「零生产者、已退役」，与事实不符；登记之后契约的包含关系才成立
  it('技能归档下载的网络层失败前缀两侧字面量一致（全角冒号，有生产者）', () => {
    expect(SKILL_ARCHIVE_DOWNLOAD_FAILURE_PREFIX).toBe('下载失败：');
    expect(ELECTRON_ERROR_PREFIXES as readonly string[]).toContain(SKILL_ARCHIVE_DOWNLOAD_FAILURE_PREFIX);
    expect(KNOWN_ERROR_PREFIXES as readonly string[]).toContain(SKILL_ARCHIVE_DOWNLOAD_FAILURE_PREFIX);
    // 两个「下载失败」前缀标点不同、互不为前缀：兜底的「下载失败，」不会被网络层失败那条误命中，反之亦然
    expect(SKILL_ARCHIVE_DOWNLOAD_FAILURE_PREFIX.startsWith(DOWNLOAD_HTTP_FALLBACK_PREFIX)).toBe(false);
    expect(DOWNLOAD_HTTP_FALLBACK_PREFIX.startsWith(SKILL_ARCHIVE_DOWNLOAD_FAILURE_PREFIX)).toBe(false);
  });
});
