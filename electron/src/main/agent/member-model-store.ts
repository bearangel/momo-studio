// electron/src/main/agent/member-model-store.ts
//
// 成员配置模型的写入（spec docs/specs/2026-12-15-member-session-model-override-design.md §7.1 / §7.3）。
// 只落 workspace_agent_members 的模型三列（model_provider_id / model_name / thinking_json），
// 不碰定义——成员的模型配置是工作空间级的，与同名智能体在别的工作空间的成员无关。
//
// 写入方共用三处：界面 IPC agent:setMemberModel（成员编辑弹窗）、智能体自改
// update_agent_profile 的 model 块（resource-ops.opUpdateProfile）、跨节点镜像落位
// （hub/mirror-applier 的模型配平链与自愈②）。读取一律经 agent/member-model.ts 的解析链，
// 本模块只管写。
//
// 叶子纪律：只依赖 storage/db、llm/provider-presets（零依赖叶子）与类型模块——
// 调用方里有在解析链闭包内的模块（resource-ops——按「含函数体内动态 import」的宽口径它在
// 闭包内，见 AGENTS.md「模型三层取值」），这里多引一个重依赖就可能成环。
// 成员存在与否、供应商是否存在由调用方在各自的入口校验（IPC 入参不可信、op 入参不可信）；
// 本模块只兜住「成员行不存在」这一种静默失败——UPDATE 命中 0 行不是写成功。

import { getDb } from '../storage/db';
import { parseThinkingConfig } from '../llm/provider-presets';
import type { MemberModelRef } from './types';

/**
 * 写成员的模型配置。
 *   - model 非 null：三列整体覆盖；thinkingJson 为 null 时写 NULL（= 跟随模型级，
 *     不继承定义的思维配置，spec §5.2）
 *   - model 为 null：三列整体清空（= 恢复跟随定义）
 * 三列恒同时写 / 同时清——不留半截行（半截行读侧按没有配置处理，界面上看不出也清不掉）。
 * 思维配置的形状在这里守住（写通道源头校验，口径同 crud.assertThinkingConfigShape）：
 * 坏形状抛错、零写入，不让坏值落库后被读侧静默读成 null。
 * 成员行不存在 → 抛「成员不存在」（UPDATE 命中 0 行不是写成功）。
 */
export function writeMemberModelOverride(instanceId: string, model: MemberModelRef | null): void {
  if (model !== null && model.thinkingJson !== null && parseThinkingConfig(model.thinkingJson) === null) {
    throw new Error(
      `thinkingJson 形状非法（须为 { mode: 'auto' | 'off' | 'on', effort: string | null }）: ${JSON.stringify(model.thinkingJson)}`,
    );
  }
  const result = getDb()
    .prepare(
      `UPDATE workspace_agent_members
          SET model_provider_id = ?, model_name = ?, thinking_json = ?
        WHERE instance_id = ?`,
    )
    .run(
      model?.providerId ?? null,
      model?.modelName ?? null,
      model?.thinkingJson ? JSON.stringify(model.thinkingJson) : null,
      instanceId,
    );
  if (result.changes === 0) {
    throw new Error(`成员不存在: ${instanceId}`);
  }
}
