// renderer/src/components/resource-library/SkillCreateDialog.test.tsx
//
// 表单创建 SKILL.md 弹窗测试（spec §4.3；2026-12-04 两栏实时预览改版 C11）：
//   - 必填缺失时提交按钮禁用
//   - 填齐后提交调 createSkill，传参精确 + 成功提示保留展示
//   - slug 与已装 skill 同名时显示覆盖警示文案
//   - 创建失败内联红字展示且弹窗不关
//   - 弹窗宽 1000、两栏滚动类名契约（jsdom 算不了布局，类名即布局证据）
//   - 右栏实时预览：头部（名称 / 分类 / 描述）与渲染正文随输入同步；
//     切「源码」显示含 frontmatter 的全文
//   - 分类留空 → createSkill 载荷不带 category 键；填了 → 带 trim 后的值
//   - 正文为空：渲染态占位提示、预览头占位「（未命名）」；源码态只显示 frontmatter
//
// Mock 策略遵循 McpJsonPasteDialog.test / ResourceLibraryView.test 的既有形态：
// 在真实 jsdom window 上装 window.api 属性，ipc.client 走真通道（Proxy）经桩。
// vitest globals:false，显式导入。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { SkillCreateDialog } from './SkillCreateDialog';
import type { ResourceItem, UploadedSkill } from '../../ipc/types';

// ---- mock IPC 桩（弹窗只触达 resource 两个通道）----
const resourceList = vi.fn();
const resourceCreateSkill = vi.fn();

const mockApi = {
  resource: { list: resourceList, createSkill: resourceCreateSkill },
};

// ---- 测试载荷 ----
// 模拟已装 skill 列表中含 slug='dup'——触发 willOverwrite 路径
const INSTALLED_DUP: ResourceItem = {
  id: 'custom-skill-dup',
  type: 'skill',
  source: 'custom',
  slug: 'dup',
  name: 'dup',
  description: '',
  installed: true,
  installable: false,
  removable: true,
};

// createSkill 成功返回（主进程 custom 映射形状，UploadedSkill）
const CREATED_NEW_ONE: UploadedSkill = {
  slug: 'new-one',
  name: 'New One',
  description: 'd',
};

// 复制 brief 的填表序列：fireEvent.change 三次输入
function fillForm(): void {
  fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'New One' } });
  fireEvent.change(screen.getByLabelText('描述'), { target: { value: 'd' } });
  fireEvent.change(screen.getByLabelText('正文'), { target: { value: '# 你好' } });
}

