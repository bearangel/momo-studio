// renderer/src/components/agent/tool-category-icons.ts
//
// 工具目录分类名 → lucide 图标（agent 配置统一计划 Task 2，规格 R3：分类图标用 lucide，
// 目录 emoji 只是数据字段）。键 = 目录条目的 category 字段，顺序 = 目录里首次出现的顺序。
// 目录里没有的分类（含「插件 · X」分组）查不到，调用方回退目录自带的 emoji / 自带图标。
import type { LucideIcon } from 'lucide-react';
import {
  Brain,
  ClipboardList,
  Cpu,
  ExternalLink,
  FileText,
  FolderOpen,
  Globe,
  Layers,
  ListTodo,
  MessageSquare,
  Package,
  Search,
  Settings2,
  Terminal,
} from 'lucide-react';

export const CATEGORY_ICONS: Readonly<Record<string, LucideIcon>> = {
  '文件': FolderOpen,
  '搜索': Search,
  'Shell': Terminal,
  '浏览器': Globe,
  '记忆': Brain,
  '会话': MessageSquare,
  '任务清单': ListTodo,
  '任务': ClipboardList,
  '资源创建': Package,
  '资源管理': Settings2,
  '办公': FileText,
  'Web': ExternalLink,
  '进程': Cpu,
  '原子补丁': Layers,
};

/**
 * 按分类名取图标；查不到返回 undefined（精确匹配、大小写敏感）。
 * 用 hasOwn 守卫：原型链上的名字（toString / constructor …）不是分类。
 */
export function categoryIcon(label: string): LucideIcon | undefined {
  return Object.hasOwn(CATEGORY_ICONS, label) ? CATEGORY_ICONS[label] : undefined;
}
