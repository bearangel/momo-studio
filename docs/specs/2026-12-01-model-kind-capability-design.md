# 模型用途类别（kind）能力位 + 远端拉取自动标注 设计

- 日期：2026-12-01
- 状态：已实施（2026-12-01，分支 `worktree/model-kind`；设计与计划文档 `257274a6`，实现提交 `ed97ea6f` … `9a6d8d94`；计划 `docs/plans/2026-12-01-model-kind.md`）。实施期修订与已知限制见附录 A，消费面矩阵见 `.omo/feature-matrices/2026-12-01-model-kind.md`（gitignored）。
- 主题域：模型服务（provider 域）· 设置 → 默认模型
- 取舍一句话：**「远端标注尽力而为，静态目录兜底，用户覆盖终审」——三层来源拼出模型用途真值，消费面按用途过滤，杜绝把 chat 模型挂上向量/重排位**

## 1. 背景与动机

用户在 dev 环境观察到：设置 → 默认模型的**向量模型卡与重排模型卡默认挂着 glm5.3-flash**（一个 chat 模型）。排查定性（2026-12-01）：

1. **系统没有「模型用途类别」概念**。`provider_models` 表、预设表（`PresetModel`）、正则目录（`model-catalog.ts`）、`ProviderModel` DTO 只有 `vision`（视觉，migration 045/046 起）与 `reasoning`（思维）两个能力位；全仓 grep `embedding|rerank` 除设置存储字段外零命中。
2. **向量/重排默认模型「只存不消费」**。`defaultEmbeddingModel` / `defaultRerankModel` 在主进程只有 `settings/crud.ts` 读写，无消费点（注释「向量/重排 2.1 知识库启用」，知识库未立项）。挂错模型目前零实际后果，纯展示层误导。
3. **「挂上 glm5.3-flash」的直接机制**是 `DefaultModelSettings.tsx` 的客户端默认填充：未配置字段填「首供应商首启用模型」，**完全不看能力**；模型下拉也无过滤。用户真实库 `global_settings` 表为空——从未保存过，看到的完全是 UI 拼的默认值。
4. 顺带发现：**多模态识别已存在**（预设表 `vision: true` + `resolveVisionCapability` resolve 链），但多模态卡下拉没有拿它过滤；且 renderer 端 `PresetModel` 类型已与 electron 端漂移（少 `vision` 字段）。

本设计给模型补「用途类别 kind」能力位，并接通远端拉取的自动标注（方案 B，用户 2026-12-01 拍板）。

## 2. 目标 / 非目标 / 反目标

**目标**

- G1：任何模型行能回答「它是 chat / embedding / rerank」——三层来源 resolve：用户覆盖列 → 预设表 → 名字正则兜底，缺省 `chat`。
- G2：远端拉取（「获取模型列表」）时尽力解析能力元数据，拉取即自动标注（OpenRouter 等带 modality 的商拿到真值）。
- G3：设置 → 默认模型四卡按用途过滤下拉与默认填充；无候选给空态引导，**不再错挂 chat 模型**。
- G4：agent 模型选择面（表单 / 引导页）排除 embedding / rerank——agent 只用 chat 模型，挂错必炸。
- G5：预设表补直连商可查证的 embedding / rerank 条目（向量卡/重排卡有真候选）。

**非目标**

- N1：不实现知识库（RAG）本身、不消费 `defaultEmbeddingModel` / `defaultRerankModel`（本设计只把配置面做对，消费端契约留给知识库立项）。
- N2：不做运行时试探（发请求探测能力）。「测试连接」挂探测属远期增量。
- N3：不动 spawn / 运行时——kind 不进 `AGENT_CONFIG`、不进 hub 快照（模型绑定段不带 kind，目标节点自行 resolve）。
- N4：不对存量 `provider_models` 行做一次性回填固化（照抄 vision 先例：行保持 NULL 走 resolve，预设表翻转可传导）。

**反目标**

