// renderer/src/components/oauth/McpOAuthSettings.tsx
//
// MCP OAuth 编辑面自保存面板（挂在认证区块「高级：OAuth 设置」折叠里）：
// 自己读（挂载时 getMcpClientConfig + getMcpOAuthDefaults）、自己存（保存按钮直调
// setMcpClientConfig），不随宿主表单的保存走。镜像校验（Task 1）不过时错误留在
// 字段下、不发 IPC；主进程拒绝时整块错误经 OAuthErrorBlock 显示；保存成功用返回
// 视图回填草稿（hasClientSecret 刷新、清除标记与本次 Secret 输入复位）。
// 保存行照 PluginConfigSection 的既有模式（主按钮 + 「已保存」绿字）。
import { useEffect, useId, useState } from 'react';
import { ipc } from '../../ipc/client';
import { ipcErrorMessage } from '../../lib/ipc-error';
import {
  draftFromView,
  draftToInput,
  validateMcpOAuthDraft,
  type McpOAuthDraft,
  type McpOAuthDraftErrors,
} from '../../lib/mcp-oauth-draft';
import type { McpOAuthClientConfigView } from '../../ipc/types';
import { Button } from '../ui/Button';
import { Spinner } from '../ui/Spinner';
import { McpOAuthFieldSet } from './McpOAuthFieldSet';
import { OAuthErrorBlock } from './OAuthErrorBlock';

export interface McpOAuthSettingsProps {
  mcpName: string;
  /** 保存成功后通知宿主（带最新视图，宿主可据此刷新注册态提示等）；不传则只更新本面板 */
  onSaved?: (view: McpOAuthClientConfigView) => void;
}

export function McpOAuthSettings({ mcpName, onSaved }: McpOAuthSettingsProps): JSX.Element {
  // 同屏可能挂多个面板（不同 MCP），字段 id 用 useId 前缀避免 label htmlFor 冲突
  const idPrefix = useId();
  const [draft, setDraft] = useState<McpOAuthDraft | null>(null);
  const [defaultCallbackUri, setDefaultCallbackUri] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<McpOAuthDraftErrors>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);

  // 挂载读取（mcpName 变化时重读）：读取失败只显示错误块，不渲染字段
  useEffect(() => {
    let alive = true;
    setLoadError(null);
    setDraft(null);
    Promise.all([ipc.oauth.getMcpClientConfig(mcpName), ipc.oauth.getMcpOAuthDefaults()])
      .then(([view, defaults]) => {
        if (!alive) return;
        setDraft(draftFromView(view));
        setDefaultCallbackUri(defaults.defaultCallbackUri);
      })
      .catch((err: unknown) => {
        if (alive) setLoadError(ipcErrorMessage(err));
      });
    return () => {
      alive = false;
    };
  }, [mcpName]);

  // 草稿变动：saved 与 saveError 复位；改哪个字段就清哪个字段的校验错误
  // （secretInput 的变化对应 clientSecret 键；其余键保留到下次保存时重算）
  const patchDraft = (next: McpOAuthDraft): void => {
    if (draft === null) return; // 仅字段组渲染后可达（draft 就位才挂 onChange），卫语句兼作类型窄化
    setDraft(next);
    setSaved(false);
    setSaveError(null);
    setFieldErrors((prev) => {
      if (Object.keys(prev).length === 0) return prev;
      const nextErrors: McpOAuthDraftErrors = { ...prev };
      if (next.clientId !== draft.clientId) delete nextErrors.clientId;
      if (next.scope !== draft.scope) delete nextErrors.scope;
      if (next.redirectUri !== draft.redirectUri) delete nextErrors.redirectUri;
      if (next.authServerMetadataUrl !== draft.authServerMetadataUrl) delete nextErrors.authServerMetadataUrl;
      if (next.secretInput !== draft.secretInput) delete nextErrors.clientSecret;
      return nextErrors;
    });
  };

  const save = async (): Promise<void> => {
    if (draft === null || saving) return;
    // 保存尝试开始即复位上一次结果标记（照 PluginConfigSection.save）：错误与「已保存」
    // 互斥——不改草稿连续保存时，前一次的「已保存」/ 错误块都不代表本次结果
    setSaved(false);
    setSaveError(null);
    // 镜像校验先行：有错落在字段下、不调 IPC（渲染端放过 ⇒ 主进程必过的口径镜像）
    const errors = validateMcpOAuthDraft(draft);
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }
    setFieldErrors({});
    setSaving(true);
    try {
      const view = await ipc.oauth.setMcpClientConfig(mcpName, draftToInput(draft));
      setDraft(draftFromView(view));
      setSaved(true);
      onSaved?.(view);
    } catch (err) {
      setSaveError(ipcErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  if (loadError !== null) {
    return <OAuthErrorBlock message={loadError} />;
  }
  // 读取中：小号装载指示（字段组在默认地址就位前会显示「读取中…」，这里给面板级反馈）
  if (draft === null) {
    return <Spinner size={16} label="OAuth 设置读取中" />;
  }

  return (
    <div className="flex flex-col gap-2">
      <McpOAuthFieldSet
        draft={draft}
        onChange={patchDraft}
        defaultCallbackUri={defaultCallbackUri}
        errors={fieldErrors}
        idPrefix={idPrefix}
      />
      {saveError !== null && <OAuthErrorBlock message={saveError} />}
      <div className="flex items-center gap-3">
        <Button type="button" variant="primary" size="sm" disabled={saving} onClick={() => void save()}>
          {saving ? '保存中…' : '保存设置'}
        </Button>
        {saved && <span className="text-xs text-status-success">已保存</span>}
      </div>
    </div>
  );
}
