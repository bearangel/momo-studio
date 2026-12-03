// renderer/src/components/agent/tool-category-icons.test.ts
//
// 分类图标映射（agent 配置统一计划 Task 2）：
//   - 已知分类名（= 工具目录条目的 category 字段）返回对应 lucide 图标
//   - 未知分类名返回 undefined，由调用方回退目录自带的 emoji
//   - 14 个分类名硬编码在本文件：目录新增分类时这里要跟着改，提醒补图标
import { describe, expect, it } from 'vitest';
import { FolderOpen, Layers } from 'lucide-react';
import { CATEGORY_ICONS, categoryIcon } from './tool-category-icons';

describe('tool-category-icons', () => {
  it('已知分类名返回对应图标（文件 → FolderOpen；原子补丁 → Layers）', () => {
    expect(categoryIcon('文件')).toBe(FolderOpen);
    expect(categoryIcon('原子补丁')).toBe(Layers);
  });

  it('未知分类名返回 undefined', () => {
    expect(categoryIcon('不存在的分类')).toBeUndefined();
    // 大小写敏感：目录里的分类名是 Shell，不是 shell
    expect(categoryIcon('shell')).toBeUndefined();
    // 原型链上的名字不是分类——不得把 Object.prototype 成员当图标返回
    expect(categoryIcon('toString')).toBeUndefined();
  });

  it('映射覆盖真实目录的 14 个分类名（名字硬编码在测试里）', () => {
    // 顺序 = 目录里首次出现的顺序（electron/src/main/agent/tools 各模块的 category 字段）
    const catalogCategories = [
      '文件',
      '搜索',
      'Shell',
      '浏览器',
      '记忆',
      '会话',
      '任务清单',
      '任务',
      '资源创建',
      '资源管理',
      '办公',
      'Web',
      '进程',
      '原子补丁',
    ];
    expect(catalogCategories).toHaveLength(14);
    for (const name of catalogCategories) {
      expect(categoryIcon(name), `分类「${name}」缺图标`).toBeDefined();
    }
    // 反向：映射表不多不少——多出的键是过期分类，少掉的键上面已经报了
    expect(Object.keys(CATEGORY_ICONS).sort()).toEqual([...catalogCategories].sort());
  });
});
