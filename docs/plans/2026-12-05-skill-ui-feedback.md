# 技能 zip 弹窗与技能详情面板验收反馈修订实施计划（2026-12-05）

> **给执行者：** REQUIRED SUB-SKILL：用 superpowers:subagent-driven-development（或 superpowers:executing-plans）按任务逐条实现，步骤用复选框（`- [ ]`）跟踪。依据：`docs/specs/2026-12-04-skill-library-ui-design.md` **附录 F**（验收后用户反馈修订，2026-12-05）。本计划只做附录 F 的界面修订——纯 renderer，不动主进程 / IPC / 能力合并 / 提交载荷。

**Goal:** 落实用户 2026-12-05 的六点验收反馈：zip 弹窗瘦身（删两句、文件选择按钮像按钮、文案改短），技能详情把安装目录挪到最后一段、「状态」改「来源」、内容框上限 168px → 窗口高度的 60%。

**Architecture:** 纯 renderer 的文案 / 布局 / 类名改动。分类提示的单一真相源是 `SkillCategoryField` 的 `HINT`，新增 `hideHint` 让自带占位提示的弹窗不再重复显示一句；详情面板只调整 `ResourceDetail.tsx` 的接线顺序与状态 / 来源段，以及 `SkillDetailSections.tsx` 的内容框类名。

**Tech Stack:** React + TypeScript strict、Tailwind（语义 token）、vitest + Testing Library（renderer 单测贴源）。

## Global Constraints

- 注释中文；代码标识符英文；TypeScript strict：禁 `any` / `@ts-ignore` / `as any`。
- renderer 只用语义 token（`text-tertiary` / `border-accent-500` 等）；禁标准 Tailwind 色阶类、禁 inline 硬编码颜色、禁 emoji 图标（lucide-react；小号按钮内的图标沿用 14px / stroke 1.75 的既有惯例）。
- Tailwind 类名必须是静态字面量（不拼接）：内容框上限写作 `max-h-[60vh]`。
- 文案逐字（不改写、不增删标点）：
  - 分类字段提示：`选已有分类，或输入新分类`
  - zip 弹窗说明行：`包内技能都归入这个分类，已安装且未变化的不重装`
  - Git 导入说明行：`默认取仓库名。包内技能都归入这个分类，已安装且未变化的不重装`
  - 不变：占位提示 `选择已有分类，或输入新分类`；文件选择按钮文案 `选择文件...`；zip 结构一句「支持三种 zip 结构：扁平（`SKILL.md` 在根目录）、单子目录包裹（`<slug>/SKILL.md`）、多子目录批量（多个 `<slug>/`）。」
- 不弱化既有断言；「落地即绿」的用例改写按 `momo-test-rules` 坐实盲区 + 变异证明，并把红 / 还原 / 绿的输出写进报告。
- renderer 单测贴源；命令 `cd renderer && npx pnpm@9.0.0 vitest run <文件>`；全量命令后面什么都不加。
- Conventional Commits 中文 subject；不动版本号 / CHANGELOG / AGENTS.md / 设计文档（文档由控制器改）。

## Review Focus

1. **没有版本号的技能**：「来源」段只出来源徽章，不得出现孤立的「v」或「·」。→ Task 3 用例「无版本时只有来源徽标」。
2. **技能项的状态类徽标不能因改标题丢失**：「已发布 vN → momo-hub」「插件已停用」照常显示在「来源」段里。→ Task 3：既有用例 `own → 状态段「已发布…」徽标` 必须继续绿；Task 3 新增「插件已停用徽标仍在来源段」。
3. **`hideHint` 不得吞掉超长警示**：草稿超 40 码点 → 「分类名最多 40 个字符」照常出现。→ Task 1 用例「hideHint 不吞超长提示」。
4. **文件选择按钮加图标后**：可访问名仍是「选择文件...」，上传 / 导入 / 安装锁定期仍禁用；既有用例的 `getByLabelText('选择文件')` 找的是隐藏 input，必须不受影响。→ Task 2 每个弹窗一条类名 / 图标 / 名称断言。
5. **误删防护**：zip 弹窗只删指定的两句，zip 结构一句必须还在。→ Task 1 用例对结构句在场、被删两句不在场各一条断言。

---

## Task 1: 弹窗文案与分类提示（R-F2 / R-F5 / R-F6）

