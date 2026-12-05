// renderer/src/components/resource-library/SkillCreateDialog.tsx
//
// 新建 SKILL.md 表单弹窗（spec §4.3；2026-12-04 两栏实时预览改版，规格 C11）：
//   - 宽 1000 两栏：左栏表单（名称 / 分类（可选） / 描述 / 正文），右栏实时预览
//   - 滚动契约（与 AgentFormDialog 同一套）：Dialog max-h 兜底、左栏内容超出自滚、
//     右栏预览卡 basis-[600px] 给出弹窗自然高度（窗口不够高时整体被 max-h 压下，
//     两栏各自内滚）——jsdom 算不了布局，类名契约即布局的全部证据（测试锁死）
//   - 预览 = 将要写入的 SKILL.md：默认渲染态（MarkdownBody），可切「源码」看
//     frontmatter + 正文全文；分类不进文件，只随提交载荷上报
//   - slug 与已装 skill 重名时给覆盖警示（mount 时取一次已装列表：同一份数据
//     既做覆盖预检又经 categoryCandidates 出分类候选，不多拉）
//   - 提交走 resource:createSkill（分类留空不带 category 键）；成功提示保留展示
//     （对齐 UploadSkillDialog 模式）
//
// 命名约定：
//   - 权威 slug 由主进程 nameToSlug 生成——renderer 只算本地 previewSlug 用于
//     覆盖预检/显示，不参与提交载荷（防止两端规则漂移产生空发/漏覆盖）。
//   - 关闭按钮锁定策略：创建中时关闭按钮 disabled（锁定对外交互）；Dialog 的
//     onClose 始终透传 onClose 给父级，弹窗本身不带锁（与 UploadSkillDialog 一致）。
//   - 分类字段是失焦即提交草稿的受控件（SkillCategoryField）——用户输入分类后
//     直接点「创建」时，失焦会先把 trim 后的值提交进 state，创建按钮读到的
//     就是最新分类，这里不需要额外逻辑。
import { useEffect, useMemo, useState } from 'react';
import { Folder, Package } from 'lucide-react';
import { ipc } from '../../ipc/client';
import { MarkdownBody } from '../im/MarkdownBody';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { Input } from '../ui/Input';
import { Segmented } from '../ui/Segmented';
import { categoryCandidates, SkillCategoryField } from './SkillCategoryField';
import type { ResourceItem, SkillCreateInput } from '../../ipc/types';

interface Props {
  onClose: () => void;
  /** 创建成功后调用（父组件据此刷新已安装 skill 列表） */
  onSuccess: () => void;
}

/** 右栏预览视图：渲染正文 或 源码（frontmatter + 正文全文） */
type PreviewView = 'render' | 'source';

