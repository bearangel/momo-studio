// electron/src/main/resource/types.ts
//
// v1.7 资源库统一类型定义。所有来源（builtin/custom/marketplace/smithery）的资源
// 都映射成 ResourceItem，前端只感知这一种数据结构，不感知 source 差异。
//
// 这是 v1.7 整个 UI + IPC 重构的核心类型——后续 14 个 task（registry / IPC /
// store / UI 组件）都引用本文件导出的符号。字段名严格按 brief 定义，不要改名。

/** 资源类型：agent（子 agent 定义）/ mcp（MCP server 包）/ skill（技能包）/ plugin（插件包，P1） */
export type ResourceType = 'agent' | 'mcp' | 'skill' | 'plugin';

/**
 * 资源来源：
 *   - builtin      系统预置（随应用分发，不可删除）
 *   - marketplace  网络资源（远程 catalog 下载安装）
 *   - custom       自定义（用户本地注册 / 上传）
 *   - smithery     Smithery registry 安装（P2 双轨·国际，spec 2026-09-22）
 *   - hub          momo-hub 自建节点资源（M1c 第五源，spec 2026-10-24 §6.1）
 *
 * modelscope（魔搭社区）已于 P2.1 移除；p2p 共享已于 2026-10-20 随 P2P 子系统移除。
 */
export type ResourceSource =
  | 'builtin'
  | 'marketplace'
  | 'custom'
  | 'smithery'
  | 'hub'
  // D2：插件自带资源（MCP server 等）——随插件生命周期，不可手动删
  | 'plugin';

/**
 * 资源列表过滤条件——所有字段可选，undefined 表示不过滤该维度。
 *
 * library-store-split（spec 2026-10-29 §2.4）：resource:list 默认语义已收窄为
 * 本地实体（builtin + custom + 已装远端出处条目）——source 过滤随之收窄为
 * 「该来源的已装行」，未装远端目录条目经 resource:registryList 浏览。
 */
export interface ResourceFilter {
  type?: ResourceType;
  source?: ResourceSource;
  /** workspace 级启停解析用（plugin 行 enabled；缺省按启用展示） */
  workspaceId?: string;
}

/**
 * 统一资源项。v1.7 UI/IPC 的核心数据结构。
 *
 * 顶层字段对所有 source 通用；source 特有信息放在对应的可选 namespace 字段
 * （builtin / marketplace / custom）中，由消费方按 source 按需读取。
 * 这种"扁平通用字段 + 可选 namespace"的形状让前端列表渲染只需顶层字段，
 * 详情面板再按 source 切换到对应 namespace。
 */
export interface ResourceItem {
  /** 资源全局唯一 id，格式 `${source}-${type}-${slug}`，由 buildResourceId 生成 */
  id: string;
  type: ResourceType;
  source: ResourceSource;
  /** source 内的业务标识（agent slug / mcp name / skill slug），不含 source/type 前缀 */
  slug: string;
  /** 展示名（i18n 后的中文/英文名，区别于 slug） */
  name: string;
  description: string;
  version?: string;
  /**
   * 已装版本（D7，M2 Task 1）：installed_packages 记账行版本。hub 已装项的
   * 「可更新」角标锚定本字段而非 version（目录 head）——目录先行 + 事件迟到时
   * 二者不相等，锚 head 会把物理旧版误判「已是最新」。仅 installed 行携带。
   */
  installedVersion?: string;
  iconEmoji?: string;
  /** 是否已安装到本地（builtin 永远 true） */
  installed: boolean;
  /** 是否可安装（builtin = false） */
  installable: boolean;
  /** 是否可删除（仅 builtin = false） */
  removable: boolean;
  /**
   * 技能分类（技能库界面优化设计 2026-12-04 §6.1）：仅技能行（type='skill' 且已安装）
   * 携带，非空——用户在本机设置的值，或没设置时按来源派生的缺省（插件名 / 系统预置 /
   * 未分类）。非技能行不带。listResources 出口统一填充（skill/category-rules.ts）；
   * 填充失败时技能行也不带，消费方按「未分类」处理。
   */
  skillCategory?: string;
  /** builtin 项的扩展元数据 */
  builtin?: {
    category?: string;
    tags?: string[];
    /** 仅 type=agent：预设已启用（agent_definitions 存在同 slug def）。spec 2026-09-22 启用链路 */
    agentEnabled?: boolean;
  };
  /** marketplace 项的扩展元数据（校验状态 / 下载地址 / 统计等） */
  marketplace?: {
    author: string;
    readme: string;
    downloadUrl: string;
    /** sha256 hex 校验和 */
    checksum: string;
    verificationStatus: 'official' | 'verified' | 'community' | 'unverified';
    sizeBytes?: number;
    installCount?: number;
    tags: string[];
    category: string;
  };
  /** plugin 源行：其插件在目标 workspace 停用（展示层徽标 / 选择器过滤，
   *  spec 2026-10-21 消费面矩阵 C1-C3——生效层过滤在 spawn，本字段只管可见性） */
  pluginDisabled?: boolean;