- A1：把向量/重排默认模型挂回「首启用模型」式的无能力判定默认值。
- A2：为不存在的消费者扩 kind 值域（audio / image-gen 等）——有消费场景再扩。
- A3：远端标注覆盖用户显式设置（拉取幂等，永不改既有行——见 §5.3）。

## 3. 核心概念

```ts
/** 模型用途类别（与 vision 正交：vision 是输入能力，kind 是用途族） */
type ModelKind = 'chat' | 'embedding' | 'rerank';
```

- **vision 与 kind 正交**：embedding 模型无所谓 vision；chat 模型可以带 vision。多模态判定继续走既有 vision 链，本设计只补消费（§7.4）。
- **kind 是本机配置概念**：跨节点（hub 快照 / 委派）不传递，目标机按自己的预设表 + 正则自行 resolve（模型名一致则判定一致）。

## 4. 方案取舍（Approaches）

三个候选（详见与用户的方案讨论，2026-12-01）：

| 方案 | 内容 | 取舍 |
|---|---|---|
| A. 静态能力目录 | 只加 kind 三层 resolve（预设表/列/正则）+ 消费过滤 | 零网络依赖，但聚合商/本地商拉来的一堆模型名全靠正则猜 |
| **B. A + 远端拉取自动标注（本设计，用户拍板）** | fetch 层尽力解析 modality 元数据，拉取即标注 | 直连官方端点（OpenAI/智谱/DeepSeek…）拿不到 modality——必须保留 A 的兜底层，故 B = A 全量 + fetch 标注增量 |
| C. 运行时试探 | 发最小请求实测 | 慢、有副作用、不能进默认逻辑——不采纳，远期挂「测试连接」 |

**远端元数据现状（2026-12-01 查证）**：

| 供应商 | 端点 | 能力字段 |
|---|---|---|
| OpenRouter | `GET /api/v1/models` | `architecture.input_modalities`（text/image/audio/file）、`architecture.output_modalities`（text/embeddings/rerank/decisions/image）、`context_length` ——**唯一可靠源** |
| LM Studio | `/v1/models`（OpenAI 兼容层） | 只有裸 id（富元数据在 native `/api/v1/models`，不在兼容层） |
| Ollama | `/v1/models` | 只有裸 id（capabilities 在 `/api/tags`） |
| OpenAI 官方 / 智谱 / DeepSeek 等 | `/v1/models` | 只有裸 id |

结论：**远端标注是「尽力而为」层**——OpenRouter 用户拿到真值，其余全靠预设表 + 名字正则。设计上三层缺一不可。

## 5. 数据层设计

### 5.1 DB（migration 092）

`provider_models` 加列：

```sql
ALTER TABLE provider_models ADD COLUMN kind TEXT NULL;
-- CHECK (kind IS NULL OR kind IN ('chat','embedding','rerank'))
```

三态语义照抄 vision（migration 045/046）：
- `'chat' | 'embedding' | 'rerank'` = 显式值（**用户覆盖或远端标注落值，不区分来源**——见下方取舍）
- `NULL` = 未决定 → 走 resolve 链

**取舍（不区分「用户显式值」与「远端标注值」）**：远端真值本就该压过静态目录（预设表）；区分两来源要多一列 + resolve 分叉，收益仅是「预设表升级可传导到远端标注行」——但预设表对聚合商模型本来就没有条目，传导无从谈起。简单性胜出。用户显式改过 = 显式值，拉取幂等永不覆盖（§5.3），无冲突面。

### 5.2 resolve 链（单点）

新函数 `resolveModelKind(providerId, modelId): ModelKind`，放 **`provider-crud.ts`**。

> 位置裁定（builder check #5，2026-12-01）：与 `resolveVisionCapability` 不同，kind 的消费方全在**读侧**（`listProviderModels` / `opListModels`），而 `spawn-helpers.ts` 已 import `provider-crud.ts` 且其文件头明文「依赖单向零环」——放 spawn-helpers 会造成 `provider-crud ↔ spawn-helpers` 循环依赖。放消费方所在文件即零环。`effectiveVision` 富化同理 inline 在 `listProviderModels`（与 spawn 期 `resolveVisionCapability` 逻辑相似但职责不同——一为列表富化、一为 spawn 期 resolve，不强行共享抽象）。

