// electron/src/main/agent/model-not-configured-error.ts
//
// 「智能体没有配置模型」的类型化错误——零依赖叶子模块，只导出这一个类。
//
// 抛出点两处（message 逐字相同，既有断言不变）：member-runtime-opts.buildMemberRuntimeOpts
// （拉起链 / 池内重配置共用的重算链）与 spawn-helpers.buildSpawnOpts（手动启动等入口的校验）。
// 辨认方是 RouterService.writeSpawnFailureBubble——按错误类型给失败气泡换标题（隔离真机验收
// 缺陷 D2 的修复，2026-12-18）：未配置模型时不再一律说「模型服务不可用（供应商已删除或密钥丢失）」，
// 那句会把用户引向设置 → 模型服务，而那里查不出问题。
//
// 为什么单独住（先例：turn-model-unavailable-error.ts）：抛出方（spawn 链 / 重算链）与辨认方
// （router-service）之间不添直接值引用——本分支的纪律是不新增直接环边，两侧都从这个零依赖
// 叶子取。本模块不得 import 任何东西（含类型以外的运行期依赖），改它时别顺手加。

/**
 * 成员的有效定义（成员配置 ?? 定义）没有模型供应商——运行时装配不出 AGENT_CONFIG。
 * 类型化是为了让接待路由辨认（失败气泡按它换标题）；message 即 details 段的主进程原话。
 */
export class ModelNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelNotConfiguredError';
  }
}
