// renderer/src/lib/session-model-label.ts
//
// 会话成员「模型行」的判定与派生文案（spec 2026-12-15-member-session-model-override-design
// §9.3 头部芯片 / §9.4 浮层「恢复默认」行 / §9.6 会话成员面板第二行）。
//
// 三态的唯一判定点——三个显示面共用，不各写一份：
//   - temp：本会话给该成员设了临时模型 → 显示模型名 +「临时」
//   - follow：没有临时模型、成员配置里有模型 →「跟随配置 + 模型名」（芯片只显示模型名）
//   - unconfigured：都没有 →「未配置」
//
// 两条口径：
//   - 旧载荷兼容（§8）：sessionModel / configuredModel 缺键（undefined）按 null 处理，不崩
//   - 模型名为空（null / 缺键 / 空串）一律按「没有」（任务 10 评审口径）——空串不留一处特判
//
// 零依赖叶子模块：只 import 类型。

/** 模型引用的最小形状（SessionMemberInfo.sessionModel / configuredModel 与 SessionModelRef 都满足） */
export type ModelRefLike = { providerId: string; modelName: string };

export type ModelLineState =
  | { kind: 'temp'; modelName: string }
  | { kind: 'follow'; modelName: string }
  | { kind: 'unconfigured' };

/** 成员没有模型时的占位文案 */
export const NO_MODEL_LABEL = '未配置';

/** 成员未配置模型时浮层「恢复默认」行的说明（此时恢复 = 回到没有模型） */
export const RESET_NO_CONFIG_LABEL = '恢复默认（配置里没有模型）';

/** 模型名；模型引用缺失或模型名为空串 → null */
function nameOf(model: ModelRefLike | null | undefined): string | null {
  const name = model?.modelName;
  return name ? name : null;
}

/**
 * 模型的显示名：模型名非空 → 模型名；空串 / null / 缺键 →「未配置」。
 * 成员卡片与成员编辑弹窗显示成员生效模型时走这里（与三态判定同一口径）——不各写 `?.modelName ?? '未配置'`，
 * 那样空串会渲染成一片空白。
 */
export function modelLabelOf(model: ModelRefLike | null | undefined): string {
  return nameOf(model) ?? NO_MODEL_LABEL;
}

/** 三态判定：有临时 → temp；无临时、成员配置里有 → follow；都没有 → unconfigured */
export function modelLineState(
  sessionModel: ModelRefLike | null | undefined,
  configuredModel: ModelRefLike | null | undefined,
): ModelLineState {
  const temp = nameOf(sessionModel);
  if (temp !== null) return { kind: 'temp', modelName: temp };
  const follow = nameOf(configuredModel);
  if (follow !== null) return { kind: 'follow', modelName: follow };
  return { kind: 'unconfigured' };
}

/**
 * 当前生效的模型引用（临时优先，其次成员配置）；都没有 → null。
 * 浮层拿它决定「当前模型打勾」与「刚打开时默认展开哪个供应商」。
 */
export function effectiveModelRef(
  sessionModel: ModelRefLike | null | undefined,
  configuredModel: ModelRefLike | null | undefined,
): ModelRefLike | null {
  if (nameOf(sessionModel) !== null && sessionModel) return sessionModel;
  if (nameOf(configuredModel) !== null && configuredModel) return configuredModel;
  return null;
}

/** 浮层「恢复默认」行的文案：成员配置里有模型 →「恢复默认（跟随配置 X）」；没有 → 说明配置里没有模型 */
export function resetLabelOf(configuredModel: ModelRefLike | null | undefined): string {
  const name = nameOf(configuredModel);
  return name === null ? RESET_NO_CONFIG_LABEL : `恢复默认（跟随配置 ${name}）`;
}

/**
 * 芯片上 ✕ 的 title（预览：`title="恢复默认（glm-4.7）"`）：成员配置里有模型 →「恢复默认（X）」，
 * 没有 → 与浮层那一行同一句。单独一个函数而不是对 resetLabelOf 的结果做字符串手术——
 * 模型名里恰好含「跟随配置」时手术会误删。
 */
export function resetTitleOf(configuredModel: ModelRefLike | null | undefined): string {
  const name = nameOf(configuredModel);
  return name === null ? RESET_NO_CONFIG_LABEL : `恢复默认（${name}）`;
}

/**
 * 会话里的主智能体：建会时标了 isLeader 的那个成员；没有 isLeader 时取第一个成员；空清单 → null。
 * 会话头部的模型芯片与「同步到其他成员」都以它为对象。
 */
export function leaderOf<T extends { isLeader: boolean }>(members: readonly T[]): T | null {
  return members.find((m) => m.isLeader) ?? members[0] ?? null;
}