```
provider_models.kind 有值 → 用它
→ 预设表 PresetModel.kind → 用它
→ 名字正则目录（model-catalog.ts 新增 lookupKindByPattern）→ embedding / rerank 判定
→ 缺省 'chat'
```

名字正则（保守，只匹配强特征词；实现时定稿，防误伤优先）：
- embedding：`/embed/i`、`/^bge-/i`、`/e5(-|$)/i`（text-embedding-3、embedding-2/3、bge-m3、multilingual-e5、gte 系不含 embed 的另议）
- rerank：`/rerank/i`（rerank、bge-reranker、jina-reranker）

误判风险控制：正则是最底层兜底，用户可在 UI 一键覆盖（§7.3）。

### 5.3 拉取幂等（既有语义，红线保持）

「获取模型列表」落库走既有 `INSERT OR IGNORE` / 幂等 upsert：**已存在的行不动，标注只落新行**。用户改过 kind 的行永远不会被拉取覆盖——这是 A3 反目标的机制保证。

### 5.4 预设表（PresetModel 扩展）

```ts
export interface PresetModel {
  // …既有字段
  /** 用途类别（缺省 'chat'） */
  kind?: ModelKind;
}
```

直连商补可查证条目（实现时按「可查证才录 + 来源注释」原则逐条核，候选）：
- 智谱：`embedding-3`（向量）
- OpenAI：`text-embedding-3-small` / `text-embedding-3-large`
- 通义：`text-embedding-v3` / `text-embedding-v4`、`gte-rerank`（以官网为准）
- rerank：预设表现有 11 家直连商大多无公开 rerank 端点——**没有可查证条目就不录**，不留猜测行

**种子行为**（与 vision 种子一致）：新创建供应商时种子行 `kind=NULL`，能力真相留在预设表（预设翻转可传导）。**存量供应商不会自动获得新预设条目**——需手动添加模型（行 NULL → 预设表 resolve 命中）或走远端拉取。这是已接受的限制（同 vision 新条目传导语义）。

### 5.5 DTO（ProviderModel 富化）

`ProviderModel`（electron `provider-crud.ts` + renderer `types.d.ts` 双端同步）增字段：

```ts
export interface ProviderModel {
  // …既有字段
  /** 用途类别（resolve 生效值：列→预设→正则→'chat'；只读） */
  kind: ModelKind;
  /** 用户/远端落库的显式值；null=未决定（走 resolve，UI 覆盖控件用） */
  kindOverride: ModelKind | null;
  /** 视觉输入 resolve 生效值（列→预设→false；只读——多模态卡过滤的正确口径） */
  effectiveVision: boolean;
}
```

`effectiveVision` 是顺带修的语义坑：现有 DTO 的 `vision` 是**用户覆盖列 raw**（NULL→false），预设表 `vision: true` 的种子行在 DTO 里是 false——多模态卡若按 `m.vision` 过滤会把「预设有多模态」的模型误排除。`vision` 字段保留原语义（用户列），`effectiveVision` 是生效值。

**顺带修 renderer `PresetModel` 漂移**：补 `vision?: boolean`（与 electron 端对齐）。

## 6. fetch 层设计（方案 B 核心）

### 6.1 底层形态扩展

`fetchModelIdsFromEndpoint` 返回形态从 `string[]` 扩为：

```ts
export interface RemoteModelHint {
  id: string;
  /** 尽力解析的用途类别；解析不出 = null（不猜） */
  kind: ModelKind | null;
  /** 尽力解析的视觉输入；解析不出 = null */
  vision: boolean | null;
}
```

