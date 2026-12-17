// electron/src/main/agent/provider-crud.ts
//
// 全局模型供应商注册表的持久化层。
// 元数据存 SQLite（model_providers 表），apiKey 只存 keychain（不落 DB 明文）。
// is_default 全局唯一：setDefaultProvider 把其他行置 0。
// 本模块是 agent 创建表单的"快捷填充器"——保存 agent 时 baseUrl+apiKey 被 COPY
// 进 agent 定义/实例，删供应商不影响已存在的 agent（详见 v1.1 设计 2.4）。

import { randomUUID } from 'node:crypto';
import { getDb } from '../storage/db';
import { logger } from '../logger';
import { setSecret, getSecret, deleteSecret } from '../storage/keychain';
// 仅类型：deleteProvider 落「已恢复默认」系统行的返回形状（运行期依赖一律经动态 import，见该函数注释）
import type { MessageRow } from '../storage/messages/repo';
import {
  getProviderPreset,
  parseThinkingConfig,
  MODEL_KINDS,
  type ModelKind,
  type PresetModel,
  type ProviderPreset,
  type ReasoningCapability,
  type ThinkingConfig,
} from '../llm/provider-presets';
import { lookupKindByName, lookupModelLimits, lookupReasoningCapability } from '../llm/model-catalog';
// 本机回环域名（允许 http，如本地 Ollama）。与 provider-ipc.ts testConnection 的校验互为镜像
import { isLoopbackHost } from '../util/url-guard';
// 并发上限变更通知（migration 088 / 并发上限 spec §5.2）：闸门直接查库读 max_concurrency，
// 不反向 import 本模块——依赖单向：provider-crud → 闸门，零环
import { dispatchGate } from './dispatch-concurrency-gate';
export interface ModelProviderRow {
  id: string;
  name: string;
  base_url: string;
  api_key_ref: string;
  default_model: string | null;
  is_default: number;
  created_at: string;
  platform: string;
  preset_key: string | null;
  /** migration 055：最近一次验证成功时刻（ISO）；NULL = 从未验证 */
  last_verified_at: string | null;
  /** migration 088：派发并发上限；NULL = 未设置（按默认 3），0 = 不限制 */
  max_concurrency: number | null;
  /** migration 096：流空闲超时（秒）；NULL = 未设置（按默认 600s），0 = 不限制，30–3600 = 自定义 */
  stream_idle_timeout_sec: number | null;
}

export interface ModelProvider {
  id: string;
  name: string;
  baseUrl: string;
  defaultModel: string | null;
  isDefault: boolean;
  createdAt: string;
  /** LLM 协议平台（v24 起显式存储，取代 baseUrl 启发式检测） */
  platform: ProviderPlatform;
  /** 来源预设 key（provider-presets）；NULL=自定义供应商 */
  presetKey: string | null;
  /** migration 055：最近一次验证成功时刻（ISO）；null = 从未验证（UI「未验证」徽标） */
  lastVerifiedAt: string | null;
  /** migration 088：派发并发上限；null = 未设置（按默认 3），0 = 不限制，1–64 = 上限 */
  maxConcurrency: number | null;
  /** migration 096：流空闲超时（秒）；null = 未设置（按默认 600s），0 = 不限制，30–3600 = 自定义 */
  streamIdleTimeoutSec: number | null;
}

/** 供应商协议平台：决定请求体/鉴权头/流式解析格式 */
export type ProviderPlatform = 'openai' | 'anthropic';

export interface ProviderModelRow {
  provider_id: string;
  model_id: string;
  enabled: number;
  added_at: number;
  context_window: number | null;
  thinking_json: string | null;
  /** 三态（migration 046）：1=显式开 / 0=显式关 / NULL=未决定（回退预设表）；better-sqlite3 把 NULL 读成 null */
  vision: number | null;
  /** 模型用途类别显式值（migration 092）；NULL=未决定（走 resolve 链）。值域闸门是触发器不是 CHECK，读侧对值域外脏值归一 NULL */
  kind: string | null;
}

/** 供应商的模型列表条目（provider_models 表，v24 起） */
export interface ProviderModel {
  providerId: string;
  modelId: string;
  enabled: boolean;
  addedAt: number;
  /** 用户手动覆盖的上下文窗口（token）；null=未知（走内置目录，migration v30 起） */
  contextWindow: number | null;
  /** 模型级思维配置（用户设置）；null=未配置（auto） */
  thinkingJson: ThinkingConfig | null;
  /** 思维模式能力（服务端 resolve：预设表→正则目录；只读，spec §6 单一真相源） */
  reasoning: ReasoningCapability;
  /** resolve 链生效窗口（用户列→预设→目录）；null=未知（UI placeholder 用） */
  effectiveWindow: number | null;
  /** 视觉输入能力位（用户覆盖列，migration 045 起；种子行初值随预设表） */
  vision: boolean;
  /** 用途类别（resolve 生效值：列→预设→正则→'chat'；只读，kind 能力位 spec §5.5） */
  kind: ModelKind;
  /** 用户/远端落库的显式值；null=未决定（走 resolve，UI 覆盖控件用）；值域外脏值读侧归一 null */
  kindOverride: ModelKind | null;
  /** 视觉输入 resolve 生效值（列→预设→false；只读——多模态卡过滤的正确口径） */
  effectiveVision: boolean;
}

/** keychain 引用 key：provider.<id>.api_key */
export function providerApiKeyRef(id: string): string {
  return `provider.${id}.api_key`;
}

function rowToProvider(row: ModelProviderRow): ModelProvider {
  return {
    id: row.id,
    name: row.name,
    baseUrl: row.base_url,
    defaultModel: row.default_model,
    isDefault: row.is_default === 1,
    createdAt: row.created_at,
    platform: row.platform === 'anthropic' ? 'anthropic' : 'openai',
    presetKey: row.preset_key ?? null,
    lastVerifiedAt: row.last_verified_at ?? null,
    maxConcurrency: row.max_concurrency ?? null,
    streamIdleTimeoutSec: row.stream_idle_timeout_sec ?? null,
  };
}

