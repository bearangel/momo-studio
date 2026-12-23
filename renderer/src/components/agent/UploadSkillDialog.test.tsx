// renderer/src/components/agent/UploadSkillDialog.test.tsx
//
// v1.6.2：UploadSkillDialog 测试——本地 zip 上传自定义 skill。
// P3 Task 7 起 IPC 走 ipc.resource.uploadSkill（收敛自 ipc.skill.uploadZip），
// 返回 UploadedSkill[]（支持扁平 / 包裹 / 多 skill 批量）。
//
// 行为约定：
//   - 渲染：标题 + [选择文件...] 按钮 + 取消 / 上传 按钮
//   - 初始状态：未选文件 → 「上传」按钮 disabled
//   - 选择 zip 文件 → 文件名回显
//   - 点击「上传」→ 读 ArrayBuffer → ipc.resource.uploadSkill(buffer, filename)
//   - 成功（1 个 skill）→ 显示 "已安装：slug（desc）" + onSuccess() + onClose()
//   - 成功（N 个 skill）→ 显示 "已安装 N 个 skill：a, b, c"
//   - 失败（归档里没有 SKILL.md / 解压失败）→ 红字错误，弹窗保持打开
//   - 上传中 → 按钮 disabled（防双击）
//   - 分类（可选，技能库界面优化 2026-12-04 C13）：挂载拉已装列表出候选；上传第
//     三参 = trim 后的分类，留空传 undefined；上传锁定期分类字段随操作锁一并禁用
//     （任务 14b 起走 SkillCategoryField 的 disabled prop，真实禁用——不再借 fieldset）；
//     点叉号清空分类后上传第三参 undefined
//
// Mock 策略：window.api.resource.uploadSkill / list 桩 + File 构造模拟用户选文件。
// list 是挂载时分类候选拉取（失败静默）——测试桩必须在安装时一并给出（test-setup
// 冻结命名空间成员，安装后不可再替换）。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { UploadSkillDialog } from './UploadSkillDialog';
import type { ResourceItem } from '../../ipc/types';

// ---- mock IPC 桩 ----
const uploadSkill = vi.fn();
const resourceList = vi.fn();
const mockApi = {
  resource: { uploadSkill, list: resourceList },
};

beforeEach(() => {
  uploadSkill.mockReset();
  uploadSkill.mockResolvedValue([{ slug: 'demo-skill', name: 'Demo', description: '示例 skill' }]);
  resourceList.mockReset().mockResolvedValue([] as ResourceItem[]);
  (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
});

/** 用 fireEvent.change 模拟用户在 input[type=file] 上选了 zip 文件 */
function pickZip(file: File): void {
  const input = screen.getByLabelText('选择文件') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [file] } });
}

/** 带分类的已装 skill（出分类候选「数据分析」）——候选非空时箭头点击在无守卫下会展开列表，锁用例有牙 */
const INSTALLED_WITH_CATEGORY: ResourceItem = {
  id: 'custom-a',
  type: 'skill',
  source: 'custom',
  slug: 'a',
  name: 'A',
  description: '',
  installed: true,
  installable: false,
  removable: true,
  skillCategory: '数据分析',
};

/** 分类字段右侧的下拉箭头（svg 的父级 span）——锁用例「点箭头不展开」用 */
function categoryArrowOf(input: HTMLElement): HTMLElement {
  const relative = input.closest('.relative');
  expect(relative).not.toBeNull();
  const svg = relative!.querySelector('svg.lucide-chevron-down');
  expect(svg).not.toBeNull();
  return svg!.parentElement as HTMLElement;
}