**Files:**
- Modify: `renderer/src/components/resource-library/SkillCategoryField.tsx`（`HINT`、`Props.hideHint`、提示行渲染、文件头注释）
- Modify: `renderer/src/components/agent/UploadSkillDialog.tsx`（删两句、说明行、`hideHint`、注释）
- Modify: `renderer/src/components/resource-library/GitImportDialog.tsx`（说明行、`hideHint`）
- Modify: `renderer/src/components/resource-library/SkillCreateDialog.tsx`（`hideHint`）
- Test: `renderer/src/components/resource-library/SkillCategoryField.test.tsx`、`renderer/src/components/agent/UploadSkillDialog.test.tsx`、`renderer/src/components/resource-library/GitImportDialog.test.tsx`、`renderer/src/components/resource-library/SkillCreateDialog.test.tsx`

**Interfaces:**
- Produces: `SkillCategoryField` 新增可选 prop `hideHint?: boolean`（默认 `false`）——为真且未超长时不渲染提示行。Task 2 / Task 3 不依赖它。

- [ ] **Step 1：写失败的测试**
  - `SkillCategoryField.test.tsx`：文件顶部的 `HINT` 常量改为 `'选已有分类，或输入新分类'`（全部既有断言随之生效）；`FieldProps` 与 `renderField` 透传 `hideHint`；新增一组：
    ```tsx
    it('hideHint：默认提示行不渲染；输入与候选下拉照常', () => {
      render(<SkillCategoryField value="" onChange={vi.fn()} candidates={['数据库']} hideHint />);
      expect(screen.queryByText(HINT)).toBeNull();
      fireEvent.focus(screen.getByRole('textbox'));
      expect(options().map((o) => o.textContent)).toEqual(['数据库']);
    });

    it('hideHint 不吞超长提示：草稿超 40 码点出现超长文案，降回后提示行消失', () => {
      render(<SkillCategoryField value="" onChange={vi.fn()} candidates={CANDIDATES} hideHint />);
      const input = screen.getByRole('textbox');
      fireEvent.change(input, { target: { value: 'a'.repeat(41) } });
      expect(screen.getByText(OVER_LIMIT_HINT)).toBeTruthy();
      expect(screen.queryByText(HINT)).toBeNull();
      fireEvent.change(input, { target: { value: 'ok' } });
      expect(screen.queryByText(OVER_LIMIT_HINT)).toBeNull();
    });
    ```
  - `UploadSkillDialog.test.tsx`：既有用例「说明行在场（预览 C13 定值）…」里的说明行断言改为 `screen.getByText('包内技能都归入这个分类，已安装且未变化的不重装')`；新增：
    ```tsx
    it('删去 frontmatter 与 __MACOSX 两句（R-F5）；zip 结构一句保留；分类字段只留占位提示（R-F2）', () => {
      render(<UploadSkillDialog onClose={() => {}} onSuccess={() => {}} />);
      expect(screen.queryByText(/YAML frontmatter/)).toBeNull();
      expect(screen.queryByText(/__MACOSX/)).toBeNull();
      expect(screen.getByText(/支持三种 zip 结构/)).toBeInTheDocument();
      expect(screen.getByLabelText('分类（可选）')).toHaveAttribute('placeholder', '选择已有分类，或输入新分类');
      expect(screen.queryByText('选已有分类，或输入新分类')).toBeNull();
    });
    ```
  - `GitImportDialog.test.tsx`：既有用例「review 阶段有分类字段…」里的说明行断言改为 `screen.getByText('默认取仓库名。包内技能都归入这个分类，已安装且未变化的不重装')`，并加 `expect(screen.queryByText('选已有分类，或输入新分类')).toBeNull();`。
  - `SkillCreateDialog.test.tsx`：新增（渲染辅助与 mock 沿用该文件既有写法）：
    ```tsx
    it('分类字段只留占位提示一句（hideHint）：提示行不渲染', () => {
      render(<SkillCreateDialog onClose={vi.fn()} onSuccess={vi.fn()} />);
      expect(screen.getByLabelText('分类（可选）')).toHaveAttribute('placeholder', '选择已有分类，或输入新分类');
      expect(screen.queryByText('选已有分类，或输入新分类')).toBeNull();
    });
    ```
