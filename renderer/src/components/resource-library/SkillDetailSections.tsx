// renderer/src/components/resource-library/SkillDetailSections.tsx
//
// 技能详情面板的技能专属段（技能库界面优化 2026-12-04，预览 C3–C7 已获批；
// 2026-12-05 验收反馈修订：段序重排 +「状态」改「来源」+ 内容框上限，设计附录 F U4 / R-F3 / R-F4）。
// ResourceDetail 在 item.type === 'skill' 时拆给本文件渲染——非技能项路径零改动；
// 段序（C3，2026-12-05 修订后）：分类 → 描述 → 来源 → 内容 → 文件 → README（折叠块）→
// 元数据 → 安装目录（挪到最后一段），其中「描述 / 来源 / 元数据」是各类型共用的既有段，
// 仍留在 ResourceDetail。
// 本文件产出：
//   - useSkillContent：getSkillContent 加载 hook（面板打开即拉、item 切换重拉、
//     cancelled 守卫，与插件组件清单同一加载方式；规格 §6.7）
//   - SkillDetailIntro：分类（可改，SkillCategoryField）——首段
//   - SkillDetailOutro：安装目录（路径 + 复制 + 在文件夹中显示）——末段，接在共用「元数据」段之后
//   - SkillDetailContentSections：内容（渲染 / 源码分段控件）+ 文件清单 + README 折叠块
//   - SkillFrontmatterRows：元数据段里的 frontmatter 行（name / version / allowedTools / tags）
//
// 分类写入（裁定）：渲染层先校验——trim 后空不提交、按码点超
// SKILL_CATEGORY_MAX_CODE_POINTS（40）不调 IPC 并提示；正常调
// setSkillCategory(id, 值)，成功后 useResourceStore.load() 重拉列表（item prop 随之
// 更新；被当前筛选筛掉时页面骨架自动收起面板，既有规则）。清除调 setSkillCategory(id, null)。
import { useCallback, useEffect, useMemo, useState } from 'react';
import { File, FolderOpen } from 'lucide-react';
import type { ResourceItem, SkillContent, SkillFrontmatter } from '../../ipc/types';
import { ipc } from '../../ipc/client';
import { useResourceStore } from '../../stores/resource.store';
import { ipcErrorMessage } from '../../lib/ipc-error';
import {
  SKILL_CATEGORY_MAX_CODE_POINTS,
  SKILL_CATEGORY_UNCATEGORIZED,
} from '../../lib/resource-helpers';
import { skillCategoryOf } from '../agent/capability-panel-model';
import { Button } from '../ui/Button';
import { CopyButton } from '../ui/CopyButton';
import { MarkdownBody } from '../im/MarkdownBody';
import { Segmented } from '../ui/Segmented';
import { SkillCategoryField, categoryCandidates } from './SkillCategoryField';

/** getSkillContent 加载状态（判别联合：按 status 收敛出 content / error） */
export type SkillContentState =
  | { status: 'loading'; retry: () => void }
  | { status: 'error'; error: Error; retry: () => void }
  | { status: 'ready'; content: SkillContent; retry: () => void };

/** hook 内部状态（SkillContentState 去掉 retry；Omit 会丢 union 的非常共键，这里写全） */
type SkillSnapshot =
  | { status: 'loading' }
  | { status: 'error'; error: Error }
  | { status: 'ready'; content: SkillContent };

/**
 * 拉技能内容（规格 §6.7：面板打开即拉、item 切换重拉）。id 为 null（非技能项）
 * 时不拉——hook 无条件调用以满足 React 规则，技能段整体由调用方 isSkill 把门。
 * attempt 仅作重试触发（retry 改它让 effect 重跑），体内 void 引用换依赖安静。
 */
export function useSkillContent(id: string | null): SkillContentState {
  const [snapshot, setSnapshot] = useState<SkillSnapshot>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (id === null) return;
    void attempt; // 重试计数：仅作依赖触发
    let cancelled = false;
    setSnapshot({ status: 'loading' });
    ipc.resource
      .getSkillContent(id)
      .then((content) => {
        if (!cancelled) setSnapshot({ status: 'ready', content });
      })
      .catch((err: Error) => {
        if (!cancelled) setSnapshot({ status: 'error', error: err });
      });
    return () => {
      cancelled = true;
    };
  }, [id, attempt]);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);
  // 显式按分支返回（union 展开 + retry 合并会让 TS 丢掉判别）
  if (snapshot.status === 'ready') return { status: 'ready', content: snapshot.content, retry };
  if (snapshot.status === 'error') return { status: 'error', error: snapshot.error, retry };
  return { status: 'loading', retry };
}

