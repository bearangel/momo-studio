# 周期硬超时顺延（活着不砍）设计

- 日期：2026-12-13
- 状态：已实施（分支 `feat/cycle-hard-timeout-defer`，2026-12-13 合入）
- 上游：`docs/specs/2026-11-22-conversation-cycle-model-design.md`（硬超时一节；实施时在原节就地加注指向本文）
- 分支预命名：`feat/cycle-hard-timeout-defer`

## 问题

周期硬超时看门狗按**绝对年龄**收口：周期开启即挂 `cycleHardTimeoutMin`（默认 60 分钟）定时器（`armCycleHardTimeout`，仅在新周期开启的 `maintainCycleAnchor` else 分支挂一次，周期内追加派发不重挂），到点 `endCycle('timeout')` 无条件中止周期内全部在途链。用户实录（2026-12-13）：投标文件检查任务的子 agent 仍在正常工作，60 分钟到点被强制回收——「正在干活的链被一刀切」。

关键事实（侦察核实）：真正挂死的链**另有判死机器**——链级心跳（`HEARTBEAT_INTERVAL_MS` 60 秒上报）静默超 `HEARTBEAT_DEAD_THRESHOLD_MS`（3 分钟）由 `sweepDead` 判死落 failed、synthetic 回执照常投递、周期随后可自然闭合。硬超时实际砍掉的，恰恰只有「活着但还没跑完」的链。

## 设计（方案乙——活着就绝不砍）

取舍一句话：**到点时周期内还有在途链就不闭合、顺延一个完整窗口重挂看门狗；周期内已无在途链才照旧闭合——此时闭合无链可砍，纯收口兜底。**

### 核心规则

`armCycleHardTimeout` 的到点回调，在既有「迟到定时器丢弃」复核之后、`fire()` 之前加一步：

1. **顺延判定集** = `dispatchRegistry.listInFlight(sessionId)` ∩ `cycleTaskIds(sessionId, cycleNo)`——与 `endCycle` b 步本会中止的链集合**同口径**（含排队中链与等裁决链，它们都在 `listInFlight` 里）。零新信号：在途即活着，判死权在 sweepDead。
2. **集合非空 → 顺延**：记 info 日志（cycleNo、在途链数）并重挂 `armCycleHardTimeout(sessionId, cycleNo, fire)`——回调入口已自删定时器表项，重挂即净新增；fire 闭包沿用周期开启时捕获的那份，不换。重挂时现读设置：顺延期间用户把 `cycleHardTimeoutMin` 调大 / 调小则新窗口生效，改为 0 则不再武装（符合「0=关」意图）。
3. **集合为空 → 走既有 `fire()`**（`onCycleHardTimeout` → `endCycle('timeout')`）——此时 b 步 abort 循环天然空转（无链可砍），闭合动作只剩聚合注入、汇总卡与锚点闭合；b0 升级登记同样空转（in_flight 已空）。

### 不变项

- 设置语义不变：`cycleHardTimeoutMin` 默认 60、0=显式关、非法回退默认；无 UI 暴露面（现状即如此，不新增）
- `endCycle('timeout')` 各步骤、聚合注入、汇总卡、`natural` / `user` 两类闭合路径一行不动
- 看门狗的剩余职责：周期内已无在途链却未自然闭合时的兜底收口（典型：链全落定后队长自身无限循环——到点聚合注入指令收口）
- 周期闭合路径既有的 `disarmCycleHardTimeout` 取消逻辑不变（顺延中的定时器随闭合取消；迟到触发也有周期号复核丢弃）
- 重启后既有开周期本就无人重挂看门狗（模块级内存态，现状不变）
- renderer / IPC / DB / 线协议零改动

### 已接受的取舍（乙的代价，负责人 2026-12-13 拍板）