解析规则（逐条目尽力，**识别不了的字段形态一律忽略、只取 id**——坏形状不炸，沿用现有「data 条目缺字符串 id 才抛错」的容忍线）：
- `architecture.output_modalities` 含 `'embeddings'` → kind=embedding；含 `'rerank'` → kind=rerank；否则含 `'text'` → kind=chat
- `architecture.input_modalities` 含 `'image'` → vision=true
- **名字正则兜底在 fetch 层同样跑一遍**（OpenAI 官方拉 `text-embedding-3-large` 时无 modality 字段，名字能判）——与 §5.2 resolve 链共用同一正则函数（model-catalog 导出，fetch 侧 import）
- 其余一切未知字段忽略

两个既有消费者同步升级：
- `fetchRemoteModels`（落库后通道）→ 返回 `RemoteModelHint[]`
- `probeModels`（引导表单，零副作用）→ 返回 `Array<{ id: string; kind: ModelKind | null }>` + truncated

### 6.2 IPC 契约面（momo-boundary-rules：两端同 commit + 契约测试 + 双 typecheck）

| 通道 | 现形态 | 新形态 | 备注 |
|---|---|---|---|
| `provider.fetchModels(pid)` | `Promise<string[]>` | `Promise<RemoteModelHint[]>` | 返回标注，落库仍由 renderer 驱动（保留现状语义） |
| `provider.addModel(pid, modelId)` | 两参 | 增可选第三参 `hint?: { kind?: ModelKind; vision?: boolean }` | 增量可选参，既有调用零变化 |
| `provider.setModelKind(pid, modelId, kind \| null)` | （新增） | `Promise<void>` | 三态覆盖；null=清除回 resolve。与 `setModelVision` 完全同构 |
| `provider.listModels(pid)` | `ProviderModel[]` | 增 `kind` / `kindOverride` / `effectiveVision` | 增量字段，旧消费方不读不受影响 |

renderer 消费方改造点（三处 `fetchModels → addModel` 循环，builder check #4b 确认全部枚举）：`ProviderModelPicker.handleFetch`、`ProviderModelList.handleFetchAll`、`ProviderStep.refreshExistingFromRemote` 的 `for (const id of ids) addModel(pid, id)` 循环改为 `for (const h of hints) addModel(pid, h.id, h)`。`hint` 为可选参——**漏改能编译通过但静默丢标注**，契约测试须覆盖全部三处（防回归）。

**取舍（落库留在 renderer 驱动，不收进主进程）**：保留「拉清单→renderer 逐条落库」的现有职责划分，契约变化是「增量字段 + 可选参」；收进主进程要改 fetchModels 行为语义（拉取即落库），影响面大且无额外收益。

## 7. 消费面设计

### 7.1 DefaultModelSettings（设置 → 默认模型四卡）

- **过滤**：会话卡只列 `kind='chat'`；多模态卡只列 `kind='chat' ∧ effectiveVision`；向量卡只列 `kind='embedding'`；重排卡只列 `kind='rerank'`。下拉下方一行提示「已按用途隐藏 N 个不适用模型」（硬过滤 + 计数提示，不置灰混排——置灰会让「为什么选不了」更难解释）。
- **默认填充（builder check #2 裁定）**：未配置字段在**全部供应商范围**内按 kind 找首个启用模型（供应商+模型一起定，多供应商用户开箱即用）；**无候选 → 留空**（不填 chat 模型——本设计的直接动机）。取舍：仅扫首供应商实现更简，但「默认模型」的语义就该是全局智能默认；init 逻辑从「已保存字段 + 首供应商」扩为「全部供应商的模型列表」（现状 init 已按 needList 批量拉取，扩展集合即可）。空态文案（全局口径）：向量卡「暂无可用向量模型——去模型服务添加（如 embedding-3），或切换有向量模型的供应商」。
- **`handleProviderChange` 的 fillModel 在所选供应商内按 kind 过滤**（现状是 enabled[0]）；该供应商无该 kind 候选 → 模型下拉空 + 局部空态提示。
- **已保存值不满足新过滤的渲染（裁定 3，用户 2026-12-01 定稿：不符合要求的模型不得出现在选项中，防止误选）**：选项列表 = 纯过滤后候选，**不追加任何「不适用」项**；已保存值不合时（典型：多模态卡今天存在 glm-4.5 上）→ 模型下拉显示为空 + 卡内一行警示「已保存的模型 glm-4.5 不适用于此用途，请重新选择」。global_settings 原值保留至用户主动保存新值或清除（不静默删除数据，但 UI 上没有任何途径把它选回来）。
- **徽标文案**：删除「2.1 知识库启用」futureBadge（知识库未立项，文案已过时误导）；desc 补用途说明——向量卡「知识库文档向量化用；当前版本暂无功能消费，配置先行」、重排卡同构。

