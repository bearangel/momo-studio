// renderer/src/components/agent/UploadSkillDialog.tsx
// v1.6 Task 14：本地 .zip 包上传自定义 Skill 弹窗。
//
// 流程：
//   1. 用户点 [选择文件...] → <input type="file" accept=".zip"> 弹原生选择器
//   2. 选中后：回显文件名；读 ArrayBuffer（FileReader）
//   3. 点 [上传] → ipc.resource.uploadSkill(buffer, file.name, category?)
//      后端返回 UploadedSkill[]，前端显示成功提示
//   4. 成功 → onSuccess() 通知父组件刷新列表（弹窗保留显示成功消息，手动关闭）
//   5. 失败（zip 缺 SKILL.md / 多根目录 / 解压失败）→ 红字错误，弹窗保持打开
//
// 简化版：无预检（previewZip），失败时由后端一次性抛错，前端展示。
//
// 约束：
//   - 未选文件 → 上传按钮 disabled
//   - 上传中 → 选择文件 / 取消 / 上传 全部 disabled（防双击），Esc / 遮罩关闭同样锁死
//   - 中文界面 + 中文注释
//
// v2.1 P3：手写 modal 外壳 → Dialog 原子件；文件选择 input 保留原生
// （原生选择器语义 + aria-label 测试钩子），周边仅 token 化。
// 技能库界面优化 2026-12-04（C13）：文件选择下方加「分类（可选）」——整包归同一
// 分类，上传第三参随载荷上报（trim 后空 → undefined）；候选 = 挂载时拉一次
// 已装列表（本弹窗原本不拉列表；失败静默，不影响上传主路径）。上传锁定期分类
// 字段经 SkillCategoryField 的 disabled prop 随操作锁一并禁用（输入框不可输、
// 箭头 / 叉号 / 候选点击零副作用、下拉不渲染——不借 fieldset）。
// 任务 14b：分类可选清（allowClear + onClear），选了想改回「不分类」不用关弹窗重填。
import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { FolderOpen } from 'lucide-react';
import { ipc } from '../../ipc/client';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { categoryCandidates, SkillCategoryField } from '../resource-library/SkillCategoryField';

/**
 * 用 FileReader 把 File 读成 ArrayBuffer。
 * 不能用 file.arrayBuffer()——jsdom 24（单元测试环境）未实现该方法，
 * 会被误以为是"现代化重构"而 silently 破坏测试。FileReader 在浏览器和 jsdom 都可用。
 */
function readFileAsArrayBuffer(file: File): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file);
  });
}

/** 上传锁定期传给 Dialog 的关闭回调（Esc / 遮罩点击 no-op，对齐原手写外壳的 backdrop 守卫） */
const noop = (): void => undefined;

interface Props {
  onClose: () => void;
  /** 上传成功后调用（父组件据此刷新已安装 skill 列表） */
  onSuccess: () => void;
}