/** thinking_json 列安全解析：坏 JSON 返回 null（单行坏数据不炸列表） */
function safeParseJson(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/** ModelKind 值域判定——名单只认 MODEL_KINDS（provider-presets 唯一真相源），勿散落字面量 */
function isModelKind(value: unknown): value is ModelKind {
  return typeof value === 'string' && (MODEL_KINDS as readonly string[]).includes(value);
}

/**
 * kind 列值归一（读侧 fail-safe，kind 能力位 spec §5.2）：migration 092 的值域闸门
 * 是触发器不是 CHECK，外部工具直连 SQLite 可绕过落脏值——不在 MODEL_KINDS 内的
 * 列值一律按 NULL 处理走链，不透传给 UI / 消费方。
 */
function normalizeKindColumn(raw: unknown): ModelKind | null {
  return isModelKind(raw) ? raw : null;
}

/**
 * kind 写通道值域校验单点（kind 能力位 spec §5.3）：写侧与读侧共用同一份名单判定
 * （isModelKind → MODEL_KINDS），坏值在落库前抛中文错误。值域闸门在库层是触发器，
 * 只在写侧补校验才能真正堵住绕过路径。
 */
function assertModelKind(value: unknown): ModelKind {
  if (!isModelKind(value)) {
    throw new Error(`模型用途类别必须是 chat / embedding / rerank 或 null：${String(value)}`);
  }
  return value;
}

/**
 * kind resolve 链内核（纯函数，零 IO；导出供层序 / 脏值形态的纯测试直接调用——
 * 「预设与正则结论相反」的条目在真实预设表里不存在，DB 路径造不出来）。
 * 两个读入口共用：listProviderModels 已持有行与预设上下文直接调；resolveModelKind
 * 查库取上下文后同样调它：
 *   provider_models.kind（先归一：值域外脏值 / 列缺失 undefined 视同 NULL）
 *   → 预设表 PresetModel.kind（条目未标注或显式 undefined = 本层无结论，不是「命中即 chat」）
 *   → 名字正则 lookupKindByName（只判 embedding / rerank，不返回 chat）
 *   → 缺省 'chat'
 */
export function resolveKindFromContext(rowKind: unknown, presetModel: PresetModel | null, modelName: string): ModelKind {
  const override = normalizeKindColumn(rowKind);
  if (override !== null) return override;
  if (presetModel?.kind !== undefined) return presetModel.kind;
  return lookupKindByName(modelName) ?? 'chat';
}

/**
 * 供应商 → 来源预设（presetKey 命中的 ProviderPreset；自定义供应商 / 未知 key → null）。
 * 与 findPresetModel 成对：两个读入口（listProviderModels / resolveModelKind）的预设
 * 接线只写这一处——预设条目查找在真实数据上只有列表路径能证明（带 kind 的预设条目
 * 名字与正则结论全一致，resolveModelKind 自己的预设层在 DB 路径上分辨不出），
 * 共用后列表路径的证明即覆盖两个入口。
 */
function presetForProvider(provider: ModelProvider | null): ProviderPreset | null {
  return provider?.presetKey ? getProviderPreset(provider.presetKey) : null;
}

/** 预设内按模型 id 取条目（无预设 / 条目不存在 → null） */
function findPresetModel(preset: ProviderPreset | null, modelId: string): PresetModel | null {
  return preset?.models.find((m) => m.id === modelId) ?? null;
}

/**
 * 视觉输入 resolve 生效值（列表富化用，kind 能力位 spec §5.5）：列三态 1=显式开 /
 * 0=显式关（双向压过预设）→ NULL = 预设 PresetModel.vision === true → false。
 * 与 spawn 期 spawn-helpers.resolveVisionCapability 同语义但独立实现：一为列表富化、
 * 一为 spawn 期 resolve，职责不同不共享抽象（spec §5.2 裁定；那边已 import 本模块，共享即成环）。
 */
function effectiveVisionFrom(rowVision: number | null, presetModel: PresetModel | null): boolean {
  if (rowVision === 1) return true;
  if (rowVision === 0) return false;
  return presetModel?.vision === true;
}

/**
 * row → 行级 DTO。reasoning / effectiveWindow / kind / effectiveVision 是 resolve 字段
 * （需 platform 与预设上下文），仅在 listProviderModels 单点计算（spec §6；kind 能力位
 * spec §5.5），故此处返回类型不含它们；kindOverride 是纯列读（与 vision 同为用户覆盖列
 * raw），在此归一。
 */
function rowToProviderModel(
  row: ProviderModelRow,
): Omit<ProviderModel, 'reasoning' | 'effectiveWindow' | 'kind' | 'effectiveVision'> {
  return {
    providerId: row.provider_id,
    modelId: row.model_id,
    enabled: row.enabled === 1,
    addedAt: row.added_at,
    contextWindow: row.context_window,
    thinkingJson: parseThinkingConfig(safeParseJson(row.thinking_json)),
    vision: row.vision === 1,
    kindOverride: normalizeKindColumn(row.kind),
  };
}

export function listProviders(): ModelProvider[] {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM model_providers ORDER BY created_at ASC').all() as ModelProviderRow[];
  return rows.map(rowToProvider);
}

export function getProvider(id: string): ModelProvider | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM model_providers WHERE id = ?').get(id) as ModelProviderRow | undefined;
  return row ? rowToProvider(row) : null;
}

/** 从 keychain 读 apiKey（仅供 IPC testConnection / agent 表单填充用，不随 list 返回） */
export async function getProviderApiKey(id: string): Promise<string | null> {
  return getSecret(providerApiKeyRef(id));
}