- **跑飞但持续产出的链不再被硬超时收口**：周期可无限顺延。控制面 = 会话级急停（停止按钮 / `stopAll`）+ sweepDead（真死链）+ 心跳阈值
- **等裁决（needs_input）链不触发硬收口**：等待队长拍板是合法状态（与 `natural` 闭合的 AL-R35 豁免同向）；出口 = 队长 followup 复位 / 链级取消 / 用户停止
- **派发循环（队长不断派新链）周期不闭合**：同第一条，控制面是用户

## 测试面

- 到点有在途链 → 顺延：不闭合、链不被中止、定时器重挂（新窗口可再触发）
- 到点无在途链 → 照旧闭合（现行为回归锁）
- 顺延后再到点、链已全部落定 → 闭合
- 排队中链 / 等裁决链在途 → 顺延（它们在 `listInFlight`）
- 顺延期间设置改为 0 → 重挂时读新值 → 不再武装
- 既有行为不破：周期已闭合 / 翻新时迟到定时器丢弃；settings 0 → 开周期不武装
- 顺延日志可断言（cycleNo + 在途链数）

## 反目标

- 给顺延加次数 / 总时长上限（那是方案甲，已被否）
- 到点转用户询问（方案丙，已被否）
- 动 `endCycle` 的中止步骤本身（闭合**时机**变了，闭合**动作**不变）
- 新增任何「活跃度阈值」判定（在途即活着，判死权在 sweepDead）

## 附录 B：收尾小批次（2026-12-13 立项，负责人批准「统一立项调整」）

终审延后项的统一处置，分支 `fix/cycle-defer-followups`（fix 口径：不动版本号）：

1. **顺延日志字段改名**：`timeoutMin` → `expiredTimeoutMin`——原字段记的是刚到期的旧窗口值，重挂现读设置后新窗口可能已变（可读性）。
2. **行为锁：重挂窗口随设置正向变化**——窗口内 60→30，第二跳恰在 30min 触发（把「重挂现读设置」从机制锁升为行为锁；D4 只锁了 0=关方向）。
3. **行为锁：顺延后 natural 闭合先于下一跳**——重挂的定时器被 `endCycle` 的 disarm 取消、无迟到触发（机制分各有锁，补组合端到端锁）。
4. **commit 双前缀**（`73df6432` 混用 `test:`+`fix:`）：不改已推历史（改写 = force-push，不值）；作为 Conventional Commits 单类型纪律记录在案，零代码动作。
5. **顺延可见性（主项）**：defer 分支落一条 system 行并经 `pushCycleRow` 实时推送（与锚点 / 汇总卡同通道）——`eventType: 'cycle_deferred'`、body「【周期顺延】周期 #N 到点时仍有 K 条链在途，已顺延重挂看门狗——链完工后自然闭合」（≤80 字符，`SystemEventCard` 居中窄卡完整显示）。**renderer 零改动**（`sender='system'` 顶层行 → `MessageBubble` → `SystemEventCard` 既有通道）；不 steer 队长、不叫起、不询问——纯可见性记录（评审原建议的「user_note 注入队长」会让队长回话，超出可见性诉求，不取）；每次 defer 落一行（长周期多行 = 诚实的时间线记录）；落库 / 推送失败 fail-soft（warn 不中断顺延）。**已知行为（终审 Minor 1 收口）**：defer 行经 turn-reconstructor 的历史重建以 user 轮进队长后续上下文（空闲期落库行的 D18 既有通道，锚点 / 汇总卡同走）——与「不 steer」不冲突（steer 是打断当前回合，历史是下一回合被动读到）；文案纯描述不含指令，最坏影响是队长回复里顺带提一句。若日后队长回复被带偏，修法 = owner 单位 walk 按 eventType 过滤（与 receipt / handoff 的 contextJson 豁免同位）。

（已实施：分支 `fix/cycle-defer-followups`，2026-12-13 合入；行为锁 ③-D8 / ③-D9 按 momo-test-rules 变异证明有牙——变异 A「重挂不读设置」红 D8+D4、变异 B「闭合不 disarm」红 D9+①，均还原后全绿。）
