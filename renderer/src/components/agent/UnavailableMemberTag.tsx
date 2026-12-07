// renderer/src/components/agent/UnavailableMemberTag.tsx
//
// 「插件已停用」行内标记（插件总闸，设计 2026-12-05-plugin-master-switch-agents §3.4 可见层 R6）。
//
// 形状取自已确认的界面定值（task-11-preview-values.md §0「插件已停用在各处的形状」的**形状 C**
// ——最小的那一种）。负责人的要求是同一句「插件已停用」不要有两种样子，所以类名只写在这一处、
// 不逐字复制。消费方（都是管理 / 展示面：保留并标；选择类界面不列不可用的智能体，没有标记）：
//   - agent/TeamsPanel——团队成员与队长的 chip 右侧
//   - task-board/BoardCard、task-board/TaskDetailPanel——执行者名字旁
//
// 分工：判「是否不可用」由调用方经 lib/member-status 做，本组件只负责画；文案取同模块的
// UNAVAILABLE_LABEL（各处不写字面量）。标记本身没有 hover 态、不带图标、不换行。
import { UNAVAILABLE_LABEL } from '../../lib/member-status';
import { BADGE_TONE_CLASSES } from '../ui/Badge';
import { cn } from '../../lib/cn';

/** 形状 C 的类名（定值清单 §0）：布局类逐字；状态色引徽章同源常量 BADGE_TONE_CLASSES.warning
 *  （定值清单 §0「不在组件里重造状态色映射」——与 Badge 的 warning 同一对 token） */
const TAG_CLASS = cn(
  'inline-flex items-center whitespace-nowrap shrink-0 rounded px-1 py-[3px] text-[11px] leading-none',
  BADGE_TONE_CLASSES.warning,
);

/** 「插件已停用」行内标记（形状 C）。无 props：文案与样式都是定值 */
export function UnavailableMemberTag() {
  return <span className={TAG_CLASS}>{UNAVAILABLE_LABEL}</span>;
}