  /** custom 项的扩展元数据（安装时间 / mcp 配置 / skill frontmatter / prompt hash） */
  custom?: {
    installedAt: string;
    mcpConfig?: { command: string; args: string[]; env?: Record<string, string> };
    skillFrontmatter?: { name?: string; version?: string };
    agentSystemPromptHash?: string;
    /** MCP 条目的传输形态（只读；ResourceDetail「配置」按钮显示条件消费，spec §6.1） */
    transport?: 'stdio' | 'streamable_http';
  };
  /**
   * mcp_definitions DB 行派生项（custom / smithery 源）的启停态（组⑤）。
   * builtin catalog 项无 DB 行不带该段；禁用 = 定义保留、运行时切断。
   */
  mcp?: { enabled: boolean };
  /** plugin 项的扩展元数据（P1：注册与展示；组件运行时激活在 P2+，spec §10） */
  plugin?: {
    id: string;
    state: 'active' | 'missing';
    devSource: boolean;
    sourcePath: string | null;
    /** manifest.components 声明的组件键列表（UI 详情展示） */
    components: string[];
    /** 当前 workspace 启停态（行缺失 = 停用，spec 2026-10-21 §2） */
    enabled: boolean;
  };
};

/** sourceLabel 的中文文案表，UI 列表 / Tab / 徽标共用。custom 与来源筛选 chip 同名（2026-10-09 走查 A1 术语统一，旧名「我的上传」退役） */
const SOURCE_LABELS: Record<ResourceSource, string> = {
  builtin: '系统预置',
  custom: '自定义',
  marketplace: '网络资源',
  smithery: 'Smithery',
  hub: 'momo-hub',
  plugin: '插件',
};

/**
 * 返回某 source 的中文展示名。
 * 例：sourceLabel('builtin') === '系统预置'
 */
export function sourceLabel(source: ResourceSource): string {
  return SOURCE_LABELS[source];
}

/**
 * 由 (source, type, slug) 三元组拼出全局唯一资源 id。
 * 格式：`${source}-${type}-${slug}`，slug 可含连字符（如 UUID）。
 */
export function buildResourceId(source: ResourceSource, type: ResourceType, slug: string): string {
  return `${source}-${type}-${slug}`;
}

/**
 * 反解资源 id 为三元组。非法 id（空 slug / 未知 source / 未知 type）返回 null。
 *
 * 正则说明：
 *   - source / type 用白名单交替组严格匹配，未知值直接判负
 *   - slug 部分用贪婪 `.+` 匹配，允许 UUID 中的连字符（如 abc-123-def）
 *   - `.+` 至少 1 字符，因此 `builtin-agent-`（空 slug）不匹配 → 返回 null
 */
export function parseResourceId(id: string): { source: ResourceSource; type: ResourceType; slug: string } | null {
  // slug 部分允许任意非空字符（包括 UUID 中的连字符），用贪婪匹配
  const m = id.match(/^(builtin|marketplace|custom|smithery|hub|plugin)-(agent|mcp|skill|plugin)-(.+)$/);
  if (!m || !m[3]) return null;
  return {
    source: m[1] as ResourceSource,
    type: m[2] as ResourceType,
    slug: m[3],
  };
}