describe('UploadSkillDialog — 本地 zip 上传自定义 skill', () => {
  it('渲染：标题 + 选择文件按钮 + 取消 / 上传按钮', () => {
    render(<UploadSkillDialog onClose={() => {}} onSuccess={() => {}} />);
    expect(screen.getByText('上传自定义 Skill')).toBeInTheDocument();
    expect(screen.getByLabelText('选择文件')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '上传' })).toBeInTheDocument();
  });

  it('初始状态：未选文件 → 「上传」按钮 disabled', () => {
    render(<UploadSkillDialog onClose={() => {}} onSuccess={() => {}} />);
    expect(screen.getByRole('button', { name: '上传' })).toBeDisabled();
  });

  it('选择 zip 文件后回显文件名，上传按钮变为 enabled', () => {
    render(<UploadSkillDialog onClose={() => {}} onSuccess={() => {}} />);
    const file = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'my-skill.zip', {
      type: 'application/zip',
    });
    pickZip(file);
    expect(screen.getByText('my-skill.zip')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '上传' })).toBeEnabled();
  });

  it('点击「上传」→ ipc.resource.uploadSkill 收到 ArrayBuffer + 文件名', async () => {
    render(<UploadSkillDialog onClose={() => {}} onSuccess={() => {}} />);
    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02]);
    const file = new File([bytes], 'demo.zip', { type: 'application/zip' });
    pickZip(file);

    fireEvent.click(screen.getByRole('button', { name: '上传' }));

    await waitFor(() => {
      expect(uploadSkill).toHaveBeenCalledTimes(1);
    });
    const [buf, filename] = uploadSkill.mock.calls[0]!;
    expect(filename).toBe('demo.zip');
    // ArrayBuffer 长度 = 原 bytes 长度，且首字节是 zip magic 0x50
    expect(buf).toBeInstanceOf(ArrayBuffer);
    expect((buf as ArrayBuffer).byteLength).toBe(bytes.byteLength);
    const view = new Uint8Array(buf as ArrayBuffer);
    expect(view[0]).toBe(0x50);
  });

  it('上传成功（1 个 skill）→ 触发 onSuccess + 显示成功消息（v1.6.3 起不立即 onClose，让用户看到反馈）', async () => {
    const onClose = vi.fn();
    const onSuccess = vi.fn();
    render(<UploadSkillDialog onClose={onClose} onSuccess={onSuccess} />);
    pickZip(new File([new Uint8Array([0])], 'ok.zip', { type: 'application/zip' }));

    fireEvent.click(screen.getByRole('button', { name: '上传' }));

    await waitFor(() => {
      expect(onSuccess).toHaveBeenCalledTimes(1);
    });
    // v1.6.3：成功后保留弹窗显示 successMsg，不立即 onClose
    expect(onClose).not.toHaveBeenCalled();
    // 成功消息显示（mock 默认返回 slug=demo-skill）
    expect(screen.getByText(/已安装：demo-skill/)).toBeInTheDocument();
  });

  it('上传成功（1 个 skill）→ 显示成功提示（含 slug + 描述）', async () => {
    uploadSkill.mockResolvedValue([
      { slug: 'demo-skill', name: 'Demo', description: '示例 skill' },
    ]);
    render(<UploadSkillDialog onClose={() => {}} onSuccess={() => {}} />);
    pickZip(new File([new Uint8Array([0])], 'ok.zip', { type: 'application/zip' }));

    fireEvent.click(screen.getByRole('button', { name: '上传' }));

    await waitFor(() => {
      expect(screen.getByText(/demo-skill/)).toBeInTheDocument();
    });
    expect(screen.getByText(/示例 skill/)).toBeInTheDocument();
  });

  it('上传成功（多个 skill 批量）→ 显示 "已安装 N 个 skill：a, b"', async () => {
    uploadSkill.mockResolvedValue([
      { slug: 'skill-a', name: 'A', description: 'a' },
      { slug: 'skill-b', name: 'B', description: 'b' },
    ]);
    render(<UploadSkillDialog onClose={() => {}} onSuccess={() => {}} />);
    pickZip(new File([new Uint8Array([0])], 'batch.zip', { type: 'application/zip' }));

    fireEvent.click(screen.getByRole('button', { name: '上传' }));

    await waitFor(() => {
      expect(screen.getByText(/已安装 2 个 skill/)).toBeInTheDocument();
    });
    expect(screen.getByText(/skill-a/)).toBeInTheDocument();
    expect(screen.getByText(/skill-b/)).toBeInTheDocument();
  });

  it('失败（zip 缺 SKILL.md）→ 红字错误，弹窗保持打开，onSuccess 不触发', async () => {
    uploadSkill.mockRejectedValueOnce(
      new Error('zip 内未找到 SKILL.md（要求 SKILL.md 在根目录或 <slug>/SKILL.md 结构）'),
    );
    const onClose = vi.fn();
    const onSuccess = vi.fn();
    render(<UploadSkillDialog onClose={onClose} onSuccess={onSuccess} />);
    pickZip(new File([new Uint8Array([0])], 'bad.zip', { type: 'application/zip' }));

    fireEvent.click(screen.getByRole('button', { name: '上传' }));

    await waitFor(() => {
      expect(screen.getByText(/未找到 SKILL\.md/)).toBeInTheDocument();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
  });

  // 2026-12-22 起归档里任意深度的 SKILL.md 都认（以 SKILL.md 所在目录为技能根）——「路径过深」不再是
  // 失败形态。本条锁「具体原因原样展示」：桩用主进程现行的原文（归档安装核 scanArchive）
  it('失败（归档里没有 SKILL.md）→ 红字错误展示具体原因', async () => {
    uploadSkill.mockRejectedValueOnce(new Error('未发现 SKILL.md（要求压缩包内含 SKILL.md 文件）'));
    render(<UploadSkillDialog onClose={() => {}} onSuccess={() => {}} />);
    pickZip(new File([new Uint8Array([0])], 'no-skill-md.zip', { type: 'application/zip' }));

    fireEvent.click(screen.getByRole('button', { name: '上传' }));

    await waitFor(() => {
      expect(screen.getByText('未发现 SKILL.md（要求压缩包内含 SKILL.md 文件）')).toBeInTheDocument();
    });
    expect(screen.getByText('未发现 SKILL.md（要求压缩包内含 SKILL.md 文件）')).toHaveClass(
      'text-status-error',
    );
  });

  it('上传中 → 按钮 disabled（防双击），uploadSkill 仅被调一次', async () => {
    // 用未决 Promise 卡住上传
    let resolveUpload: (v: Array<{ slug: string; name: string; description: string }>) => void =
      () => {};
    uploadSkill.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUpload = resolve;
        }),
    );
    render(<UploadSkillDialog onClose={() => {}} onSuccess={() => {}} />);
    pickZip(new File([new Uint8Array([0])], 'slow.zip', { type: 'application/zip' }));

    fireEvent.click(screen.getByRole('button', { name: '上传' }));
    // 上传进行中：按钮文案变化 + disabled
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '上传中…' })).toBeDisabled();
    });
    // 文件选择按钮同在锁定期（R-F1 评审顺手项 M3）
    expect(screen.getByRole('button', { name: '选择文件...' })).toBeDisabled();
    // 再次点击不应触发第二次调用
    fireEvent.click(screen.getByRole('button', { name: '上传中…' }));
    // FileReader.onload 异步——必须 waitFor（与 RegisterMcp 测试的同步断言不同），
    // 否则并发跑测时会偶发 uploadSkill 未被调用就断言。第二次点击被 uploading 守卫吞掉。
    await waitFor(() => {
      expect(uploadSkill).toHaveBeenCalledTimes(1);
    });

    // 解除卡死，让组件清理
    resolveUpload([{ slug: 'slow', name: 'Slow', description: '' }]);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '上传' })).toBeEnabled();
    });
  });

  it('取消按钮 → 触发 onClose，不触发上传', () => {
    const onClose = vi.fn();
    render(<UploadSkillDialog onClose={onClose} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(uploadSkill).not.toHaveBeenCalled();
  });

  // ── 分类（可选）（技能库界面优化 2026-12-04 C13）──────────────────────────

  it('带分类上传：uploadSkill 第三参是归一后的分类；留空：第三参为 undefined', async () => {
    // 带分类：输入带首尾空白的分类，失焦提交草稿（真实时序——用户输入分类后直接点
    // 上传，点击前的失焦先把 trim 后的值送进 state），uploadSkill 第三参收到归一后的值
    const { unmount } = render(<UploadSkillDialog onClose={() => {}} onSuccess={() => {}} />);
    pickZip(new File([new Uint8Array([0])], 'demo.zip', { type: 'application/zip' }));
    const catInput = screen.getByLabelText('分类（可选）');
    fireEvent.change(catInput, { target: { value: '  数据分析  ' } });
    act(() => {
      catInput.focus(); // jsdom 里 fireEvent.focus 不改 activeElement，须真实聚焦再失焦
    });
    fireEvent.blur(catInput);
    fireEvent.click(screen.getByRole('button', { name: '上传' }));
    await waitFor(() => {
      expect(uploadSkill).toHaveBeenCalledTimes(1);
    });
    expect(uploadSkill).toHaveBeenCalledWith(expect.any(ArrayBuffer), 'demo.zip', '数据分析');
    unmount();

    // 留空：不碰分类字段，第三参为 undefined（可选参数缺省语义，不传空串）
    uploadSkill.mockClear();
    render(<UploadSkillDialog onClose={() => {}} onSuccess={() => {}} />);
    pickZip(new File([new Uint8Array([0])], 'empty-cat.zip', { type: 'application/zip' }));
    fireEvent.click(screen.getByRole('button', { name: '上传' }));
    await waitFor(() => {
      expect(uploadSkill).toHaveBeenCalledTimes(1);
    });
    expect(uploadSkill).toHaveBeenCalledWith(expect.any(ArrayBuffer), 'empty-cat.zip', undefined);
  });

  it('上传中 → 分类字段真实禁用：输入框 disabled、点箭头不展开下拉、点叉号不改变分类；解锁后恢复', async () => {
    // 候选在场（箭头点击在无守卫下会展开列表，本用例的「不展开」断言才有牙）
    resourceList.mockResolvedValue([INSTALLED_WITH_CATEGORY]);
    // 用未决 Promise 卡住上传
    let resolveUpload: (v: Array<{ slug: string; name: string; description: string }>) => void =
      () => {};
    uploadSkill.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUpload = resolve;
        }),
    );
    render(<UploadSkillDialog onClose={() => {}} onSuccess={() => {}} />);
    pickZip(new File([new Uint8Array([0])], 'slow.zip', { type: 'application/zip' }));
    // 先填分类（真实时序：失焦提交草稿）→ 叉号在场
    const catInput = screen.getByLabelText('分类（可选）');
    fireEvent.change(catInput, { target: { value: '数据分析' } });
    act(() => {
      catInput.focus(); // jsdom 里 fireEvent.focus 不改 activeElement，须真实聚焦再失焦
    });
    fireEvent.blur(catInput);
    expect(screen.getByRole('button', { name: '清除分类' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '上传' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '上传中…' })).toBeDisabled();
    });
    // uploadSkill 调用发生在 FileReader.onload 之后（另一轮事件循环）——等它真正
    // 被调（resolveUpload 已被赋值）再解锁，否则 resolve 到的还是初始 no-op
    await waitFor(() => {
      expect(uploadSkill).toHaveBeenCalledTimes(1);
    });
    // 锁定期：输入框真实 disabled（disabled prop 透传，不再借 fieldset）
    expect(catInput).toBeDisabled();
    // 点箭头不展开下拉（点击处理器首行早退，零副作用）
    const arrow = categoryArrowOf(catInput);
    fireEvent.mouseDown(arrow);
    fireEvent.click(arrow);
    expect(screen.queryByRole('listbox')).toBeNull();
    // 点叉号零副作用：分类不丢（解锁后核对）
    fireEvent.click(screen.getByRole('button', { name: '清除分类' }));
    // 解除卡死：锁解除，分类字段恢复且分类未被叉号改动
    resolveUpload([{ slug: 'slow', name: 'Slow', description: '' }]);
    await waitFor(() => {
      expect(catInput).not.toBeDisabled();
    });
    expect((catInput as HTMLInputElement).value).toBe('数据分析');
    expect(screen.getByRole('button', { name: '清除分类' })).toBeTruthy(); // 分类还在 → 叉号还在
  });

  it('点叉号清空分类后上传 → uploadSkill 第三参是 undefined（任务 14b 补清除死角）', async () => {
    render(<UploadSkillDialog onClose={() => {}} onSuccess={() => {}} />);
    pickZip(new File([new Uint8Array([0])], 'clear-cat.zip', { type: 'application/zip' }));
    // 填分类（真实时序：失焦提交草稿）→ 叉号在场
    const catInput = screen.getByLabelText('分类（可选）');
    fireEvent.change(catInput, { target: { value: '数据分析' } });
    act(() => {
      catInput.focus(); // jsdom 里 fireEvent.focus 不改 activeElement，须真实聚焦再失焦
    });
    fireEvent.blur(catInput);
    // 点叉号清空，输入框回空
    fireEvent.click(screen.getByRole('button', { name: '清除分类' }));
    expect((screen.getByLabelText('分类（可选）') as HTMLInputElement).value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: '上传' }));
    await waitFor(() => {
      expect(uploadSkill).toHaveBeenCalledTimes(1);
    });
    expect(uploadSkill).toHaveBeenCalledWith(expect.any(ArrayBuffer), 'clear-cat.zip', undefined);
  });

  it('挂载拉已装列表出分类候选（聚焦输入框展开下拉可见）', async () => {
    resourceList.mockResolvedValue([
      {
        id: 'custom-a',
        type: 'skill',
        source: 'custom',
        slug: 'a',
        name: 'A',
        description: '',
        installed: true,
        installable: false,
        removable: true,
        skillCategory: '数据分析',
      },
      {
        id: 'custom-b',
        type: 'skill',
        source: 'custom',
        slug: 'b',
        name: 'B',
        description: '',
        installed: true,
        installable: false,
        removable: true,
        skillCategory: '写作',
      },
    ] as ResourceItem[]);
    render(<UploadSkillDialog onClose={() => {}} onSuccess={() => {}} />);
    // 挂载拉取走 { type: 'skill' }
    await waitFor(() => {
      expect(resourceList).toHaveBeenCalledWith({ type: 'skill' });
    });
    const catInput = screen.getByLabelText('分类（可选）');
    expect(catInput).toHaveAttribute('placeholder', '选择已有分类，或输入新分类');
    act(() => {
      catInput.focus(); // 展开下拉
    });
    expect(await screen.findByText('数据分析')).toBeTruthy();
    expect(screen.getByText('写作')).toBeTruthy();
  });

  it('分类候选拉取失败 → 静默，上传主路径不受影响', async () => {
    resourceList.mockRejectedValueOnce(new Error('list 失败'));
    render(<UploadSkillDialog onClose={() => {}} onSuccess={() => {}} />);
    pickZip(new File([new Uint8Array([0])], 'ok.zip', { type: 'application/zip' }));
    fireEvent.click(screen.getByRole('button', { name: '上传' }));
    // 上传照常（第三参 undefined），无错误提示
    await waitFor(() => {
      expect(uploadSkill).toHaveBeenCalledWith(expect.any(ArrayBuffer), 'ok.zip', undefined);
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  // ── F6 修复波（台账 L196）：说明行定值与「挂载只拉一次」的回归锁（Git 侧原有，
  // zip 侧此前无锁）──
  it('说明行在场（2026-12-05 验收反馈修订，设计附录 F R-F6）；分类列表只在挂载时拉一次，上传完成后再断言次数不变', async () => {
    render(<UploadSkillDialog onClose={() => {}} onSuccess={() => {}} />);
    // 先等挂载拉取落定（此后全程不该再拉）
    await waitFor(() => expect(resourceList).toHaveBeenCalledTimes(1));
    // 说明行逐字在场
    expect(
      screen.getByText('包内技能都归入这个分类，已安装且未变化的不重装'),
    ).toBeTruthy();
    // 走一遍完整上传
    pickZip(new File([new Uint8Array([0])], 'once.zip', { type: 'application/zip' }));
    fireEvent.click(screen.getByRole('button', { name: '上传' }));
    await screen.findByText('已安装：demo-skill（示例 skill）');
    // 上传完成后 list 仍是挂载那一次（不重拉）
    expect(resourceList).toHaveBeenCalledTimes(1);
  });

  // ── R-F5 / R-F2（2026-12-05 验收反馈）：zip 说明删两句、分类只留占位一句 ──
  // zip 说明行 2026-12-22 换成任意深度文案（技能包安装通道设计 §6.8）：旧的「三种 zip 结构」整句
  // 已被取代，不得回潮
  it('删去 frontmatter 与 __MACOSX 两句（R-F5）；zip 说明行整句 = 任意深度文案（2026-12-22）；分类字段只留占位提示（R-F2）', () => {
    render(<UploadSkillDialog onClose={() => {}} onSuccess={() => {}} />);
    expect(screen.queryByText(/YAML frontmatter/)).toBeNull();
    expect(screen.queryByText(/__MACOSX/)).toBeNull();
    // 说明行锁一整句（<p> 的整段 textContent）：只锁首个片段的话，删掉后半句
    // 「一个包里有多个 SKILL.md 时批量安装」不会红。期望文本以渲染后的 DOM 为准（「如」与
    // <code> 之间有一个半角空格——写在同一行保留下来）。
    const zipNote = screen.getByText(/以 SKILL.md 所在目录为技能根/);
    // 仍是文件选择下方那一段说明（一个 <p>），没有另起提示行
    expect(zipNote.tagName).toBe('P');
    expect(zipNote).toHaveTextContent(
      '以 SKILL.md 所在目录为技能根，放在仓库的任意子目录都可以（如 仓库/skills/<名字>/SKILL.md）；一个包里有多个 SKILL.md 时批量安装。',
    );
    // 路径示例照旧放在 <code> 里
    expect(zipNote.querySelector('code')?.textContent).toBe('仓库/skills/<名字>/SKILL.md');
    expect(screen.queryByText(/支持三种 zip 结构/)).toBeNull();
    expect(screen.getByLabelText('分类（可选）')).toHaveAttribute('placeholder', '选择已有分类，或输入新分类');
    expect(screen.queryByText('选已有分类，或输入新分类')).toBeNull();
  });

  // ── R-F1（2026-12-05 验收反馈）：文件选择按钮改描边 + 文件夹图标 ──
  it('「选择文件...」是描边按钮并带文件夹图标（验收反馈 R-F1）', () => {
    render(<UploadSkillDialog onClose={() => {}} onSuccess={() => {}} />);
    const pick = screen.getByRole('button', { name: '选择文件...' });
    expect(pick).toHaveClass('border', 'border-accent-500');
    expect(pick.querySelector('svg.lucide-folder-open')).not.toBeNull();
    // 隐藏的文件 input 仍按可访问名可定位（既有用例依赖它）
    expect(screen.getByLabelText('选择文件')).toBeInTheDocument();
  });
});