/**
 * maxConcurrency 校验单点（migration 088，并发上限 spec）：只接受 0–64 的整数；
 * null = 清空（透传，落 NULL）。其余一律抛同一句人话错误（字符串 '3' / 小数 /
 * 负数 / NaN / 越界）——坏值在写通道源头拒绝，不落库。undefined 不经本函数，
 * 由调用方原样跳过（创建落 NULL，更新不改）。
 */
export function parseMaxConcurrency(raw: unknown): number | null {
  if (raw === null) return null;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 64) {
    throw new Error('并发上限必须是 0–64 的整数（0 = 不限制）');
  }
  return raw;
}

/**
 * 流空闲超时默认秒数（migration 096，spec §4.2）：与 llm-provider.ts 的
 * DEFAULT_STREAM_IDLE_TIMEOUT_SEC 保持一致（跨模块契约锁钉死）。不从
 * ./llm-provider 反向导入，避免把 undici 依赖边带进 spawn-helpers 模块图。
 */
export const DEFAULT_STREAM_IDLE_TIMEOUT_SEC = 600;
/** 流空闲超时有限自定义下限（秒） */
export const MIN_STREAM_IDLE_TIMEOUT_SEC = 30;
/** 流空闲超时有限自定义上限（秒） */
export const MAX_STREAM_IDLE_TIMEOUT_SEC = 3600;
/** 流空闲超时写校验统一错误文案（跨端契约锁与渲染层逐字对齐） */
export const STREAM_IDLE_TIMEOUT_ERROR_TEXT = '流空闲超时须为 0（不限制）或 30–3600 的整数（秒）';

/**
 * streamIdleTimeoutSec 写入口唯一校验点（migration 096，spec §4.2）：
 * 只接受 null（清空落 NULL）、0（不限制）或 30–3600 的整数（秒）。
 * 其余任何值（NaN / 小数 / 负数 / 1–29 / >3600 / 非数字）一律抛统一中文错误，
 * 拒绝落库。undefined 不经本函数，由调用方跳过（创建落 NULL，更新沿用现存值）。
 */
export function parseStreamIdleTimeoutSec(raw: unknown): number | null {
  if (raw === null) return null;
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    (raw !== 0 && (raw < MIN_STREAM_IDLE_TIMEOUT_SEC || raw > MAX_STREAM_IDLE_TIMEOUT_SEC))
  ) {
    throw new Error(STREAM_IDLE_TIMEOUT_ERROR_TEXT);
  }
  return raw === 0 ? 0 : raw;
}

/**
 * 流空闲超时读侧解析（可手动停止的 agent 对话/任务回合，spec §4.2）：
 *   - 0 → 返回 0（显式关闭空闲与响应头自动超时）；
 *   - 30–3600 的整数 → 返回 sec * 1000；
 *   - 其余（null / undefined / 数据库越界脏值）→ 返回 undefined，
 *     交由 llm-provider.ts 回落默认 600s（同时保持默认配置下既有 wire 形态）。
 */
export function resolveStreamIdleTimeoutMsOverride(
  sec: number | null | undefined,
): number | undefined {
  if (sec === 0) return 0;
  if (
    typeof sec === 'number' &&
    Number.isInteger(sec) &&
    sec >= MIN_STREAM_IDLE_TIMEOUT_SEC &&
    sec <= MAX_STREAM_IDLE_TIMEOUT_SEC
  ) {
    return sec * 1000;
  }
  return undefined;
}

/**
 * 流空闲超时读侧解析（无前端取消入口的主进程调用：/compact、记忆提取、会话自动命名，spec §4.2）：
 *   - 30–3600 的整数 → 返回 sec * 1000；
 *   - 其余（含 0 / null / undefined / 脏值）→ 返回 undefined（强制回落默认 600s 有限兜底，
 *     杜绝供应商设为 0 时死连接永久锁死输入框或悬挂后台任务）。
 */
export function resolveBoundedStreamIdleTimeoutMsOverride(
  sec: number | null | undefined,
): number | undefined {
  if (
    typeof sec === 'number' &&
    Number.isInteger(sec) &&
    sec >= MIN_STREAM_IDLE_TIMEOUT_SEC &&
    sec <= MAX_STREAM_IDLE_TIMEOUT_SEC
  ) {
    return sec * 1000;
  }
  return undefined;
}