### 7.2 ProviderModelPicker（agent 表单模型选择）+ ProviderStep（引导页）

- 下拉候选排除 `kind ∈ {embedding, rerank}`（agent 只用 chat 模型；vision 不排除——vision 只影响可用性，不排除用户选择）。存量绑定为非 chat（脏配置）时不作为选项出现：下拉显示空 + 警示「当前绑定的模型不适用于对话，请重新选择」（同 §7.1 纯净选项裁定）。
- **ProviderStep 三个 auto-pick 站点同步跳过非 chat（builder check #4a，硬裁定）**：probe 合并后的 `merged[0]`、自定义拉取后的 `r.models[0]`、已有供应商刷新的 `enabled[0]`——只过滤选项不过滤 auto-pick 会让 onboarding 把 embedding 模型绑成 `defaultChatModel`（持久影响，恰是 G4 要防的 bug 类）。
- ProviderStep 引导页：手选下拉同样排除；probeModels 返回的 kind 提示可用于候选行标注徽标（加分项，非必须）。

### 7.3 ProviderModelList（模型服务页模型行）

- 行内 kind 徽标（chat 不显、embedding 显「向量」、rerank 显「重排」——chat 是缺省态不占视觉噪音）。
- 行内覆盖控件：三态下拉（自动 / 向量 / 重排 / 会话），与 vision 开关同位同交互模式；「自动」= 置 NULL 回 resolve。
- 显示口径用 `kind`（生效值），控件初始值用 `kindOverride`。

### 7.4 不改的面（显式裁定，详见消费面矩阵）

- `resolveVisionCapability` / spawn 侧：vision 运行时逻辑零改动（本设计只接配置面消费）。
- hub 快照 / 委派 / publish：模型绑定段不带 kind（N3）。
- `opListModels`（resource-ops，会话内 `list_models` 工具）：**透传 kind，不做服务端硬过滤（builder check #1 裁定）**。理由：该工具同时服务「建号选模型」与「用户问有哪些模型」两类问法，服务端过滤会让后者的答案失真（用户明明有 embedding 模型，工具说没有）；kind 作为增量字段随行透出，`list_models` 工具描述补一句「为 agent 选对话模型时只应选 kind=chat 的行」——LLM 有标签可依，G4 在会话内路径为尽力而为（可接受：与「幻觉调用不可见工具」同类残余风险，执行体不校验）。**同触碰口径对齐**：`opListModels` 现传 raw `m.vision` / `m.contextWindow`（用户列，种子行 NULL 被误读 false/未知）——与 §5.5 同一个坑，本次一并对齐 `effectiveVision` / `effectiveWindow`。

## 8. 消费面矩阵

见 `.omo/feature-matrices/2026-12-01-model-kind.md`（feature-scope-rules W1–W4 产物，随本设计评审）。要点：

- 锚①（能力名消费点）：`ProviderModel` / `listModels` / `fetchModels` / `addModel` 全部消费方已枚举（blast radius + grep）。
- 锚②（展示面）：默认模型四卡、agent 表单选择器、引导页选择器、模型服务列表。
- 锚③（状态翻转）：kind 是新增能力位非翻转类，无既有判定函数调用方；新增判定函数 `resolveModelKind` 的调用方即 §7 消费面。
- 生命周期列：新建（预设种子含新条目）/ 存量（行 NULL 走 resolve，无新种子——已接受限制）/ builtin 只读（预设表 = 代码内常量，发版管理）。

