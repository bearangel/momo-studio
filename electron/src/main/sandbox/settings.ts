// electron/src/main/sandbox/settings.ts
// 沙箱设置读取（单一真相源：GlobalSettings kv JSON）。测试钩子优先于 DB——
// shell-tools 单测无 DB fixture 时经 __setSandboxSettingsForTest 注入。
//
// 2026-09-13 修订 B（spec 修订记录）：networkPolicy 三态（deny/ask/allow）收敛
// 双态（deny/allow，默认 allow）。读时懒迁移：遗留 'ask' 值与旧布尔键
// sandboxNetwork（true/false 两值同向——双态新默认即 allow）一律重写为 'allow'
// 并写回新键，旧键留存不删（回滚安全）。
//
// 2026-10-04：v2.5 工具链目录写入机制整体移除（policy 开关 + 预置清单）——
// 硬门控授权卡按实际被拦目录授权（会话/工作空间持久 KV），预置机制无存在
// 必要。存量 JSON 键 sandboxToolchainPolicy / sandboxToolchainDirs 留存不读
// 不写（同 sandboxNetwork 墓碑先例，回滚安全）。
//
// 2026-11-05（全盘可写 spec §5.1）：新增 writePolicy 写域维度。读时懒迁移
// 同 networkPolicy 手法：缺失（新装/老库）/脏值 → 收敛 'confined'（安全缺省）
// 并写回新键；合法值透传不写。写失败不阻断读取。
//
// 2026-12-24（打开外部应用同意设计 §5.1）：新增 openExternalPolicy 维度。读时懒迁移
// 同 writePolicy 手法：缺失（新装/老库）/脏值 → 收敛 'request'（安全缺省）并写回新键；
// 合法值透传不写。写失败不阻断读取。会话级授权（open-grant.ts）在 network-trust.ts
// 与全局 'always' 合成有效态，不在本模块。
import { getGlobalSettings, updateGlobalSettings } from '../settings/crud';
import type { SandboxMode, SandboxOpenExternalPolicy, SandboxWritePolicy } from './types';

/** 网络出站双态策略（修订 B）：deny 一律禁网 / allow 全放行（默认） */
export type NetworkPolicy = 'deny' | 'allow';

export interface SandboxSettings {
  mode: SandboxMode;
  networkPolicy: NetworkPolicy;
  writePolicy: SandboxWritePolicy;
  openExternalPolicy: SandboxOpenExternalPolicy;
}

/** 测试钩子合并用的安全缺省（与 DB 缺省一致） */
const DEFAULT_TEST_SETTINGS: SandboxSettings = {
  mode: 'strict',
  networkPolicy: 'allow',
  writePolicy: 'confined',
  openExternalPolicy: 'request',
};

let testOverride: SandboxSettings | null = null;

/** 测试钩子（2026-12-24 起放宽为 Partial：缺省补安全缺省再与入参合并——既有夹具不必逐个补字段） */
export function __setSandboxSettingsForTest(s: Partial<SandboxSettings> | null): void {
  testOverride = s === null ? null : { ...DEFAULT_TEST_SETTINGS, ...s };
}

export function getSandboxSettings(): SandboxSettings {
  if (testOverride) return { ...testOverride };
  const g = getGlobalSettings();
  const mode: SandboxMode = g.sandboxMode === 'permissive' ? 'permissive' : 'strict';
  // 写域懒迁移（spec §5.1，networkPolicy 先例）：缺失（新装/老库）/脏值一律
  // 收敛 'confined' 并写回（安全缺省落盘）；合法值透传不写。写失败不阻断读取。
  let writePolicy: SandboxWritePolicy;
  if (g.sandboxWritePolicy === 'confined' || g.sandboxWritePolicy === 'full-disk') {
    writePolicy = g.sandboxWritePolicy;
  } else {
    writePolicy = 'confined';
    try {
      updateGlobalSettings({ sandboxWritePolicy: 'confined' });
    } catch {
      // 迁移写失败（DB 异常等）：按推导值继续返回
    }
  }
  // 打开外部应用策略懒迁移（2026-12-24 设计 §5.1，writePolicy 先例）：缺失 /
  // 脏值一律收敛 'request' 并写回（安全缺省落盘）；合法值透传不写。写失败不阻断读取。
  let openExternalPolicy: SandboxOpenExternalPolicy;
  if (g.sandboxOpenExternalPolicy === 'request' || g.sandboxOpenExternalPolicy === 'always') {
    openExternalPolicy = g.sandboxOpenExternalPolicy;
  } else {
    openExternalPolicy = 'request';
    try {
      updateGlobalSettings({ sandboxOpenExternalPolicy: 'request' });
    } catch {
      // 迁移写失败（DB 异常等）：按推导值继续返回
    }
  }
  if (g.sandboxNetworkPolicy === 'deny') {
    return { mode, networkPolicy: 'deny', writePolicy, openExternalPolicy };
  }
  if (g.sandboxNetworkPolicy === 'allow') {
    return { mode, networkPolicy: 'allow', writePolicy, openExternalPolicy };
  }
  // 懒迁移（修订 B）：遗留 'ask'（三态时代值）/ 非法脏值 / 旧布尔键（true 与
  // false 均同向——旧语义 false→ask，而 ask 已并入 allow，故布尔两值殊途同归）/
  // 全缺省（新装）一律收敛 'allow'，写回新键、旧键留存（回滚安全）。写失败
  // 不阻断读取——下次读取再试，绝不因迁移抛错。
  try {
    updateGlobalSettings({ sandboxNetworkPolicy: 'allow' });
  } catch {
    // 迁移写失败（DB 异常等）：按推导值继续返回
  }
  return { mode, networkPolicy: 'allow', writePolicy, openExternalPolicy };
}