export async function createProvider(input: {
  name: string; baseUrl: string; apiKey: string;
  defaultModel?: string; isDefault?: boolean; platform?: ProviderPlatform;
  presetKey?: string;
  /** 创建前刚验证过同一配置（引导页「验证并继续」/对话框先测后存）→ 直接记为已验证 */
  verifiedAtCreation?: boolean;
  /** 派发并发上限（migration 088）；缺省 null = 未设置（闸门按默认 3），0 = 不限制 */
  maxConcurrency?: number | null;
  /** 流空闲超时（秒，migration 096）；缺省 null = 未设置（按默认 600s），0 = 不限制，30–3600 = 自定义 */
  streamIdleTimeoutSec?: number | null;
}): Promise<ModelProvider> {
  // 未知预设 key 在写库前拒绝（否则种子阶段抛错会留下孤儿 provider 行 + keychain 密钥）
  if (input.presetKey && !getProviderPreset(input.presetKey)) {
    throw new Error(`未知供应商预设: ${input.presetKey}`);
  }
  // 并发上限在写库前过校验单点（undefined ?? null → NULL = 未设置）
  const maxConcurrency = parseMaxConcurrency(input.maxConcurrency ?? null);
  // 流空闲超时在写库前过校验单点（undefined ?? null → NULL = 未设置）
  const streamIdleTimeoutSec = parseStreamIdleTimeoutSec(input.streamIdleTimeoutSec ?? null);
  const id = randomUUID();
  const apiKeyRef = providerApiKeyRef(id);
  const db = getDb();
  db.prepare(
    `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default, platform, preset_key, last_verified_at, max_concurrency, stream_idle_timeout_sec)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, input.name, input.baseUrl, apiKeyRef,
    input.defaultModel ?? null, input.isDefault ? 1 : 0,
    input.platform ?? 'openai',
    input.presetKey ?? null,
    input.verifiedAtCreation === true ? new Date().toISOString() : null,
    maxConcurrency,
    streamIdleTimeoutSec,
  );
  // keychain 写入与 DB 无法跨存储原子化：失败时回滚 DB 行，避免留下无密钥的孤儿供应商
  try {
    await setSecret(apiKeyRef, input.apiKey);
  } catch (err) {
    db.prepare('DELETE FROM model_providers WHERE id = ?').run(id);
    throw err;
  }
  // 预设种子：模型清单幂等写入（INSERT OR IGNORE，不覆盖既有行，spec §2.2）
  if (input.presetKey) {
    seedPresetModels(id, input.presetKey);
  }
  // 验收补修（2026-11-02）：显式携带 defaultModel（如引导页手输模型名）时同步
  // 落一行 provider_models——自定义供应商无 preset 种子可依赖，漏写则模型列表永远空
  if (input.defaultModel) {
    upsertProviderModel(id, input.defaultModel, true, null);
  }
  if (input.isDefault) setDefaultProvider(id);
  logger.info('供应商已创建', { id, name: input.name });
  return getProvider(id)!;
}

export async function updateProvider(input: {
  id: string; name?: string; baseUrl?: string; apiKey?: string;
  /** null = 显式清空默认模型（区别于 undefined = 不修改）——与下方运行时分支一致 */
  defaultModel?: string | null; isDefault?: boolean; platform?: ProviderPlatform;
  /** 派发并发上限三态（migration 088）：undefined = 不改；null = 清成 NULL；数字 = 写入（0 = 不限制） */
  maxConcurrency?: number | null;
  /** 流空闲超时三态（migration 096）：undefined = 不改；null = 清成 NULL；数字 = 写入（0 = 不限制，30–3600 = 自定义） */
  streamIdleTimeoutSec?: number | null;
}): Promise<ModelProvider> {
  const existing = getProvider(input.id);
  if (!existing) throw new Error(`供应商不存在: ${input.id}`);
  // 三态分支：undefined 沿用现存值；null / 数字过校验单点（null 透传 → 落 NULL）
  const maxConcurrency =
    input.maxConcurrency === undefined
      ? existing.maxConcurrency
      : parseMaxConcurrency(input.maxConcurrency);
  const streamIdleTimeoutSec =
    input.streamIdleTimeoutSec === undefined
      ? existing.streamIdleTimeoutSec
      : parseStreamIdleTimeoutSec(input.streamIdleTimeoutSec);
  const db = getDb();
  db.prepare(
    `UPDATE model_providers SET
       name = ?, base_url = ?, default_model = ?, is_default = ?, platform = ?, max_concurrency = ?, stream_idle_timeout_sec = ?
     WHERE id = ?`,
  ).run(
    input.name ?? existing.name,
    input.baseUrl ?? existing.baseUrl,
    input.defaultModel !== undefined ? (input.defaultModel ?? null) : existing.defaultModel,
    (input.isDefault ?? existing.isDefault) ? 1 : 0,
    input.platform ?? existing.platform,
    maxConcurrency,
    streamIdleTimeoutSec,
    input.id,
  );
  // apiKey 非空才更新 keychain（允许只改名字不改密钥）
  if (input.apiKey) {
    await setSecret(providerApiKeyRef(input.id), input.apiKey);
  }
  if (input.isDefault) setDefaultProvider(input.id);
  // 并发上限变更即时生效（并发上限 spec §5.2/§5.3）：通知闸门补位——只补位，不抢占。
  // 经 dispatchGate 对象调用（非解构导入），保证测试 vi.spyOn(dispatchGate, ...) 可观察
  dispatchGate.providerCapChanged(input.id);
  return getProvider(input.id)!;
}

/** 引用某供应商的三类引用方（spec 2026-12-15-member-session-model-override §12） */
export interface ProviderReferrers {
  /** 按定义的模型引用（agent_definitions.model_provider_id = 该供应商） */
  definitions: Array<{ name: string }>;
  /** 按成员配置引用：成员在工作空间里单独配置的模型用该供应商（定义本身未必引用） */
  memberOverrides: Array<{ memberName: string; workspaceName: string }>;
  /**
   * 按会话临时模型引用（session_model_overrides）。不阻断——删除时自动清除，这里清点是为了
   * 给每个受影响的会话落「已恢复默认」系统行（成员名按会话成员顺序排，要 instanceId）
   */
  sessionOverrides: Array<{ sessionId: string; instanceId: string; memberName: string }>;
}

/**
 * 列出引用某供应商的三类引用方。成员配置的判定与解析链同口径：供应商与模型名两列都写了
 * 才算配置（半截行跟随定义，不算引用——否则界面上看不出、也清不掉的一行会卡住删除）。
 */
function listProviderReferrers(id: string): ProviderReferrers {
  const db = getDb();
  const definitions = db
    .prepare('SELECT name FROM agent_definitions WHERE model_provider_id = ?')
    .all(id) as Array<{ name: string }>;
  const memberOverrides = db
    .prepare(
      `SELECT d.name AS memberName, w.name AS workspaceName
         FROM workspace_agent_members m
         JOIN agent_definitions d ON d.id = m.agent_definition_id
         JOIN workspaces w ON w.id = m.workspace_id
        WHERE m.model_provider_id = ? AND m.model_name IS NOT NULL
        ORDER BY w.created_at, w.id, d.name, m.instance_id`,
    )
    .all(id) as Array<{ memberName: string; workspaceName: string }>;
  const sessionOverrides = db
    .prepare(
      `SELECT o.session_id AS sessionId, o.instance_id AS instanceId, d.name AS memberName
         FROM session_model_overrides o
         JOIN sessions s ON s.id = o.session_id
         JOIN workspace_agent_members m ON m.instance_id = o.instance_id
         JOIN agent_definitions d ON d.id = m.agent_definition_id
        WHERE o.model_provider_id = ?
        ORDER BY s.created_at, s.id`,
    )
    .all(id) as ProviderReferrers['sessionOverrides'];
  return { definitions, memberOverrides, sessionOverrides };
}

/**
 * 删除被引用时的报错：定义与成员配置两类**阻断方**各一句，多类并存时换行分隔（设置页经 alert
 * 原样显示）。只被定义引用时的那一句与 2026-10-12（走查 D3）起的文案逐字相同。
 * 会话临时模型的引用不在这里——它不阻断，删除时自动清除（见 deleteProvider）。
 */
export function formatProviderInUseError(referrers: ProviderReferrers): string {
  const sentences: string[] = [];
  if (referrers.definitions.length > 0) {
    const names = referrers.definitions.map((r) => r.name).join('、');
    sentences.push(
      `供应商正在被 ${referrers.definitions.length} 个智能体使用：${names}。请先在这些智能体中更换模型（智能体页 → 配置），或删除相关智能体后再删除供应商。`,
    );
  }
  if (referrers.memberOverrides.length > 0) {
    const names = referrers.memberOverrides
      .map((r) => `${r.memberName}（工作空间「${r.workspaceName}」）`)
      .join('、');
    sentences.push(
      `供应商正在被 ${referrers.memberOverrides.length} 个工作空间成员单独使用：${names}。请先在这些成员里恢复跟随定义，或移除相关成员后再删除供应商。`,
    );
  }
  return sentences.join('\n');
}

/**
 * 删除供应商（spec 2026-12-15-member-session-model-override §12）。
 *   - 定义与成员配置的引用：**阻断**——悬空 model_provider_id 会让相关 agent 的 spawn 全部失败
 *     （ghost provider，走查 2026-10-12 D3），列出来交还用户决策，而非静默留下断链引用。
 *   - 会话临时模型的引用：**自动清除后放行**——它本来就是临时的，不该让一个旧会话卡住删供应商。
 *     每个受影响的会话落一条「已恢复默认」系统行（成员名按会话成员顺序，与切换提示行同序；
 *     会话还没有任何消息时不落——与 setSessionModelOverride 同一规则）。
 *   - 清掉过会话临时行 → 事务提交后广播一次 `session:listChanged`（实施期修订，设计 §12）：
 *     空会话不落系统行、也就没有消息推送，而头部芯片与成员面板读的是各自重拉的成员清单——
 *     不广播就一直停在旧值。渲染层的既有处理会重拉列表与激活会话成员（与插件启停同一通道）。
 *
 * 提示行、会话成员顺序、会话列表广播三个模块经动态 import 取（都在任何读写之前）：本模块在
 * 解析链 agent/member-model 的静态闭包里，消息落库 / renderer 推送那一侧不能成为它的静态依赖。
 * 动态 import 之后到事务结束没有 await：清点、校验、清除、落行、删供应商同成同败。
 */
export async function deleteProvider(id: string): Promise<void> {
  const db = getDb();
  const notice = await import('../im/session-model-notice');
  const { getSessionMembersInfo, sessionHasMessages } = await import('../im/session-ops');
  const { broadcastSessionListChanged } = await import('../im/session-service');
  const referrers = listProviderReferrers(id);
  if (referrers.definitions.length > 0 || referrers.memberOverrides.length > 0) {
    throw new Error(formatProviderInUseError(referrers));
  }

  // 受影响的会话 → 被清掉临时模型的成员（按会话成员顺序排；不在会话里的成员排在最后）。
  // 空会话（还没有任何消息）不落提示行——与 setSessionModelOverride 同一规则：落了它就不再是空会话。
  // 先按会话分组再逐会话取成员顺序：成员顺序每个会话只查一次
  const restoredNames = new Map<string, string[]>();
  const rowsBySession = new Map<string, ProviderReferrers['sessionOverrides']>();
  for (const r of referrers.sessionOverrides) {
    const rows = rowsBySession.get(r.sessionId);
    if (rows) rows.push(r);
    else rowsBySession.set(r.sessionId, [r]);
  }
  for (const [sessionId, rows] of rowsBySession) {
    if (!sessionHasMessages(sessionId)) continue;
    const order = new Map(
      getSessionMembersInfo(sessionId).map((m, index) => [m.instanceId, index] as const),
    );
    restoredNames.set(
      sessionId,
      rows
        .map((x) => ({ name: x.memberName, at: order.get(x.instanceId) ?? Number.MAX_SAFE_INTEGER }))
        .sort((a, b) => a.at - b.at)
        .map((x) => x.name),
    );
  }

  const tx = db.transaction((): MessageRow[] => {
    const notices: MessageRow[] = [];
    if (referrers.sessionOverrides.length > 0) {
      db.prepare('DELETE FROM session_model_overrides WHERE model_provider_id = ?').run(id);
      for (const [sessionId, memberNames] of restoredNames) {
        const body = notice.formatModelRestoreNotice(memberNames);
        if (body) notices.push(notice.insertModelNotice(sessionId, body));
      }
    }
    db.prepare('DELETE FROM model_providers WHERE id = ?').run(id);
    return notices;
  });
  const notices = tx();
  // 推送只对已提交的行做（推送不能回滚，所以不放进事务）
  for (const row of notices) notice.pushModelNotice(row);
  // 清掉过会话临时行 → 让界面重拉（一次删除只广播一次，不是每个会话一次）
  if (referrers.sessionOverrides.length > 0) broadcastSessionListChanged();
  await deleteSecret(providerApiKeyRef(id));
  logger.info('供应商已删除', { id, clearedSessionOverrides: referrers.sessionOverrides.length });
}

/** 排他置默认：目标行 = 1，其余 = 0 */
export function setDefaultProvider(id: string): void {
  const db = getDb();
  db.prepare('UPDATE model_providers SET is_default = (id = ?)').run(id);
}

/** 记录验证成功时刻（migration 055；testConnection ok 且携带 providerId 时调用） */
export function markProviderVerified(id: string): void {
  const db = getDb();
  db.prepare('UPDATE model_providers SET last_verified_at = ? WHERE id = ?').run(
    new Date().toISOString(),
    id,
  );
}

// ─── provider_models CRUD（v24 起）──────────────────────────────────────────

/**
 * 列出某供应商的模型列表（按加入时间升序）。
 * v31 富化：reasoning 能力与 effectiveWindow 在服务端单点 resolve
 * （用户列→预设表→正则目录），客户端不重复实现 resolve 链（spec §6）。
 * kind 能力位（2026-12-01）同样在此单点富化：kind（列→预设→正则→'chat'）与
 * effectiveVision（列→预设→false）。列表层**不按 kind 过滤**——embedding / rerank
 * 条目照常返回，过滤是 UI 职责（spec §5.5 / §7）。
 */
export function listProviderModels(providerId: string): ProviderModel[] {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM provider_models WHERE provider_id = ? ORDER BY added_at ASC')
    .all(providerId) as ProviderModelRow[];
  const provider = getProvider(providerId);
  const platform = provider?.platform ?? 'openai';
  const preset = presetForProvider(provider);
  const mapped = rows.map((row) => {
    const presetModel = findPresetModel(preset, row.model_id);
    const catalog = lookupModelLimits(platform, row.model_id);
    return {
      ...rowToProviderModel(row),
      reasoning: presetModel?.reasoning ?? lookupReasoningCapability(platform, row.model_id),
      effectiveWindow:
        row.context_window ?? presetModel?.contextWindow ?? catalog?.contextWindow ?? null,
      // 行与预设上下文已在手，直接走纯函数（不逐行调 resolveModelKind 回查库）
      kind: resolveKindFromContext(row.kind, presetModel, row.model_id),
      effectiveVision: effectiveVisionFrom(row.vision, presetModel),
    };
  });
  // D12（走查 2026-10-12）：预设来源供应商按 preset 数组序（人工策展，新模型在
  // 前）排序，用户自添模型（不在 preset 内）排后按加入序——否则 DB added_at
  // 插入序会让默认选中落到旧模型（如 glm-4.5 而非 glm-5.3）。
  if (preset) {
    const order = new Map(preset.models.map((m, i) => [m.id, i] as const));
    mapped.sort((a, b) => {
      const ai = order.get(a.modelId);
      const bi = order.get(b.modelId);
      if (ai !== undefined && bi !== undefined) return ai - bi;
      if (ai !== undefined) return -1;
      if (bi !== undefined) return 1;
      return a.addedAt - b.addedAt;
    });
  }
  return mapped;
}

/**
 * 模型用途类别 resolve 单点（kind 能力位 spec §5.2）：四层链见 resolveKindFromContext。
 * 放本模块（读侧消费方 listProviderModels / opListModels 所在）而非 spawn-helpers——
 * 那边已 import 本模块，放过去即成环（spec §5.2 位置裁定）。
 * 预设接线与 listProviderModels 共用 presetForProvider / findPresetModel，不另写一份。
 * 行不存在 = 无覆盖，照常走链不抛错：预设供应商尚未落行的条目给预设结论，
 * ghost provider 一路走到链尾（名字正则 → 缺省 chat）。
 */
export function resolveModelKind(providerId: string, modelId: string): ModelKind {
  const db = getDb();
  const row = db
    .prepare('SELECT kind FROM provider_models WHERE provider_id = ? AND model_id = ?')
    .get(providerId, modelId) as { kind: unknown } | undefined;
  const presetModel = findPresetModel(presetForProvider(getProvider(providerId)), modelId);
  return resolveKindFromContext(row?.kind, presetModel, modelId);
}

/**
 * 添加模型到供应商列表（幂等）。INSERT OR IGNORE：已存在时不动既有行
 * （enabled/vision 等字段保持原值），enabled 与 vision 仅对新插入生效。
 * vision 三态（2026-09-26 P0 修复）：null=未决定（落 NULL，能力解析回退预设表，
 * 预设表未来翻转可自然传导）；true/false=显式决定（用户开关写入，双向覆盖预设）。
 *
 * hint（kind 能力位 spec §5.3，红线 A3 拉取幂等）：远端拉取带来的用途类别标注
 * **只对新行生效**——行已存在即零写，用户改过的 kind 永不被后续拉取覆盖。
 * hint 缺省 / hint.kind 未定（undefined / null）= 新行 kind 落 NULL 走 resolve 链。
 * hint.kind 值域外仍在写库前拒绝（同 setProviderModelKind 的校验单点）。
 */
export function upsertProviderModel(
  providerId: string,
  modelId: string,
  enabled?: boolean,
  vision?: boolean | null,
  hint?: { kind?: ModelKind | null },
): void {
  // 坏值先于任何 SQL 抛错：既有行也照抛（不因幂等短路而放行坏输入）
  const kind = hint?.kind == null ? null : assertModelKind(hint.kind);
  const db = getDb();
  db.prepare(
    `INSERT OR IGNORE INTO provider_models (provider_id, model_id, enabled, added_at, vision, kind)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    providerId, modelId, enabled === false ? 0 : 1, Date.now(),
    vision == null ? null : vision ? 1 : 0, kind,
  );
}