## 9. 测试策略

| 层 | 用例 |
|---|---|
| migration 092 | 列存在、CHECK 约束拒绝坏值、旧行 NULL |
| `resolveModelKind`（provider-crud） | 四层链逐层覆盖：列值压预设、预设压正则、正则命中 embed/rerank 名、缺省 chat |
| `fetchModelIdsFromEndpoint` | OpenRouter architecture 形态解析、无字段端点只取 id、名字正则兜底、坏条目容忍 |
| `fetchRemoteModels`/`addModel` | 标注落新行、幂等（既有行不被覆盖——A3 红线回归锁）、hint 缺省不写 |
| `setModelKind` | 三态：设值 / 置 NULL 回 resolve / 坏值拒绝 |
| `listProviderModels` | kind / kindOverride / effectiveVision 富化正确（含「预设 vision:true 种子行 NULL 列」的 effectiveVision=true 用例） |
| 契约 | `fetchModels` 新形态双端一致；`listModels` 增量字段形状锁；**三处 fetch→addModel 循环全部携带 hint**（可选参漏改可编译——回归锁逐处断言，builder check #4b） |
| renderer | 四卡过滤与默认填充（含：无候选空态、**跨供应商默认填充**〔供应商 A 无 embedding、供应商 B 有→落 B〕、**已保存值不满足过滤→选项纯净 + 警示提示行**〔多模态卡存 glm-4.5 场景，该值不得作为 option 出现〕）；ProviderModelPicker 排除（存量 embedding 绑定同警示规则）；ProviderModelList 覆盖控件三态；**ProviderStep 三 auto-pick 站点跳过非 chat**（merged[0] / r.models[0] / enabled[0]） |
| opListModels | kind 透传 + **effectiveVision/effectiveWindow 口径对齐**（种子行不再误读 false） |

## 10. 风险与已知限制

- **正则误判**：名字带 embed 的 chat 模型（罕见）会被判 embedding——用户可覆盖；正则仅兜底层。
- **直连商无 /models 端点**：拉取失败是现状（fetchListHint 商才预期拉取）；直连商靠预设条目 + 手动添加，行为不变。
- **存量供应商无预设新条目**（§5.4 已接受限制）：靠手动添加模型（resolve 命中）或拉取。
- **会话内建号的非 chat 选择为尽力防范**（§7.4）：kind 透传 + 工具描述引导，LLM 仍可能选错——与「幻觉调用不可见工具」同类残余，不在执行体强校验（kind 不进运行时，N2/N3）。
- **kind 与未来知识库的接缝**：本设计只做配置面；知识库立项时消费端契约（OpenAI `/embeddings` 兼容协议为主流，rerank 协议各家不一）另行设计——kind 值域即为此预留。
- **预设表人工维护**：与 vision / reasoning 现状一致（已接受的模式）。

## 11. 实施边界

按项目惯例拆 SDD 任务书（writing-plans 阶段产出）。预计涉及：

- electron：migration 092、`provider-presets.ts`（PresetModel + 条目）、`model-catalog.ts`（正则）、`provider-crud.ts`（列 / `resolveModelKind` 单点 / fetch 形态 / setModelKind / 列表富化）、`resource-ops.ts`（opListModels 透传 + 口径对齐）、`resource-tools.ts`（`list_models` 工具描述补一句 chat 引导）、`provider-ipc.ts`
- renderer：`types.d.ts`（PresetModel 漂移修复 + ProviderModel 扩展 + IPC 形态）、`DefaultModelSettings.tsx`、`ProviderModelPicker.tsx`、`ProviderModelList.tsx`、`ProviderStep.tsx`（含三 auto-pick 站点）
- 测试：§9 全表
- UI 变更走 momo-ui-preview-rules 门禁：四卡过滤交互与模型行 kind 控件属 P1/边界情况，实现前出静态预览确认（徽标/控件形态与 vision 开关同位，有既定形态先例）

## 附录 A：实施期修订（2026-12-01）