/** 分类行下方的错误：超长（渲染层校验拦截）或 IPC 失败 */
type CategoryError = { kind: 'overLimit' } | { kind: 'ipc'; message: string };

/** 分类值提交：渲染层先校验，再写 IPC 并重拉列表（错误显示在分类行下方） */
function SkillCategoryRow({ item, inputId }: { item: ResourceItem; inputId: string }): JSX.Element {
  const items = useResourceStore((s) => s.items);
  // 候选 = 库里技能项的分类名（去重排序）；未分类不算候选
  const candidates = useMemo(
    () => categoryCandidates(items.filter((i) => i.type === 'skill')),
    [items],
  );
  const current = skillCategoryOf(item);
  const [error, setError] = useState<CategoryError | null>(null);

  const commit = async (next: string): Promise<void> => {
    setError(null);
    const value = next.trim();
    // 空串 / 空白不提交（控件本身已拦，这里兜底）
    if (value === '') return;
    // 超长（按码点计）：不调 IPC，行下方提示——控件的 Enter / 点候选已拦超长草稿，
    // 失焦提交路径不拦（控件交主进程校验），渲染层在此兜住
    if ([...value].length > SKILL_CATEGORY_MAX_CODE_POINTS) {
      setError({ kind: 'overLimit' });
      return;
    }
    // 与当前分类相同：不写库（下拉里点回当前分类是常见误触）
    if (value === current) return;
    try {
      await ipc.resource.setSkillCategory(item.id, value);
      // 成功后重拉列表：item prop 随 store 更新（字段显示跟随），单一真相源 = DB
      await useResourceStore.getState().load();
    } catch (err) {
      setError({ kind: 'ipc', message: ipcErrorMessage(err) });
    }
  };

  const clear = async (): Promise<void> => {
    setError(null);
    if (current === SKILL_CATEGORY_UNCATEGORIZED) return; // 本就没有分类
    try {
      await ipc.resource.setSkillCategory(item.id, null);
      await useResourceStore.getState().load();
    } catch (err) {
      setError({ kind: 'ipc', message: ipcErrorMessage(err) });
    }
  };

  return (
    <div className="flex flex-col gap-1">
      <SkillCategoryField
        id={inputId}
        value={current}
        onChange={(next) => {
          void commit(next);
        }}
        candidates={candidates}
        // 叉号只在真有分类（非「未分类」）时出现——未分类再清一次是无意义写
        allowClear={current !== SKILL_CATEGORY_UNCATEGORIZED}
        onClear={() => {
          void clear();
        }}
      />
      {error !== null && (
        <span
          className={
            error.kind === 'overLimit' ? 'text-xs text-status-warning' : 'text-xs text-status-error'
          }
        >
          {error.kind === 'overLimit'
            ? `分类名最多 ${SKILL_CATEGORY_MAX_CODE_POINTS} 个字符`
            : error.message}
        </span>
      )}
    </div>
  );
}

/** 安装目录行（C5）：路径等宽按字符断行 + 复制（图标态 CopyButton）+ 在文件夹中显示 */
function SkillDirRow({ item, content }: { item: ResourceItem; content: SkillContentState }): JSX.Element {
  const [revealError, setRevealError] = useState<string | null>(null);
  const c = content.status === 'ready' ? content.content : null;
  // 目录不在 / SKILL.md 缺失 → 按钮禁用并 title 说明（这两态定位通道也打不开）
  const dirMissing = c !== null && !c.dirExists;
  const mdMissing = c !== null && c.dirExists && c.skillMd === '';
  const revealDisabled = dirMissing || mdMissing;
  const disabledTitle = dirMissing ? '技能目录不存在' : mdMissing ? '未找到 SKILL.md' : undefined;

  const reveal = async (): Promise<void> => {
    setRevealError(null);
    try {
      await ipc.resource.revealSkillInFolder(item.id);
    } catch (err) {
      setRevealError(ipcErrorMessage(err));
    }
  };

  return (
    <div className="flex flex-col gap-1">
      {content.status === 'loading' ? (
        <div className="text-xs text-tertiary">加载中…</div>
      ) : content.status === 'error' ? null : (
        <>
          <div className="flex items-start gap-1.5">
            {/* C5：等宽、按字符断行（overflow-wrap:anywhere，预览同款） */}
            <code
              data-testid="skill-detail-dir"
              className="text-xs text-secondary flex-1 min-w-0 [overflow-wrap:anywhere]"
            >
              {c?.dir}
            </code>
            <CopyButton text={c?.dir ?? ''} label="复制路径" iconOnly />
          </div>
          {/* 其下恰 6px（C5 回归，D4 修复轮）：容器 gap-1 的 4px + 按钮 mt-0.5 的 2px；
              self-start = 内容宽（不拉伸整行）——secondary 小号（h-7）+ FolderOpen 14px */}
          <Button
            data-testid="skill-reveal-button"
            variant="secondary"
            size="sm"
            className="mt-0.5 self-start"
            disabled={revealDisabled}
            title={disabledTitle}
            onClick={() => {
              void reveal();
            }}
          >
            <FolderOpen size={14} strokeWidth={1.75} aria-hidden />
            在文件夹中显示
          </Button>
        </>
      )}
      {revealError !== null && <span className="text-xs text-status-error">{revealError}</span>}
    </div>
  );
}