export function setProviderModelEnabled(providerId: string, modelId: string, enabled: boolean): void {
  const db = getDb();
  db.prepare(
    'UPDATE provider_models SET enabled = ? WHERE provider_id = ? AND model_id = ?',
  ).run(enabled ? 1 : 0, providerId, modelId);
}

/**
 * 设置模型的手动上下文窗口覆盖（token，压缩重构 spec 2026-09-09 §2.1）。
 * null=清除覆盖（回退内置目录）；数值必须是正整数——非法值在写通道源头拒绝，
 * 不让坏值落库。行不存在时 no-op（与 setProviderModelEnabled 行为一致）。
 */
export function setProviderModelWindow(
  providerId: string,
  modelId: string,
  contextWindow: number | null,
): void {
  if (contextWindow !== null && (!Number.isInteger(contextWindow) || contextWindow <= 0)) {
    throw new Error(`上下文窗口必须是正整数或 null：${contextWindow}`);
  }
  const db = getDb();
  db.prepare(
    'UPDATE provider_models SET context_window = ? WHERE provider_id = ? AND model_id = ?',
  ).run(contextWindow, providerId, modelId);
}

/** 预设模型种子写入（幂等；种子行 enabled=true、context_window/vision=NULL 走预设表 resolve——
 *  能力真相留在预设表，未来预设 vision 翻转可传导到存量种子行，不再被行值 0 误判「显式关」） */