实施（计划 `docs/plans/2026-12-01-model-kind.md`，实现提交 `ed97ea6f` … `9a6d8d94`）期间，各任务评审与用户确认发现了**计划写错、设计未覆盖、或需用户拍板**的地方，由控制方逐条裁定。本附录只收改变「要做什么」的裁定与实施后带着的已知限制，每条写清决定了什么、为什么、错了的代价；派单、评审会话、修复轮次等过程记录留在台账（`.superpowers/sdd/2026-12-01-model-kind/progress.md`，gitignored）。正文保持设计评审时的原貌、未删改，本附录是对它的补充与细化。编号 MK-R1 … MK-R9 为便于引用而设，与计划任务号无对应关系。

| 编号 | 决定 | 理由 | 错了的代价 |
|---|---|---|---|
| MK-R1 | **`upsertProviderModel` 的第 4 参是 `vision`，`hint` 是第 5 参**（计划 Interfaces 块把第 4 参写成 `contextWindow`） | 计划笔误。该函数既有签名为 `(providerId, modelId, contextWindow, vision)`——vision 自 migration 045/046 起就在第 4 位；hint 是本特性新增的末位可选参，插在中间会打乱既有调用方 | 无（实现侧按实际签名适配正确；若按计划字面实现，既有调用方全部错位） |
| MK-R2 | **实施文件清单补 `electron/src/preload/index.ts`**：新增 `setModelKind` 通道透传 + `addModel(id, modelId, hint?)` 可选参（计划 Task 7 只列了 `types.d.ts` 与三处消费循环） | 预加载桥是手写返回类型，**主进程新增通道不会让 typecheck 报错**（与 2026-11-29 spec 附录 D「三处镜像要一起删」同一类坑）；漏改则 renderer 调 `window.api.provider.setModelKind` 得到 `undefined` | 运行时 `undefined is not a function`，而双 typecheck 全绿——最容易被放过去的那类缺口 |
| MK-R3 | **`probeModels` 的返回形态：主进程（T6）先落 `Array<{ id, kind }>`，renderer 契约（`types.d.ts`）与消费方在 T7/T9 收口** | 设计 §6.1 要求 probe 也带 kind 标注；计划把类型变更与主进程实现拆在两个任务里，中间存在**两端各自声明**的漂移窗口——renderer 仍声明 `string[]` 时 typecheck 抓不到，运行期把 `[object Object]` 当模型名 | 漂移窗口若未收口，引导页拉取会把对象字符串写进「手输模型名」。已随 T9 修掉（probe 消费改新形态 + 三 auto-pick 过滤 + 非 chat 警示同一 commit） |
| MK-R4 | **「视觉」徽标口径 = `effectiveVision`（能力真相）；行内视觉开关仍绑 `m.vision`（用户覆盖语义）** | 种子行 vision 列为 NULL、预设表 `vision: true`（glm-4.6v / glm-4.6v-flash / qwen3.8-27b 等），徽标若读 raw 列会把有视觉能力的模型标成无视觉，与 §7.1 多模态卡过滤（chat ∧ effectiveVision）自相矛盾。开关是用户覆盖入口，显示 raw 值才能表达「用户显式关掉」 | 同一行两种说法（「没有视觉徽标，但开关是开的」），用户无从判断哪个是真的 |
| MK-R5 | **用户定稿（2026-12-01）：不符合用途过滤的已保存值不得出现在选项里**——选项列表 = 纯过滤后候选 + 卡内一行警示「已保存的模型 X 不适用于此用途，请重新选择」；`global_settings` 原值保留至用户主动保存或清除 | 用户推翻 builder check 阶段的初版（追加「（不适用）」占位选项），原话「不符合要求的模型不得出现在选项中，防止误选」——占位项只要存在就一定会有人选回来 | 误选回错值，正是 G3 要防的 bug 类。代价：脏值用户必须重新选一次才能保存（警示行已说清） |
| MK-R6 | **用户定稿（2026-12-01）：非会话模型的「视觉」开关禁用**（disabled 灰化 + title「仅会话模型支持视觉」）；「视觉」徽标仅在 chat ∧ `effectiveVision` 时显示 | 用户实测渲染后追加：「视觉」语义只属于会话模型，给非 chat 行一个可点的视觉开关是假选项（vision 不进 embedding/rerank 的运行时路径，N3） | 向量/重排行多一个点了也不生效的控件 |
| MK-R7 | **徽标复用原子组件 `Badge` 默认规格（h-5 / text-xs）**，不按预览稿的 11px / gap 6px 定制 | 用户裁定优先复用 `components/ui/` 原子组件；实测 1px 级微差可接受（预览稿的 11px 是辅助/警示行排版，徽标本身是组件层） | 与预览稿有 1px 级视觉偏差（不改变可读性与布局要件） |
| MK-R8 | **三条已知限制记录在案、不修**：① `lookupKindByName` 的 `^bge-` 锚不识别 org 前缀名（`BAAI/bge-m3` 判不出 → null 走 chat）；② rerank 的 `contextWindow` 载**模型总窗**（`gte-rerank-v2` = 30000），每文档上限 4000 只在 `provider-presets.ts` 条目注释里，未来消费方按需取；③ 存量供应商（早于本预设条目的自定义供应商）不获得新预设条目，靠手动添加模型或拉取标注 | ① YAGNI：正则失败方向保守（落 chat 不误报 embedding），全仓无 bge 消费点；② `resolveModelLimits` 不分 kind，重排窗口当前零消费后果；③ 照抄 vision 先例（N4：不回填存量行，预设表随发版管理） | ① 少数 org 前缀向量模型需用户手动标用途；② 知识库立项时须重新核对「总窗 vs 每文档上限」，条目注释已留线索；③ 存量供应商用户看到向量卡空态，按 §7.1 空态文案去模型服务添加即可 |
| MK-R9 | **用户定稿（2026-12-01）：用途徽标三选一恒显——chat 也显示「会话」**（徽标集合 = 会话 / 向量 / 重排，缺省态同样占位）；「视觉」徽标仍仅 `kind='chat' ∧ effectiveVision` 时显示。推翻正文 §7.3「chat 不显、embedding 显向量、rerank 显重排——chat 是缺省态不占视觉噪音」的初版（正文保留原貌，以本条为准） | 用户实测渲染后追加：三列徽标居同一视觉位、逐行对齐更易扫读；「会话」占位让「这行是什么用途」无需靠「没有徽标」反推（无徽标在视觉上等于「未标注」） | 每行多一个中性徽标（`Badge` neutral 默认规格）；若误按正文实现，chat 行无徽标、三行徽标位不对齐 |

