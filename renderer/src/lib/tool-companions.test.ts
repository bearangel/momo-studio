// renderer/src/lib/tool-companions.test.ts
//
// 工具伴随关系叶子模块的两条锁：
//   ① 零依赖——lib/capability-helpers 的例外标记换算要用它，而那份 lib 被 electron 测试
//      跨 workspace 导入（electron/tests/agent/resource-ops-delta-parity.test.ts，非 DOM 的
//      编译程序），import 图必须停在叶子上（2026-12-03 Task 6 实录：经面板模型牵进
//      useToolCatalog → ipc/client，electron 的 typecheck 报 TS2352）；
//   ② 单一事实源——面板模型再导出的就是这一份，不各写一份。
// 伴随行取值的行为锁（rowToolNames / isCompanionOnly）在
// components/agent/capability-panel-model.test.ts（经再导出），这里不重复。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as companions from './tool-companions';
import * as panelModel from '../components/agent/capability-panel-model';

const here = path.dirname(fileURLToPath(import.meta.url));

describe('tool-companions（工具伴随关系叶子）', () => {
  it('零依赖叶子：模块里没有任何 import / 再导出（capability-helpers 的 import 图必须停在叶子上）', () => {
    const src = readFileSync(path.join(here, 'tool-companions.ts'), 'utf-8');
    expect(/^\s*import\b/m.test(src)).toBe(false);
    expect(/^\s*export\b[^;]*\bfrom\b/m.test(src)).toBe(false);
  });

  it('单一事实源：面板模型再导出的 ROW_COMPANIONS / rowToolNames / isCompanionOnly 就是这一份', () => {
    expect(panelModel.ROW_COMPANIONS).toBe(companions.ROW_COMPANIONS);
    expect(panelModel.rowToolNames).toBe(companions.rowToolNames);
    expect(panelModel.isCompanionOnly).toBe(companions.isCompanionOnly);
  });
});