- [ ] **Step 2：跑四个测试文件，确认红**

  Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/resource-library/SkillCategoryField.test.tsx src/components/agent/UploadSkillDialog.test.tsx src/components/resource-library/GitImportDialog.test.tsx src/components/resource-library/SkillCreateDialog.test.tsx`
  Expected: FAIL——新用例（提示行仍在 / 旧句子在场）与改写后的说明行断言失败。

- [ ] **Step 3：实现**
  - `SkillCategoryField.tsx`：`const HINT = '选已有分类，或输入新分类';`；`Props` 增 `hideHint?: boolean`（注释：宿主自带占位提示时设它——只留一句不重复；超长警示不受影响）；解构默认 `hideHint = false`；提示行只在「未设 `hideHint` 或已超长」时渲染，内容仍是超长文案 / `HINT` 二选一。文件头注释里涉及提示文案的描述同步。
  - `UploadSkillDialog.tsx`：说明 `<p>` 删去「。SKILL.md 顶部要有 … 会自动忽略。」，以 `<code>{'<slug>/'}</code>）。` 结尾；说明行改为 `包内技能都归入这个分类，已安装且未变化的不重装`；`<SkillCategoryField>` 加 `hideHint`；上方注释里的「整包归同一分类（预览 C13）」改为指向设计附录 F。
  - `GitImportDialog.tsx`：说明行改为 `默认取仓库名。包内技能都归入这个分类，已安装且未变化的不重装`；`<SkillCategoryField>` 加 `hideHint`。
  - `SkillCreateDialog.tsx`：`<SkillCategoryField>` 加 `hideHint`。
- [ ] **Step 4：确认绿与门禁**

  Run: 同 Step 2 的命令 → PASS；`cd renderer && npx pnpm@9.0.0 vitest run` → 全量 0 failed；`npx pnpm@9.0.0 typecheck`、`npx pnpm@9.0.0 lint` → 0 错误。
- [ ] **Step 5：Commit**

  ```bash
  git add renderer/src/components/resource-library/SkillCategoryField.tsx renderer/src/components/resource-library/SkillCategoryField.test.tsx renderer/src/components/agent/UploadSkillDialog.tsx renderer/src/components/agent/UploadSkillDialog.test.tsx renderer/src/components/resource-library/GitImportDialog.tsx renderer/src/components/resource-library/GitImportDialog.test.tsx renderer/src/components/resource-library/SkillCreateDialog.tsx renderer/src/components/resource-library/SkillCreateDialog.test.tsx
  git commit -m "fix: 技能弹窗文案改短——分类提示只留一句、导入说明行改写、zip 弹窗删去 frontmatter 与 __MACOSX 两句"
  ```

---

## Task 2: 「选择文件...」改描边按钮（R-F1；同款小改，一批派发）

**Files（Modify + Test 成对）:**
- `renderer/src/components/agent/UploadSkillDialog.tsx` / `UploadSkillDialog.test.tsx`
- `renderer/src/components/resource-library/ImportAgentYamlDialog.tsx` / `ImportAgentYamlDialog.test.tsx`
- `renderer/src/components/resource-library/ImportBundleDialog.tsx` / `ImportBundleDialog.test.tsx`
- `renderer/src/components/resource-library/InstallPluginZipDialog.tsx` / `InstallPluginZipDialog.test.tsx`

**Interfaces:**
- Consumes: `ui/Button` 的 `secondary` 变体、`lucide-react` 的 `FolderOpen`。
- Produces: 四个弹窗的文件选择按钮——`variant="secondary"`，子元素为 `<FolderOpen size={14} strokeWidth={1.75} aria-hidden />` + 文字 `选择文件...`；`type` / `onClick` / `disabled` 不变。可访问名不变。

- [ ] **Step 1：四个测试文件各新增一条（渲染辅助与 mock 沿用各文件既有写法）**
  ```tsx
  it('「选择文件...」是描边按钮并带文件夹图标（验收反馈 R-F1）', () => {
    render(<UploadSkillDialog onClose={() => {}} onSuccess={() => {}} />);
    const pick = screen.getByRole('button', { name: '选择文件...' });
    expect(pick).toHaveClass('border', 'border-accent-500');
    expect(pick.querySelector('svg.lucide-folder-open')).not.toBeNull();
    // 隐藏的文件 input 仍按可访问名可定位（既有用例依赖它）
    expect(screen.getByLabelText('选择文件')).toBeInTheDocument();
  });
  ```
- [ ] **Step 2：跑四个测试文件，确认红**

  Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/agent/UploadSkillDialog.test.tsx src/components/resource-library/ImportAgentYamlDialog.test.tsx src/components/resource-library/ImportBundleDialog.test.tsx src/components/resource-library/InstallPluginZipDialog.test.tsx`
  Expected: FAIL——`toHaveClass('border-accent-500')` 失败、找不到 `svg.lucide-folder-open`。