### 文档与文案订正（不改变行为，收口时一并做）

| 位置 | 订正 | 原因 |
|---|---|---|
| `renderer/src/components/onboarding/ProviderStep.tsx` 空态 | 「该供应商暂无模型」→「该供应商暂无**对话**模型」 | 过滤后全 embedding 的供应商落入此空态，原文案让人以为「一个模型都没有」，与 `ProviderModelPicker` 的同场景文案对齐 |
| `electron/src/main/agent/tools/resource-tools.ts` `list_models` 描述 | `models[].kind` → `providers[].models[].kind` | 工具返回是 `{ providers: [{ models }] }`，原路径少一层 |
| `renderer/src/ipc/types.d.ts` `GlobalSettings` 注释（及 electron 端镜像 `electron/src/main/settings/crud.ts` 的同一条） | 「向量/重排 2.1 知识库启用」→「向量/重排暂无功能消费（知识库未立项），配置先行」 | 与 §7.1 已改的卡内 desc 同一口径；两端 DTO 注释原本逐字镜像，只改一端会留一处过时说法 |
| `renderer/src/components/settings/ProviderModelList.test.tsx` 头注释与用例名 | 「vision 为真」→「`effectiveVision` 为真」 | MK-R4 的徽标口径落地后，测试名要跟着说能力真相（否则读者以为断言的是 raw 列） |