/** 技能详情首段（C3 段序）：只剩分类（可改）——安装目录已挪到 SkillDetailOutro（末段） */
export function SkillDetailIntro({ item }: { item: ResourceItem; content: SkillContentState }): JSX.Element {
  // content 保留在 props 类型里（签名不变，调用方照传）——重排后本段不再消费内容态
  return (
    <div>
      {/* 可访问名（G4 修复波）：外层「分类」由纯 div 改 label——分类输入框经
          htmlFor + id 关联（role="combobox" / aria-* 不在本次范围，另行跟进）。
          block 必须在：label 是 inline 元素，缺它纵向 margin（mb-1）不生效，
          段头到输入框的间距归零（补充轮 S2；先例 MirrorWizard.tsx 同款） */}
      <label htmlFor="skill-detail-category" className="text-xs text-tertiary mb-1 block">
        分类
      </label>
      <SkillCategoryRow item={item} inputId="skill-detail-category" />
    </div>
  );
}

/** 技能详情末段（2026-12-05 验收反馈修订 R-F3）：安装目录从首段挪到最后，接在共用「元数据」段之后 */
export function SkillDetailOutro({ item, content }: { item: ResourceItem; content: SkillContentState }): JSX.Element {
  return (
    <section>
      <div className="text-xs text-tertiary mb-1">安装目录</div>
      <SkillDirRow item={item} content={content} />
    </section>
  );
}

/** 字节数展示：1024 进制、一位小数；< 1 KB 用 B，≥ 1 MB 用 MB，≥ 1 GB 用 GB */
function formatSkillFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
}

type ContentView = 'render' | 'source';

/** 文件清单一行：文件图标 12px + 相对路径（截断）+ 右对齐字节数（C7） */
function FileRow({ path, size }: { path: string; size: string | null }): JSX.Element {
  return (
    <li className="flex items-center gap-1.5">
      <File size={12} strokeWidth={1.75} aria-hidden className="shrink-0 text-tertiary" />
      <span className="truncate min-w-0">{path}</span>
      {size !== null && <span className="ml-auto text-tertiary tabular-nums shrink-0">{size}</span>}
    </li>
  );
}

/**
 * 技能详情中段（C3 段序）：内容（渲染 / 源码）→ 文件清单 → README 折叠块。
 * content 是父层 useSkillContent 的返回——三态都渲染在本组件里，段头恒在
 * （分段控件恒显示，加载 / 失败只替换内容框）。
 */