- [ ] **Step 3：实现**：四个弹窗的文件选择按钮各改两处——`variant="ghost"` → `variant="secondary"`；文字前加 `<FolderOpen size={14} strokeWidth={1.75} aria-hidden />`；补 `FolderOpen` 的 import。其它属性不动。
- [ ] **Step 4：确认绿与门禁**

  Run: 同 Step 2 的命令 → PASS；renderer 全量 → 0 failed；typecheck / lint → 0 错误。
- [ ] **Step 5：Commit**

  ```bash
  git add renderer/src/components/agent/UploadSkillDialog.tsx renderer/src/components/agent/UploadSkillDialog.test.tsx renderer/src/components/resource-library/ImportAgentYamlDialog.tsx renderer/src/components/resource-library/ImportAgentYamlDialog.test.tsx renderer/src/components/resource-library/ImportBundleDialog.tsx renderer/src/components/resource-library/ImportBundleDialog.test.tsx renderer/src/components/resource-library/InstallPluginZipDialog.tsx renderer/src/components/resource-library/InstallPluginZipDialog.test.tsx
  git commit -m "fix: 四个弹窗的「选择文件...」由纯文字改为描边按钮 + 文件夹图标"
  ```

---

## Task 3: 技能详情面板：段序 / 来源 / 内容框上限（U4 / R-F3 / R-F4）

**Files:**
- Modify: `renderer/src/components/resource-library/SkillDetailSections.tsx`（`SkillDetailIntro` 只剩分类段、新增 `SkillDetailOutro`、内容框类名、文件头注释）
- Modify: `renderer/src/components/resource-library/ResourceDetail.tsx`（接线顺序、状态 / 来源段、文件头注释）
- Test: `renderer/src/components/resource-library/ResourceDetail.test.tsx`

**Interfaces:**
- Produces: `export function SkillDetailOutro({ item, content }: { item: ResourceItem; content: SkillContentState }): JSX.Element`——「安装目录」段（段头 + 既有 `SkillDirRow`）。`SkillDetailIntro` 签名不变，只剩分类段。

- [ ] **Step 1：写失败的测试（`ResourceDetail.test.tsx` 的「技能详情面板」describe 内）**
  - 既有用例改名为「技能详情的段序：分类 → 描述 → 来源 → 内容 → 文件 → README → 元数据 → 安装目录（2026-12-05 验收反馈修订）」，`order` 数组改为 `['分类', '描述', '来源', '内容', '文件 · 2', 'README（内置目录清单）', '元数据', '安装目录']`（用 `catalogSkill()`，README 折叠块在场）。
  - 新增：
    ```tsx
    it('技能项的状态段改名「来源」：不显示类型文字「技能」，版本号保留；无版本时只有来源徽标', async () => {
      getSkillContentMock.mockResolvedValue(skillContent());
      const { unmount } = render(<ResourceDetail item={skillItem({ version: '1.0.0' })} onClose={vi.fn()} />);
      await screen.findByTestId('skill-detail-content');
      expect(screen.getByText('来源')).toBeTruthy();
      expect(screen.queryByText('状态')).toBeNull();
      expect(screen.queryByText('技能')).toBeNull();
      expect(screen.getByText('v1.0.0')).toBeTruthy();
      expect(screen.getByText('自定义')).toBeTruthy();
      unmount();

      render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
      await screen.findByTestId('skill-detail-content');
      expect(screen.getByText('来源')).toBeTruthy();
      expect(screen.queryByText(/^v\d/)).toBeNull();
    });

    it('非技能项的状态段不变（回归锁）：MCP 仍叫「状态」并显示类型文字与版本', () => {
      render(<ResourceDetail item={baseItem({ type: 'mcp', source: 'custom', version: '1.2.0' })} onClose={vi.fn()} />);
      expect(screen.getByText('状态')).toBeTruthy();
      expect(screen.queryByText('来源')).toBeNull();
      expect(screen.getByText('MCP · v1.2.0')).toBeTruthy();
    });

    it('来源段里的状态类徽标不丢（改标题的回归锁）：插件已停用徽标照常显示', async () => {
      getSkillContentMock.mockResolvedValue(skillContent());
      render(<ResourceDetail item={skillItem({ source: 'plugin', pluginDisabled: true })} onClose={vi.fn()} />);
      await screen.findByTestId('skill-detail-content');
      expect(screen.getByText('来源')).toBeTruthy();
      expect(screen.getByText('插件已停用')).toBeTruthy();
    });

    it('内容框类名契约（验收反馈 U4）：最大高 60vh、超出内滚；旧定值 168px 不得残留', async () => {
      getSkillContentMock.mockResolvedValue(skillContent());
      render(<ResourceDetail item={skillItem()} onClose={vi.fn()} />);
      const box = await screen.findByTestId('skill-detail-content');
      expect(box).toHaveClass('max-h-[60vh]', 'overflow-y-auto');
      expect(box.className).not.toContain('168px');
    });
    ```