beforeEach(() => {
  resourceList.mockReset().mockResolvedValue([] as ResourceItem[]);
  resourceCreateSkill.mockReset().mockResolvedValue(CREATED_NEW_ONE);
  (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
});

describe('SkillCreateDialog', () => {
  it('必填缺失时提交禁用', () => {
    render(<SkillCreateDialog onClose={vi.fn()} onSuccess={vi.fn()} />);
    expect(screen.getByRole('button', { name: '创建' })).toBeDisabled();
  });

  it('填齐后提交调 createSkill，传参精确且成功提示保留展示', async () => {
    render(<SkillCreateDialog onClose={vi.fn()} onSuccess={vi.fn()} />);
    fillForm();
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() =>
      expect(resourceCreateSkill).toHaveBeenCalledWith({ name: 'New One', description: 'd', body: '# 你好' }),
    );
    expect(await screen.findByText(/已创建：new-one/)).toBeTruthy();
  });

  it('slug 与已装 skill 同名时显示覆盖警示文案', async () => {
    // 首拉返回含 slug='dup' → 填名称='dup' 触发 willOverwrite
    resourceList.mockResolvedValueOnce([INSTALLED_DUP]);
    render(<SkillCreateDialog onClose={vi.fn()} onSuccess={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'dup' } });
    fireEvent.change(screen.getByLabelText('描述'), { target: { value: 'd' } });
    fireEvent.change(screen.getByLabelText('正文'), { target: { value: 'b' } });
    expect(await screen.findByText(/已存在同名 skill.*保存将覆盖/)).toBeTruthy();
  });

  it('创建失败内联红字展示且弹窗不关', async () => {
    resourceCreateSkill.mockRejectedValueOnce(new Error('写盘失败'));
    const onClose = vi.fn();
    render(<SkillCreateDialog onClose={onClose} onSuccess={vi.fn()} />);
    fillForm();
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    expect(await screen.findByText('写盘失败')).toBeTruthy();
    // 失败时不关闭弹窗
    expect(onClose).not.toHaveBeenCalled();
  });

  // ── 2026-12-04 两栏实时预览改版（C11）───────────────────────────────────

  // 滚动防线：jsdom 算不了布局，两栏各栏内滚的机制全部落在类名上——
  // 每一个类名都要在实现里逐字出现（Dialog max-h 压缩 + 左栏自滚 + 右栏 basis 定自然高）
  it('弹窗宽度 1000；两栏类名契约（滚动防线）', () => {
    render(<SkillCreateDialog onClose={vi.fn()} onSuccess={vi.fn()} />);
    expect(screen.getByRole('dialog', { name: '新建 SKILL.md' })).toHaveStyle({ width: '1000px' });
    const cols = screen.getByTestId('skill-create-columns');
    for (const cls of ['flex-1', 'min-h-0', 'grid', 'grid-cols-[minmax(0,1fr)_minmax(0,1fr)]', 'grid-rows-[minmax(0,1fr)]', 'gap-5']) expect(cols).toHaveClass(cls);
    expect(screen.getByTestId('skill-create-form')).toHaveClass('flex', 'min-h-0', 'flex-col', 'gap-3', 'overflow-y-auto');
    expect(screen.getByTestId('skill-create-preview')).toHaveClass('shrink', 'grow', 'basis-[600px]', 'bg-canvas');
    expect(screen.getByTestId('skill-create-preview-body')).toHaveClass('min-h-0', 'flex-1', 'overflow-y-auto');
  });

  it('输入名称 / 描述 / 正文，右侧预览头部与渲染正文同步；切「源码」显示含 frontmatter 的全文', () => {
    render(<SkillCreateDialog onClose={vi.fn()} onSuccess={vi.fn()} />);
    fillForm();
    // 预览头部：名称与描述随输入同步（Input 的 value 不参与文本匹配，这里命中的是预览头）
    expect(screen.getByText('New One')).toBeTruthy();
    expect(screen.getByText('d')).toBeTruthy();
    // 渲染态（默认）：正文 '# 你好' 渲染为标题
    expect(screen.getByRole('heading', { name: '你好' })).toBeTruthy();
    // 切「源码」：预览正文区显示含 frontmatter 的全文
    fireEvent.click(screen.getByRole('radio', { name: '源码' }));
    const src = screen.getByTestId('skill-create-preview-body').textContent ?? '';
    expect(src.startsWith('---\nname: "New One"\ndescription: "d"\n---\n')).toBe(true);
    expect(src).toContain('# 你好');
  });

  it('分类留空 → createSkill 载荷不带 category 键；填了 → 带归一后的值', async () => {
    render(<SkillCreateDialog onClose={vi.fn()} onSuccess={vi.fn()} />);
    fillForm();
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() => expect(resourceCreateSkill).toHaveBeenCalledTimes(1));
    // 留空：载荷精确三键，不带 category
    const first = resourceCreateSkill.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(Object.keys(first)).toEqual(['name', 'description', 'body']);
    // 填了分类（带首尾空白）：失焦提交草稿（真实时序——用户输入分类后直接点创建，
    // 点击前的失焦先把值送进 state），载荷带 trim 后的值
    const catInput = screen.getByLabelText('分类（可选）');
    fireEvent.change(catInput, { target: { value: '  我的分类  ' } });
    act(() => {
      catInput.focus(); // jsdom 里 fireEvent.focus 不改 activeElement，须真实聚焦再失焦
    });
    fireEvent.blur(catInput);
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() =>
      expect(resourceCreateSkill).toHaveBeenLastCalledWith({
        name: 'New One',
        description: 'd',
        body: '# 你好',
        category: '我的分类',
      }),
    );
  });

  it('选了分类后点叉号：分类清空、预览头分类标签消失，创建载荷不带 category 键（任务 14b 补清除死角）', async () => {
    render(<SkillCreateDialog onClose={vi.fn()} onSuccess={vi.fn()} />);
    fillForm();
    // 填分类（真实时序：失焦提交草稿 → 预览头出现分类标签与叉号）
    const catInput = screen.getByLabelText('分类（可选）');
    fireEvent.change(catInput, { target: { value: '  我的分类  ' } });
    act(() => {
      catInput.focus(); // jsdom 里 fireEvent.focus 不改 activeElement，须真实聚焦再失焦
    });
    fireEvent.blur(catInput);
    expect(screen.getByRole('button', { name: '清除分类' })).toBeTruthy();
    expect(screen.getByTestId('skill-create-preview').querySelector('.bg-surface-3')).not.toBeNull();
    // 点叉号：分类清空、预览头分类标签消失
    fireEvent.click(screen.getByRole('button', { name: '清除分类' }));
    expect((screen.getByLabelText('分类（可选）') as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('skill-create-preview').querySelector('.bg-surface-3')).toBeNull();
    // 创建：载荷不带 category 键（与本文件既有分类用例同写法）
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() => expect(resourceCreateSkill).toHaveBeenCalledTimes(1));
    const payload = resourceCreateSkill.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(Object.keys(payload)).toEqual(['name', 'description', 'body']);
  });

  // hideHint（2026-12-05 验收反馈 R-F2）：弹窗宿主自带占位提示 → 控件提示行不渲染
  it('分类字段只留占位提示一句（hideHint）：提示行不渲染', () => {
    render(<SkillCreateDialog onClose={vi.fn()} onSuccess={vi.fn()} />);
    expect(screen.getByLabelText('分类（可选）')).toHaveAttribute('placeholder', '选择已有分类，或输入新分类');
    expect(screen.queryByText('选已有分类，或输入新分类')).toBeNull();
  });

  it('正文为空：渲染态占位提示、预览头占位「（未命名）」；源码态只显示 frontmatter', () => {
    render(<SkillCreateDialog onClose={vi.fn()} onSuccess={vi.fn()} />);
    // 名称 / 描述 / 分类为空：预览头显示「（未命名）」，无描述行、无分类标签
    expect(screen.getByText('（未命名）')).toBeTruthy();
    expect(screen.getByTestId('skill-create-preview').querySelector('.line-clamp-2')).toBeNull();
    expect(screen.getByTestId('skill-create-preview').querySelector('.bg-surface-3')).toBeNull();
    // 渲染态：正文空 → 占位提示
    expect(screen.getByText('在左侧输入正文，这里实时预览')).toBeTruthy();
    // 源码态：照常显示只有 frontmatter 的源码
    fireEvent.click(screen.getByRole('radio', { name: '源码' }));
    expect(screen.getByTestId('skill-create-preview-body').textContent).toBe(
      '---\nname: ""\ndescription: ""\n---\n',
    );
  });
});
