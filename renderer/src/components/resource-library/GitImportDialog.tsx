// renderer/src/components/resource-library/GitImportDialog.tsx
// Git 仓库 skill 两阶段导入（spec §5 / P2.6）：扫描（下载+解析）→ 预览
// （列表+同名覆盖警示）→ 确认导入 → 结果。阶段机照 McpJsonPasteDialog。
//   - input：前端 URL 预校验（https + github/gitlab host，与 electron 端
//     buildArchiveUrl 白名单同口径）→ 非法「扫描」disabled + 提示；扫描进行中
//     按钮转「扫描中…（大仓库可能需要几分钟）」（整仓 zip 下载耗时可观；耗时提示放在按钮
//     文字里，不另起一行）
//   - review：list({type:'skill'}) 查 slug 交集 →「将覆盖 N 个同名技能」（覆盖
//     语义须显式确认）；importId 自 scan 返回单点透传给 import（electron 端
//     Map 一次性消费）
//   - 全成功 → 直写 installNotice 横幅 + 自动关（P2.5 D3 模式）；部分失败 →
//     留窗逐条明细（不横幅化，等用户手动处理）；import reject → 红字回 review
//     （数据保留，可「返回修改」重扫）
// 技能库界面优化 2026-12-04（C13）：review 阶段待导入列表下方加「分类（可选）」
// ——默认 = 仓库名（本次扫描 URL 路径段 [1] 去结尾 .git，推不出为空串；「返回修改」
// 再扫描按新 URL 重取），确认导入第二参随载荷上报（trim 后空 → undefined）；候选
// 复用同名预检那一次 list({type:'skill'})，不额外拉接口。importing / done 阶段
// 不渲染分类字段（只在 review 出现）。
import { useState } from 'react';
import { ipc } from '../../ipc/client';
import type { ScannedSkill } from '../../ipc/types';
import { useResourceStore } from '../../stores/resource.store';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { Input } from '../ui/Input';
import { categoryCandidates, SkillCategoryField } from './SkillCategoryField';

interface Props {
  onClose: () => void;
  /** 导入处理完毕且至少一条成功后调用——父组件刷新列表 */
  onSuccess: () => void;
}

type Phase =
  | { kind: 'input' }
  | { kind: 'review'; importId: string; skills: ScannedSkill[]; conflicts: string[] }
  | { kind: 'importing' }
  | { kind: 'done'; ok: number; failures: Array<{ slug: string; reason: string }> };

/** 前端 URL 预校验：https + github/gitlab（含 www）+ owner/repo 至少两段 */
const REPO_URL_RE = /^https:\/\/(www\.)?(github|gitlab)\.com\/[\w.-]+\/[\w.-]+/;

/**
 * 从扫描 URL 推算默认分类（裁定：仓库名 = pathname 按 / 切分滤空后的第 2 段，即
 * [1]，去掉结尾 .git；推不出（空）返回空串）。仅在通过 REPO_URL_RE 预校验的
 * URL 上调用——防御性 try/catch 兜住非法形态，失败同样落空串。
 */
function repoNameFromUrl(url: string): string {
  try {
    const segments = new URL(url).pathname.split('/').filter(Boolean);
    const name = segments[1] ?? '';
    return name.replace(/\.git$/, '');
  } catch {
    return '';
  }
}