export function seedPresetModels(providerId: string, presetKey: string): void {
  const preset = getProviderPreset(presetKey);
  if (!preset) throw new Error(`未知供应商预设: ${presetKey}`);
  for (const m of preset.models) {
    upsertProviderModel(providerId, m.id, true, null);
  }
}

/**
 * 设置模型的思维模式配置（模型级默认，spec §3）。
 * null=清除（回退 auto）；形状非法在写通道源头拒绝（不让坏值落库）。
 * effort ∈ 模型 values 的越界钳制在 resolve 层（resolveThinkingConfig）。
 */
export function setProviderModelThinking(
  providerId: string,
  modelId: string,
  config: ThinkingConfig | null,
): void {
  if (config !== null && !['auto', 'off', 'on'].includes(config.mode)) {
    throw new Error(`thinking mode 非法: ${String(config.mode)}`);
  }
  if (
    config !== null &&
    config.mode === 'on' &&
    typeof config.effort !== 'string' &&
    config.effort !== null
  ) {
    throw new Error('thinking effort 必须是字符串或 null');
  }
  const db = getDb();
  db.prepare(
    'UPDATE provider_models SET thinking_json = ? WHERE provider_id = ? AND model_id = ?',
  ).run(config === null ? null : JSON.stringify(config), providerId, modelId);
}