export function UploadSkillDialog({ onClose, onSuccess }: Props) {
  // 选中的 zip 文件（File 对象）。null=未选
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  // 分类（可选）：提交前 trim，空 → 不带分类（undefined）
  const [category, setCategory] = useState('');
  // 分类候选（挂载拉一次已装列表派生；失败静默——分类是可选字段）
  const [candidates, setCandidates] = useState<string[]>([]);
  // 隐藏的 input[type=file]，由 [选择文件...] 按钮触发 click
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    ipc.resource
      .list({ type: 'skill' })
      .then((items) => {
        if (!cancelled) setCandidates(categoryCandidates(items));
      })
      .catch(() => {
        // 候选拉取失败静默——不影响上传主路径
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handlePick = (): void => {
    inputRef.current?.click();
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>): void => {
    const picked = e.target.files?.[0];
    if (!picked) return;
    setFile(picked);
    // 重新选文件时清掉上一次的成功 / 错误信息
    setError(null);
    setSuccessMsg(null);
  };

  const handleUpload = async (): Promise<void> => {
    if (!file || uploading) return;
    setUploading(true);
    setError(null);
    setSuccessMsg(null);
    try {
      // readFileAsArrayBuffer 拿到 ArrayBuffer；preload 层转 Uint8Array，
      // 再经 ipcRenderer.invoke 序列化传给主进程 resource:uploadSkill handler。
      // v1.6.2 起后端返回 UploadedSkill[]（支持扁平 / 包裹 / 多 skill 批量三种 zip 结构）。
      // 分类第三参：trim 后空 → undefined（可选参数缺省语义，不传空串）。
      const buffer = await readFileAsArrayBuffer(file);
      const trimmedCategory = category.trim();
      const skills = await ipc.resource.uploadSkill(
        buffer,
        file.name,
        trimmedCategory === '' ? undefined : trimmedCategory,
      );
      // 成功提示：1 个显示 skill 名 + 描述；多个显示数量 + slug 列表
      const msg =
        skills.length === 1
          ? `已安装：${skills[0]!.slug}（${skills[0]!.description}）`
          : `已安装 ${skills.length} 个 skill：${skills.map((s) => s.slug).join(', ')}`;
      setSuccessMsg(msg);
      // v1.6.3 修复：先触发父组件刷新，再关弹窗。之前立即 onClose 导致：
      // (a) 用户看不到 successMsg（dialog 已 unmount）
      // (b) 父组件刷新结果用户看不到（弹窗刚关，列表更新被忽略）
      onSuccess();
      // 不立即 onClose——保留成功消息让用户看到，用户手动点关闭/取消
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setUploading(false);
    }
  };

  // 操作锁：上传中时所有可交互元素 disabled，Dialog 的 Esc / 遮罩关闭同样锁死
  const lockAll = uploading;
  const canUpload = file !== null && !uploading;

  return (
    <Dialog open onClose={lockAll ? noop : onClose} title="上传自定义 Skill" width={448}>
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <label className="text-sm text-secondary">Skill 压缩包（.zip）</label>
          <div className="flex gap-2 items-center">
            <Button
              variant="secondary"
              type="button"
              onClick={handlePick}
              disabled={lockAll}
            >
              <FolderOpen size={14} strokeWidth={1.75} aria-hidden />
              选择文件...
            </Button>
            <span className="text-sm text-tertiary truncate flex-1">
              {file ? file.name : '未选择文件'}
            </span>
          </div>
          {/* 隐藏的文件选择 input。aria-label 让测试可定位 */}
          <input
            ref={inputRef}
            type="file"
            accept=".zip,application/zip"
            onChange={handleFileChange}
            className="hidden"
            aria-label="选择文件"
            disabled={lockAll}
          />
          {/* 说明行（技能包安装通道设计 §6.8）：归档里任意深度的 SKILL.md 都认——技能根 = SKILL.md 所在目录；
              「如」与路径示例之间的空格由 {' '} 给出（换行处的空白会被 JSX 吃掉） */}
          <p className="text-xs text-tertiary mt-1">
            以 SKILL.md 所在目录为技能根，放在仓库的任意子目录都可以（如{' '}
            <code>{'仓库/skills/<名字>/SKILL.md'}</code>）；一个包里有多个 SKILL.md 时批量安装。
          </p>
        </div>

        {/* 分类（可选）：整包归入同一分类；文案见设计附录 F R-F6。上传锁定期经 disabled prop
            随操作锁一并禁用（真实禁用：点击处理器零副作用、下拉不渲染）；说明行
            按定值合同贴在字段下方。 */}
        <div className="flex flex-col gap-1 min-w-0">
          <label htmlFor="upload-skill-category" className="text-sm text-secondary">
            分类（可选）
          </label>
          <SkillCategoryField
            id="upload-skill-category"
            value={category}
            onChange={setCategory}
            candidates={candidates}
            placeholder="选择已有分类，或输入新分类"
            hideHint
            disabled={lockAll}
            allowClear
            onClear={() => setCategory('')}
          />
        </div>
        <p className="text-xs text-tertiary">
          包内技能都归入这个分类，已安装且未变化的不重装
        </p>

        {successMsg && (
          <div className="text-status-success text-sm break-all">{successMsg}</div>
        )}
        {error && <div className="text-status-error text-sm break-all">{error}</div>}

        <div className="flex gap-2 justify-end mt-2">
          <Button variant="ghost" type="button" onClick={onClose} disabled={lockAll}>
            取消
          </Button>
          <Button type="button" onClick={handleUpload} disabled={!canUpload}>
            {uploading ? '上传中…' : '上传'}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