export function SkillDetailContentSections({ item, content }: { item: ResourceItem; content: SkillContentState }): JSX.Element {
  // 视图态不设复位 effect：组件按 item.id 挂 key（ResourceDetail），切技能即重挂载、
  // state 自然回渲染态
  const [view, setView] = useState<ContentView>('render');

  const c = content.status === 'ready' ? content.content : null;
  const dirMissing = c !== null && !c.dirExists;
  // 目录在但 SKILL.md 读不到（缺失 / 空文件）
  const mdMissing = c !== null && c.dirExists && c.skillMd === '';
  // frontmatter-only 文件：有全文但正文为空
  const bodyEmpty = c !== null && c.skillMd !== '' && c.body === '';

  return (
    <>
      {/* ── 内容 ── */}
      <section>
        <div className="flex items-center mb-1">
          <span className="text-xs text-tertiary">内容</span>
          <span className="ml-auto">
            <Segmented
              aria-label="内容视图"
              options={[
                { value: 'render', label: '渲染' },
                { value: 'source', label: '源码' },
              ]}
              value={view}
              onChange={setView}
            />
          </span>
        </div>
        {content.status === 'loading' && <div className="text-xs text-tertiary">加载中…</div>}
        {content.status === 'error' && (
          <div className="flex items-center gap-2">
            <span className="text-xs text-status-error">
              内容加载失败：{ipcErrorMessage(content.error)}
            </span>
            <Button variant="ghost" size="sm" onClick={content.retry}>
              重试
            </Button>
          </div>
        )}
        {c !== null && (
          <>
            {/* C6：圆角 6px、border-subtle、bg-surface-1、内边距 12px/8px、13px；最大高 = 窗口高度的 60%
                （2026-12-05 验收反馈修订，设计附录 F U4；原 168px），超出内滚 */}
            <div
              data-testid="skill-detail-content"
              className="rounded-md border border-subtle bg-surface-1 px-3 py-2 text-[13px] text-secondary max-h-[60vh] overflow-y-auto"
            >
              {dirMissing ? (
                <div>技能目录不存在，无法读取内容</div>
              ) : mdMissing ? (
                <div>未找到 SKILL.md</div>
              ) : view === 'render' ? (
                bodyEmpty ? (
                  <div>（无正文）</div>
                ) : (
                  <MarkdownBody>{c.body}</MarkdownBody>
                )
              ) : (
                <pre className="font-mono whitespace-pre-wrap [overflow-wrap:anywhere]">{c.skillMd}</pre>
              )}
            </div>
            {c.truncated && <div className="text-xs text-tertiary mt-1">SKILL.md 超过 256 KB，已截断</div>}
          </>
        )}
      </section>

      {/* ── 文件 ──（目录不在时不渲染；SKILL.md 不在 files 里，正常态补排第一；
          缺 SKILL.md 的 mdMissing 态不补——列一个 0 B 的不存在文件是误导（评审
          Important 2），计数只用附属文件数，为 0 时整段不渲染） */}
      {c !== null && !dirMissing && !(mdMissing && c.files.length === 0) && (
        <section>
          <div className="text-xs text-tertiary mb-1">
            文件 · {mdMissing ? c.files.length : c.files.length + 1}
          </div>
          <ul data-testid="skill-detail-files" className="text-xs text-secondary space-y-1">
            {!mdMissing && (
              <FileRow
                path="SKILL.md"
                // 大小按 UTF-8 编码字节数；截断时不显示（显示会谎报完整大小）
                size={c.truncated ? null : formatSkillFileSize(new TextEncoder().encode(c.skillMd).length)}
              />
            )}
            {c.files.map((f) => (
              <FileRow key={f.path} path={f.path} size={formatSkillFileSize(f.size)} />
            ))}
            {c.filesTruncated && <li className="text-tertiary">仅显示前 300 个文件</li>}
          </ul>
        </section>
      )}

      {/* ── README（内置目录清单，R11 保留为折叠块；只对 item.marketplace 存在的技能出现） ── */}
      {item.marketplace && (
        <details className="border border-subtle rounded-md px-3 py-2">
          <summary className="text-xs text-secondary cursor-pointer select-none">README（内置目录清单）</summary>
          <div className="mt-2 text-xs text-tertiary max-h-60 overflow-y-auto">
            <MarkdownBody>{item.marketplace.readme}</MarkdownBody>
          </div>
        </details>
      )}
    </>
  );
}

/**
 * frontmatter 是否有可显示的行（name / version / allowedTools / tags 任一非空）。
 * 元数据段门控（ResourceDetail）与行组件共用同一判定——防「门控说有行、行组件
 * 返回 null」的悬空标题（D2：无任何行时整节隐藏；评审顺手项）。
 */
export function skillFrontmatterHasRows(frontmatter: SkillFrontmatter | null): boolean {
  if (frontmatter === null) return false;
  const hasTools = frontmatter.allowedTools !== undefined && frontmatter.allowedTools.length > 0;
  const hasTags = frontmatter.tags !== undefined && frontmatter.tags.length > 0;
  return Boolean(frontmatter.name) || Boolean(frontmatter.version) || hasTools || hasTags;
}

/**
 * 元数据段里的 frontmatter 行（name / version / allowedTools / tags，有才显示，
 * 一行一个；description 不重复——它是面板导语）。无行 → null。
 */
export function SkillFrontmatterRows({ frontmatter }: { frontmatter: SkillFrontmatter | null }): JSX.Element | null {
  if (frontmatter === null || !skillFrontmatterHasRows(frontmatter)) return null;
  const toolLine =
    frontmatter.allowedTools !== undefined && frontmatter.allowedTools.length > 0
      ? frontmatter.allowedTools.join('、')
      : null;
  const tagLine =
    frontmatter.tags !== undefined && frontmatter.tags.length > 0 ? frontmatter.tags.join('、') : null;
  return (
    <div className="text-secondary text-xs space-y-0.5">
      {frontmatter.name && <div>name: {frontmatter.name}</div>}
      {frontmatter.version && <div>version: {frontmatter.version}</div>}
      {toolLine !== null && <div>allowedTools: {toolLine}</div>}
      {tagLine !== null && <div>tags: {tagLine}</div>}
    </div>
  );
}
