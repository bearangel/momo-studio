// electron/src/main/storage/migrations/095_skill_categories.ts
//
// v95：技能分类（2026-12-04 技能库界面优化设计 §6.1）
//
// skill_categories —— 用户显式设置的技能分类，按 (source, slug) 记一行：
//   - 键与资源 id 的三元组 (source, type, slug) 同源；系统预置与自定义技能可以同
//     slug 并存（fork 语义），各自归类。
//   - 只存用户显式设置的值——没设过的技能不落行，读时按缺省规则派生（设计 §6.1
//     的优先级表）。所以新装库是空表，这是正确状态而不是缺数据。
//   - 无外键：技能不是数据库行。行常驻、不随卸载清理（设计者裁定 R18）——重装
//     同名技能沿用原分类；卸载期间的行对读侧不可见（读侧只给已安装的技能派生）。
//
// 存量兼容：空表，升级前后行为一致。forward-only：只加表，无数据迁移。
import type { Migration } from './index';

export const migration095: Migration = {
  version: 95,
  sql: `
-- 用户显式设置的技能分类（只存设置过的；缺省分类读时派生，不落行）。
-- updated_at 由写入语句里的 datetime('now') 产出（见 storage/skill-categories/repo.ts）。
CREATE TABLE IF NOT EXISTS skill_categories (
  source     TEXT NOT NULL,
  slug       TEXT NOT NULL,
  category   TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (source, slug)
);
`,
};
