// electron/tests/agent/builtin-yaml-tier1.test.ts
// builtin agent YAML 契约（spec §4.5）：builtin 预置的 defaultTools ⊇ Tier 1
//（白名单强执行后 builtin 不丢公共默认能力）。
// 2026-11-02 内置资源极简化：仅剩 general-assistant.yaml 一个内置预置。
// 2026-11-09 全能化：general-assistant.yaml 的 defaultTools 必须严格等于
// ALL_BUILTIN_TOOLS 全集（58 项；同日资源创建扩容至 64 项，排序后比较）——
// 防止目录扩展后 Momo 默默掉队。
// 2026-11-30 山海小队（spec 2026-11-30-builtin-shanhai-team）：目录增
// zouwu / yinglong / kaiming 三名成员预置。Tier 1 覆盖锁只锚 Momo（默认 agent
// = 公共默认能力兜底）——三名成员按设计稿 §4 刻意排除 Tier 1 中的任务读 /
// 会话族（派发链子 agent 的任务上下文经派发消息与 run 注入、跨会话检索归墨墨），
// 统一 34 件面由 builtin-shanhai.test.ts 逐件锁死。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { load } from 'js-yaml';
import { ALL_BUILTIN_TOOLS, SAFE_MINIMUM_TOOLS } from '../../src/main/agent/tools/catalog';

const yamlDir = path.resolve(__dirname, '../../resources/agents');

describe('builtin agent YAML ⊇ Tier 1', () => {
  const files = fs.readdirSync(yamlDir).filter((f) => f.endsWith('.yaml'));

  it('resources/agents 下有 4 个 YAML（Momo + 山海小队三名成员）', () => {
    // readdirSync 返回序无跨平台保证：两侧排序后比较——清单是集合契约，顺序不是
    expect([...files].sort()).toEqual(
      ['general-assistant.yaml', 'kaiming.yaml', 'yinglong.yaml', 'zouwu.yaml'].sort(),
    );
  });

  // Tier 1 覆盖锁锚定 general-assistant（见文件头 2026-11-30 注）
  for (const f of ['general-assistant.yaml']) {
    it(`${f} defaultTools 覆盖 Tier 1 全集`, () => {
      const raw = load(fs.readFileSync(path.join(yamlDir, f), 'utf-8')) as {
        spec?: { defaultTools?: Array<{ kind?: string; ref?: string }> };
      };
      const refs = (raw.spec?.defaultTools ?? []).map((t) => t.ref);
      for (const t of SAFE_MINIMUM_TOOLS) {
        expect(refs).toContain(t);
      }
    });
  }

  it('general-assistant.yaml defaultTools 严格等于 ALL_BUILTIN_TOOLS 全集', () => {
    const raw = load(fs.readFileSync(path.join(yamlDir, 'general-assistant.yaml'), 'utf-8')) as {
      spec?: { defaultTools?: Array<{ kind?: string; ref?: string }> };
    };
    const refs = (raw.spec?.defaultTools ?? []).map((t) => t.ref);
    expect([...refs].sort()).toEqual([...ALL_BUILTIN_TOOLS].sort());
  });
});