/**
 * 设置模型的视觉输入能力位（用户覆盖，spec 2026-09-26-image-input-multimodal §3.3）。
 * 布尔值双向生效（true/false 均压过预设表）；行不存在时 no-op
 * （与 setProviderModelEnabled/setProviderModelWindow 行为一致）。
 */
export function setProviderModelVision(providerId: string, modelId: string, vision: boolean): void {
  const db = getDb();
  db.prepare(
    'UPDATE provider_models SET vision = ? WHERE provider_id = ? AND model_id = ?',
  ).run(vision ? 1 : 0, providerId, modelId);
}

/**
 * 设置模型的用途类别（用户覆盖，kind 能力位 spec §5.3）。三态：
 *   合法值 = 显式覆盖（压过预设表与名字正则）；
 *   null = 清除回 resolve 链（落 NULL，不是空串）；
 *   值域外 = 写通道源头拒绝（与 setProviderModelWindow 的非法值形态一致）。
 * 行不存在时 no-op（与 setProviderModelVision / setProviderModelWindow 行为一致）。
 */
export function setProviderModelKind(
  providerId: string,
  modelId: string,
  kind: ModelKind | null,
): void {
  // null 是合法的「清除」态；其余一律过值域校验单点
  const value = kind === null ? null : assertModelKind(kind);
  const db = getDb();
  db.prepare(
    'UPDATE provider_models SET kind = ? WHERE provider_id = ? AND model_id = ?',
  ).run(value, providerId, modelId);
}

export function removeProviderModel(providerId: string, modelId: string): void {
  const db = getDb();
  db.prepare(
    'DELETE FROM provider_models WHERE provider_id = ? AND model_id = ?',
  ).run(providerId, modelId);
}

// ─── 远端模型列表拉取（Task 6 + 2026-11-13 T1 共享底层）─────────────────────

/**
 * 远端拉取的模型能力标注（kind 能力位 spec §6.1）。远端标注是「尽力而为」层：
 * 识别得了的字段取真值，识别不了的一律 null（不猜）——由后端 resolve 链
 * （列 → 预设表 → 名字正则 → 缺省 chat）兜底。
 */
export interface RemoteModelHint {
  id: string;
  /** 用途类别：architecture.output_modalities 优先，未给结论才走名字正则；解析不出 = null */
  kind: ModelKind | null;
  /** 视觉输入：仅 architecture.input_modalities 明确含 'image' 时为 true，其余 null */
  vision: boolean | null;
}