export function GitImportDialog({ onClose, onSuccess }: Props) {
  const [url, setUrl] = useState('');
  const [phase, setPhase] = useState<Phase>({ kind: 'input' });
  // 扫描是 input 阶段的按钮子态（非独立阶段——无独立 UI 分支）
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 分类（可选）：扫描成功进入 review 时按本次 URL 取默认（仓库名），用户可改；
  // 确认导入时 trim，空 → undefined
  const [category, setCategory] = useState('');
  // 分类候选：复用同名预检那一次 list 的结果派生，不额外拉接口
  const [candidates, setCandidates] = useState<string[]>([]);

  // 提示只在「输过但非法」时出现（空输入只 disable 不催促）
  const urlInvalid = url.trim() !== '' && !REPO_URL_RE.test(url.trim());

  const handleScan = async (): Promise<void> => {
    setError(null);
    setScanning(true);
    const trimmedUrl = url.trim();
    try {
      const { importId, skills } = await ipc.resource.scanGitRepoSkills(trimmedUrl);
      const installed = await ipc.resource.list({ type: 'skill' });
      const slugs = new Set(installed.map((i) => i.slug));
      const conflicts = skills.map((s) => s.slug).filter((s) => slugs.has(s));
      // 默认分类按本次扫描 URL 重取（「返回修改」换 URL 再扫描时跟随新仓库名）
      setCategory(repoNameFromUrl(trimmedUrl));
      setCandidates(categoryCandidates(installed));
      setPhase({ kind: 'review', importId, skills, conflicts });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  };

  const handleImport = async (): Promise<void> => {
    if (phase.kind !== 'review') return;
    // 闭包快照：import reject 时恢复 review 数据（重导入会话已失效，但仍可
    // 「返回修改」重新扫描；不留死窗）
    const review = phase;
    // 分类提交前 trim；空 → undefined（可选参数缺省语义，不传空串）
    const trimmedCategory = category.trim();
    setError(null);
    setPhase({ kind: 'importing' });
    try {
      const { imported, failures } = await ipc.resource.importGitRepoSkills(
        review.importId,
        trimmedCategory === '' ? undefined : trimmedCategory,
      );
      // 全成功 → 横幅 + 自动关（弹窗内直写 store，与 McpJsonPasteDialog 同模式）。
      // electron 端空清单不走此返回（scan 阶段已拒），failures 空即 imported ≥ 1。
      if (failures.length === 0) {
        useResourceStore.setState({ installNotice: `导入成功 ${imported.length} 条技能` });
        onSuccess();
        onClose();
        return;
      }
      setPhase({ kind: 'done', ok: imported.length, failures });
      if (imported.length > 0) onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPhase(review);
    }
  };

  return (
    // 容器 ariaLabel 与标题区分（避免与 skill 页其它弹窗 getByRole 撞名）
    <Dialog open onClose={onClose} title="从 Git 仓库导入" ariaLabel="从 Git 仓库导入技能" width={560}>
      <div className="flex flex-col gap-3">
        {phase.kind === 'input' && (
          <>
            <Input
              label="仓库地址"
              placeholder="https://github.com/obra/superpowers"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
            {urlInvalid && (
              <div className="text-xs text-status-warning">
                仅支持 GitHub / GitLab 仓库地址（https:// 开头，如 https://github.com/user/repo）
              </div>
            )}
            {error && <div role="alert" className="text-sm text-status-error break-all">{error}</div>}
            <div className="flex gap-2 justify-end">
              <Button variant="ghost" type="button" onClick={onClose}>取消</Button>
              <Button
                type="button"
                disabled={!REPO_URL_RE.test(url.trim()) || scanning}
                onClick={() => void handleScan()}
              >
                {scanning ? '扫描中…（大仓库可能需要几分钟）' : '扫描'}
              </Button>
            </div>
          </>
        )}

        {phase.kind === 'review' && (
          <>
            {error && <div role="alert" className="text-sm text-status-error break-all">{error}</div>}
            <div className="text-sm text-secondary">待导入 {phase.skills.length} 条：</div>
            <ul className="max-h-52 overflow-y-auto flex flex-col gap-1">
              {phase.skills.map((s) => (
                <li key={s.slug} className="bg-surface-2 rounded-md px-2.5 py-1.5 flex flex-col gap-0.5">
                  <span className="flex items-center gap-2">
                    <span className="text-xs font-medium text-primary">{s.name}</span>
                    <code className="text-xs text-tertiary">{s.slug}</code>
                  </span>
                  {s.description && <span className="text-xs text-tertiary truncate">{s.description}</span>}
                </li>
              ))}
            </ul>
            {/* 分类（可选）：默认 = 仓库名（预览 C13，紧跟待导入列表）；候选复用
                同名预检那次 list。importing / done 阶段不渲染本字段（整个 review
                分支已卸载）。 */}
            <div className="flex flex-col gap-1">
              <label htmlFor="git-import-category" className="text-sm text-secondary">
                分类（可选）
              </label>
              <SkillCategoryField
                id="git-import-category"
                value={category}
                onChange={setCategory}
                candidates={candidates}
                placeholder="选择已有分类，或输入新分类"
                hideHint
                allowClear
                onClear={() => setCategory('')}
              />
            </div>
            <p className="text-xs text-tertiary">
              默认取仓库名。包内技能都归入这个分类，已安装且未变化的不重装
            </p>
            {phase.conflicts.length > 0 && (
              <div className="text-xs text-status-warning">
                将覆盖 {phase.conflicts.length} 个同名技能：{phase.conflicts.join('、')}
              </div>
            )}
            <div className="flex gap-2 justify-end">
              <Button variant="ghost" type="button" onClick={() => { setError(null); setPhase({ kind: 'input' }); }}>
                返回修改
              </Button>
              <Button type="button" onClick={() => void handleImport()}>确认导入 {phase.skills.length} 条</Button>
            </div>
          </>
        )}

        {phase.kind === 'importing' && <div className="text-sm text-tertiary py-4 text-center">导入中…</div>}

        {phase.kind === 'done' && (
          <>
            <div className="text-sm text-status-success">成功 {phase.ok} 条</div>
            <div className="flex flex-col gap-1">
              <div className="text-sm text-status-error">失败 {phase.failures.length} 条：</div>
              {phase.failures.map((f) => (
                <div key={f.slug} className="text-xs text-status-error break-all">{f.slug}：{f.reason}</div>
              ))}
            </div>
            <div className="flex gap-2 justify-end">
              <Button type="button" onClick={onClose}>关闭</Button>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}