- [ ] **Step 2：跑该文件，确认红**

  Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/resource-library/ResourceDetail.test.tsx`
  Expected: FAIL——段序用例因「安装目录」仍在前 / 「来源」不在场而失败；类名契约缺 `max-h-[60vh]`。
- [ ] **Step 3：实现**
  - `SkillDetailSections.tsx`：`SkillDetailIntro` 只渲染分类块（`<div>` + `<label>` + `<SkillCategoryRow>`）；新增导出 `SkillDetailOutro`（`<section>` + 段头「安装目录」+ `<SkillDirRow item={item} content={content} />`）；内容框类名 `max-h-[168px]` → `max-h-[60vh]`，行内注释写明「窗口高度的 60%（2026-12-05 验收反馈修订，设计附录 F U4；原 168px）」；文件头注释里的段序同步。
  - `ResourceDetail.tsx`：import `SkillDetailOutro`；`SkillDetailIntro` 仍在最前；状态 / 来源段按 `isSkill` 分支——段头 `isSkill ? '来源' : '状态'`，非技能项照旧渲染 `TYPE_LABEL[item.type]` 与 ` · v<version>`，技能项只在有版本时渲染 `v<version>`；元数据段之后、滚动区末尾渲染 `<SkillDetailOutro key={`dir-${item.id}`} item={item} content={skillContent} />`（`key` 前缀与既有 `intro-` / `content-` 互异）；文件头注释里的段序同步。
- [ ] **Step 4：确认绿与门禁**

  Run: 同 Step 2 的命令 → PASS；renderer 全量 → 0 failed；typecheck / lint → 0 错误。
- [ ] **Step 5：Commit**

  ```bash
  git add renderer/src/components/resource-library/SkillDetailSections.tsx renderer/src/components/resource-library/ResourceDetail.tsx renderer/src/components/resource-library/ResourceDetail.test.tsx
  git commit -m "fix: 技能详情——安装目录挪到最后一段、「状态」改「来源」且不显示类型文字、内容框上限提到窗口高度的 60%"
  ```

---

## Task 4: 文档同步与事后验收（控制器执行，不派实现者）

- [x] `docs/dev/design-system.md` §4.2：`SkillCategoryField` 的 props 补 `hideHint`、提示行描述改写；`SkillDetailSections` 一行的段序改写。
- [x] `CHANGELOG.md`「[未发布] — 技能库界面优化」界面小节补一条验收反馈修订（带提交号）（dd2d40b2）。
- [ ] `AGENTS.md`：项目概述里技能库界面优化一条补「2026-12-05 验收反馈修订（设计附录 F）」；合入 main 后补用例数汇总与 alpha +1。
- [x] 消费面矩阵 `.omo/feature-matrices/2026-12-05-skill-ui-feedback.md` 的 W5 回填。
- [x] 事后验收（`momo-ui-preview-rules`）：定值清单逐项核对（grep 类名 + 真实 App `getComputedStyle` 抽查）→ 真实 App 截图（明 / 暗）贴给用户确认。报告 `.omo/qa-reports/2026-12-05-skill-ui-feedback/report.md`（15 个测试点：pass 13 / n-a 2；两条 n-a 分别是矮窗口下的 60vh〔CDP 调不了窗口尺寸〕与上传锁定期的按钮禁用态〔单测回归锁兜底〕）。

## 执行期修订（2026-12-05）

- **Review Focus 1 的断言改了**：计划给的 `queryByText(/^v\d/)` 抓不住孤立的「v」与「·」（整分支评审用变异坐实）。改为对「来源」段的整段文本精确断言（有版本 `来源自定义v1.0.0`、无版本 `来源自定义`）。
- **Review Focus 4 只补了一半**：锁定期禁用态的回归锁只在上传弹窗既有的在途用例里补了一行；其余三个弹窗没有在途用例，不新造（设计附录 E · B13）。
- **Task 3「`SkillDetailIntro` 签名不变」作废**：`content` 参数连同调用方实参一起去掉（整分支评审 N4）。
- **Task 1 的 zip 结构句断言先改整句、再按渲染文本定值**：计划给的 `getByText(/支持三种 zip 结构/)` 只锁首片段；折行按获批预览重排后期望串为「支持三种 zip 结构：扁平（SKILL.md 在根目录）、单子目录包裹（<slug>/SKILL.md）、多子目录批量（多个 <slug>/）。」。