/** 平台请求头分派（spec 2026-11-13 §3.2）：openai=Bearer；anthropic=x-api-key+version */
function modelEndpointHeaders(apiKey: string, platform: string): Record<string, string> {
  if (platform === 'anthropic') {
    return { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
  }
  return { Authorization: `Bearer ${apiKey}` };
}

/**
 * 判定 architecture 的某个 modality 列表是否含指定 token。
 * 坏形状一律视为「不含」（架构缺失 / 非对象 / 字段非数组 / 元素非字符串）——
 * 各家兼容层质量参差，识别不了的形态忽略，不能让整次拉取炸掉（spec §6.1）。
 */
function hasModality(architecture: unknown, field: string, token: string): boolean {
  if (typeof architecture !== 'object' || architecture === null) return false;
  const list = (architecture as Record<string, unknown>)[field];
  return Array.isArray(list) && list.includes(token);
}

/**
 * 单条目能力解析（spec §6.1，尽力而为）：
 *   output_modalities 含 'embeddings' → embedding；含 'rerank' → rerank；
 *   否则含 'text' → chat（同一列表可能并存，用途族取更具体的那个）；
 *   三态都不含（含 architecture 缺失）= 架构无结论 → 名字正则兜底
 *   （lookupKindByName 与 resolve 链共用同一函数，只判 embedding / rerank）。
 *   input_modalities 含 'image' → vision=true；其余（含给出但不含 image）→ null（不猜）。
 * 其余字段（context_length / pricing 等）全忽略——本任务 scope 只做 kind / vision 标注。
 */
function parseRemoteHint(item: Record<string, unknown>, id: string): RemoteModelHint {
  const architecture = item.architecture;
  let kind: ModelKind | null = null;
  if (hasModality(architecture, 'output_modalities', 'embeddings')) {
    kind = 'embedding';
  } else if (hasModality(architecture, 'output_modalities', 'rerank')) {
    kind = 'rerank';
  } else if (hasModality(architecture, 'output_modalities', 'text')) {
    kind = 'chat';
  }
  if (kind === null) kind = lookupKindByName(id);
  const vision = hasModality(architecture, 'input_modalities', 'image') ? true : null;
  return { id, kind, vision };
}

/**
 * 共享底层：GET {base}/models 拉取模型列表（OpenAI 兼容 data[].id 形状）+ 能力标注。
 * URL 校验 + 协议白名单（http/https）+ 非本机 http 放行 warn + 平台头分派 + 解析。
 * timeoutMs 缺省不超时（fetchRemoteModels 现行行为）；probeModels 传 10s（真中断）。
 *
 * 条目容忍线（Review Focus 1）：null / 非对象条目跳过——能力字段无从解析，且各家
 * 兼容层质量参差，一条坏数据不该让整次拉取失败；但**对象条目缺字符串 id 维持现状
 * 抛错**（形状不符是端点契约错误，不是单条脏数据）。
 */
export async function fetchModelIdsFromEndpoint(
  baseUrl: string,
  apiKey: string,
  platform: string,
  timeoutMs?: number,
): Promise<RemoteModelHint[]> {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error('baseUrl 格式无效');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('仅支持 http/https 协议');
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    logger.warn('模型列表拉取 baseUrl 为非本机 http（明文传输），继续（用户自担）', {
      host: parsed.hostname,
    });
  }
  // M2（2026-11-13 审查留痕）：baseUrl 由 renderer 输入、经主进程 fetch（无
  // CORS 约束）——每次拉取记录目标 host（不含 key），供事后审计异常探测
  logger.info('模型列表远端拉取', { host: parsed.host, protocol: parsed.protocol });
  const ctrl = timeoutMs !== undefined ? new AbortController() : undefined;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : undefined;
  try {
    const resp = await fetch(`${baseUrl.replace(/\/$/, '')}/models`, {
      headers: modelEndpointHeaders(apiKey, platform),
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    if (resp.status === 401 || resp.status === 403) {
      throw new Error(`API Key 无效或无权限（HTTP ${resp.status}）`);
    }
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    let body: unknown;
    try {
      body = await resp.json();
    } catch (err) {
      throw new Error(`响应不是有效 JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    const data = (body as { data?: unknown }).data;
    if (!Array.isArray(data)) {
      throw new Error('响应格式不符合 /models 约定（缺少 data 数组）');
    }
    const models: RemoteModelHint[] = [];
    for (const item of data) {
      // null / 非对象条目：跳过（不解析能力字段，也不炸整次拉取）
      if (typeof item !== 'object' || item === null) continue;
      const id = (item as { id?: unknown }).id;
      if (typeof id !== 'string' || id.length === 0) {
        throw new Error('响应格式不符合 /models 约定（data 条目缺少字符串 id）');
      }
      models.push(parseRemoteHint(item as Record<string, unknown>, id));
    }
    return models;
  } catch (err) {
    if (ctrl?.signal.aborted) {
      throw new Error('获取模型列表超时（10 秒），请重试或手输模型名');
    }
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 从供应商 API 拉取可用模型列表（落库后通道）：keychain 取 key，
 * 平台头按 provider.platform 分派（anthropic 走 x-api-key，2026-11-13 修正）。
 * 失败（网络 / 非 2xx / 非 JSON / 形状不符 / ghost provider）一律抛错，
 * 由 IPC 层转成 renderer 可见的 error。
 */
export async function fetchRemoteModels(providerId: string): Promise<RemoteModelHint[]> {
  const provider = getProvider(providerId);
  if (!provider) throw new Error(`供应商不存在: ${providerId}`);
  const apiKey = await getProviderApiKey(providerId);
  return fetchModelIdsFromEndpoint(provider.baseUrl, apiKey ?? '', provider.platform);
}

/** probeModels 上限（spec 2026-11-13 §3.2）：超出截断 + truncated 标志 */
const PROBE_MODELS_LIMIT = 200;
const PROBE_MODELS_TIMEOUT_MS = 10_000;

/**
 * 未落库先拉模型列表（引导表单帮填，spec 2026-11-13 §3.2）：零副作用——
 * 不写 DB / keychain，key 即用即弃；与 fetchRemoteModels 共享同一底层，
 * 端点拼接与请求头永远一致。返回升序去重前的稳定排序 + 截断标志。
 * 条目形态只带 { id, kind }：引导页只用 kind 标注候选行，vision 不下发
 * （kind 能力位 spec §6.1 的 probe 契约）。
 */
export async function probeModels(input: {
  baseUrl: string;
  apiKey: string;
  platform: 'openai' | 'anthropic';
}): Promise<{ models: Array<{ id: string; kind: ModelKind | null }>; truncated: boolean }> {
  if (!input.baseUrl.trim() || !input.apiKey.trim()) {
    throw new Error('baseUrl 与 API Key 不能为空');
  }
  const hints = await fetchModelIdsFromEndpoint(
    input.baseUrl.trim(),
    input.apiKey,
    input.platform,
    PROBE_MODELS_TIMEOUT_MS,
  );
  const sorted = [...hints].sort((a, b) => a.id.localeCompare(b.id));
  return {
    models: sorted.slice(0, PROBE_MODELS_LIMIT).map(({ id, kind }) => ({ id, kind })),
    truncated: sorted.length > PROBE_MODELS_LIMIT,
  };
}