export function SkillCreateDialog({ onClose, onSuccess }: Props) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [body, setBody] = useState('');
  const [category, setCategory] = useState('');
  const [view, setView] = useState<PreviewView>('render');
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  // 已装 skill 列表（仅 mount 取一次）：slug 做覆盖预检，分类名出候选（权威 slug 在主进程）
  const [installed, setInstalled] = useState<ResourceItem[]>([]);

  // 挂载即取已装 skill 列表（覆盖警示预检 + 分类候选；失败不阻断创建）
  useEffect(() => {
    let cancelled = false;
    ipc.resource
      .list({ type: 'skill' })
      .then((items) => {
        if (!cancelled) setInstalled(items);
      })
      .catch(() => {
        // 预检失败静默——不影响创建主路径
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 本地同款 slug 化（仅预览/预检用；权威 slug 由主进程生成）
  const previewSlug = useMemo(
    () =>
      name
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, ''),
    [name],
  );
  const existingSlugs = useMemo(() => new Set(installed.map((i) => i.slug)), [installed]);
  // 分类候选：同一份已装列表派生（去重、剔「未分类」、排序），不额外拉接口
  const categoryOptions = useMemo(() => categoryCandidates(installed), [installed]);
  const willOverwrite = previewSlug !== '' && existingSlugs.has(previewSlug);
  const canCreate =
    name.trim() !== '' && description.trim() !== '' && body.trim() !== '' && !creating;

  // 预览头部（空值占位规则）：名称空 →「（未命名）」；描述空不渲染该行；分类空不渲染标签
  const trimmedName = name.trim();
  const trimmedDescription = description.trim();
  const trimmedCategory = category.trim();

  // 预览内容（与写入 YAML 完全一致——YAML 字符串转义走 JSON.stringify 保证正确转义；
  // 分类不进文件）
  const preview = `---\nname: ${JSON.stringify(trimmedName)}\ndescription: ${JSON.stringify(trimmedDescription)}\n---\n${body}`;

  const handleCreate = async (): Promise<void> => {
    setCreating(true);
    setError(null);
    setSuccessMsg(null);
    try {
      // 分类留空不带 category 键（缺省语义由主进程定义，不传 undefined 占位）
      const input: SkillCreateInput = {
        name: trimmedName,
        description: trimmedDescription,
        body,
      };
      if (trimmedCategory !== '') input.category = trimmedCategory;
      const uploaded = await ipc.resource.createSkill(input);
      setSuccessMsg(`已创建：${uploaded.slug}（${uploaded.description}）`);
      // 先触发父组件刷新，再保留展示成功消息（对齐 UploadSkillDialog 模式）
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title="新建 SKILL.md"
      width={1000}
      // 滚动契约（C11，同 AgentFormDialog）：body 改两栏容器——overflow-auto 让位给
      // 两栏各自内滚，整体高度由 Dialog 的 max-h-[calc(100vh-2rem)] 兜底
      bodyClassName="flex flex-col overflow-hidden min-h-0"
      footer={
        <>
          <Button variant="ghost" type="button" onClick={onClose} disabled={creating}>
            关闭
          </Button>
          <Button type="button" disabled={!canCreate} onClick={() => void handleCreate()}>
            {creating ? '创建中…' : '创建'}
          </Button>
        </>
      }
    >
      <div
        data-testid="skill-create-columns"
        className="flex-1 min-h-0 grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] grid-rows-[minmax(0,1fr)] gap-5"
      >
        {/* 左栏：表单（内容超出时本栏自滚） */}
        <div data-testid="skill-create-form" className="flex min-h-0 flex-col gap-3 overflow-y-auto">
          <Input
            label="名称"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="如：pdf-report-writer"
            autoFocus
          />
          <div className="flex flex-col gap-1">
            <label htmlFor="skill-category" className="text-sm text-secondary">
              分类（可选）
            </label>
            <SkillCategoryField
              id="skill-category"
              value={category}
              onChange={setCategory}
              candidates={categoryOptions}
              placeholder="选择已有分类，或输入新分类"
              hideHint
              allowClear
              onClear={() => setCategory('')}
            />
          </div>
          <Input
            label="描述"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="一句话说明用途（注入索引用）"
          />
          {/* 正文占满左栏剩余高度；不可拖拽缩放（C11） */}
          <div className="flex flex-col gap-1 min-h-0 flex-1">
            <label htmlFor="skill-body" className="text-sm text-secondary">
              正文（Markdown）
            </label>
            <textarea
              id="skill-body"
              aria-label="正文"
              rows={6}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder={'# 使用指引\n…'}
              className="rounded-md border border-subtle bg-surface-2 px-3 py-2 text-[13px] text-primary focus:border-focus focus:outline-none resize-none w-full flex-1 min-h-0"
            />
          </div>
          {willOverwrite && (
            <div className="text-xs text-status-warning">
              已存在同名 skill（{previewSlug}），保存将覆盖
            </div>
          )}
          {successMsg && <div className="text-status-success text-sm break-all">{successMsg}</div>}
          {error && <div className="text-status-error text-sm break-all">{error}</div>}
        </div>
        {/* 右栏：实时预览。外层只做伸缩定位；预览卡 basis-[600px] 给出弹窗自然高度 */}
        <div className="flex min-h-0 flex-col">
          <div
            data-testid="skill-create-preview"
            className="flex min-h-0 shrink grow basis-[600px] flex-col gap-2.5 rounded-lg border border-subtle bg-canvas p-3"
          >
            {/* 头部：图标 + 名称 + 分类标签 + 描述两行截断；右侧「渲染 / 源码」分段控件 */}
            <div className="flex shrink-0 items-start gap-2">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex items-center gap-2 min-w-0">
                  <Package size={16} strokeWidth={1.75} aria-hidden className="shrink-0 text-secondary" />
                  <span className="font-medium truncate text-primary text-[13px]">
                    {trimmedName !== '' ? trimmedName : '（未命名）'}
                  </span>
                  {trimmedCategory !== '' && (
                    // 分类标签与 ResourceCard 技能卡同款（C2 定值：11px / 高 18px）
                    <span className="inline-flex h-[18px] items-center gap-1 rounded bg-surface-3 px-1.5 text-[11px] text-secondary min-w-0">
                      <Folder size={12} strokeWidth={1.75} aria-hidden className="shrink-0" />
                      <span className="truncate">{trimmedCategory}</span>
                    </span>
                  )}
                </div>
                {trimmedDescription !== '' && (
                  <span className="text-xs text-tertiary leading-normal line-clamp-2">
                    {trimmedDescription}
                  </span>
                )}
              </div>
              <div className="ml-auto shrink-0">
                <Segmented
                  aria-label="预览视图"
                  options={[
                    { value: 'render', label: '渲染' },
                    { value: 'source', label: '源码' },
                  ]}
                  value={view}
                  onChange={setView}
                />
              </div>
            </div>
            {/* 预览正文区（内滚）：渲染态给 MarkdownBody；源码态给等宽全文 */}
            <div
              data-testid="skill-create-preview-body"
              className="min-h-0 flex-1 overflow-y-auto rounded-md border border-subtle bg-surface-1 px-3 py-2 text-[13px] text-secondary"
            >
              {view === 'render' ? (
                body.trim() === '' ? (
                  <div className="text-tertiary">在左侧输入正文，这里实时预览</div>
                ) : (
                  <MarkdownBody>{body}</MarkdownBody>
                )
              ) : (
                <pre className="whitespace-pre-wrap break-all font-mono text-xs">{preview}</pre>
              )}
            </div>
          </div>
        </div>
      </div>
    </Dialog>
  );
}
