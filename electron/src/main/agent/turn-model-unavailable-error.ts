// electron/src/main/agent/turn-model-unavailable-error.ts
//
// 会话临时模型不可用的类型化错误——零依赖叶子模块，只导出这一个类。
//
// 为什么单独住：抛出方是 AgentRunner（agent-runner.ts），辨认方是 RouterService.routeUserChat
// （对用户手输消息只留会话里的失败气泡、不向发送方上抛）。错误类若住在 agent-runner 里，
// router-service 要做 instanceof 就得直接值引用 agent-runner——它今天对 agent-runner 只有仅类型
// 的 import。静态值依赖本来就是 router-service → … → agent-runner 单向（经 im/context-expander →
// agent/crud → runtime-registry）；把函数体内的动态 import 也算上，两者已经同处既有的大环
// （2026-12-17 收尾按 TypeScript 编译器 API 核实）。既有环不在这里拆；本分支的纪律是
// **不新增直接环边**：两侧都从本叶子取，不给 router-service → agent-runner 添直接值引用。
// 本模块不得 import 任何东西（含类型以外的运行期依赖），改它时别顺手加。

/**
 * 会话临时模型不可用（spec 2026-12-15-member-session-model-override §6.5）：本回合没有
 * 启动（task-config 未发），message 即给用户看的那句文案。类型化是为了让路由层辨认——
 * RouterService.routeUserChat 对用户手输消息只留会话里的失败气泡、不向发送方上抛
 * （与拉起失败同口径），其余错误照旧上抛；kickoff 轮 / 派发 / 断点续跑照旧接到它。
 */
export class TurnModelUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TurnModelUnavailableError';
  }
}
