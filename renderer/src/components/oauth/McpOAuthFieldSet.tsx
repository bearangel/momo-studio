// renderer/src/components/oauth/McpOAuthFieldSet.tsx
//
// MCP OAuth 受控字段组（预览 mcp-oauth-settings.html §1 暗黑「认证方式 = OAuth」的
// OAuth 组与「更多设置展开」格）：编辑面自保存面板与新建表单共用的同一块字段 UI。
// 纯受控组件——只经 onChange 回传草稿，没有保存按钮、不调 IPC。
// Secret 三态照 PluginSettings 的敏感字段模式（configured / willClear / 输入），
// 「更多设置」受控折叠照 ManualAgentStep 的 <details> 写法（preventDefault + 翻 state）。
// 标签自绘 13px（Input 的 label prop 是 14px，不用）——生效回调地址显示
// effectiveCallbackUri 的返回值（覆盖值归一、非法退默认），不自己解析。
import { useEffect, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { effectiveCallbackUri, type McpOAuthDraft, type McpOAuthDraftErrors } from '../../lib/mcp-oauth-draft';
import { cn } from '../../lib/cn';
import { Button } from '../ui/Button';
import { CopyButton } from '../ui/CopyButton';
import { Input } from '../ui/Input';

export interface McpOAuthFieldSetProps {
  draft: McpOAuthDraft;
  onChange: (next: McpOAuthDraft) => void;
  /** 默认回调地址（oauth:getMcpOAuthDefaults）；空串 = 读取中——仅当草稿也没有合法覆盖值时
   *  回显「读取中…」（生效地址已由覆盖值确定时照常显示并给复制按钮） */
  defaultCallbackUri: string;
  /** 逐字段错误（Task 1 镜像校验或主进程拆分），落在对应字段下方 */
  errors?: McpOAuthDraftErrors;
  /** 字段 id 前缀——编辑面与新建表单同屏时避免 label htmlFor 冲突 */
  idPrefix: string;
  disabled?: boolean;
  /** 底部提示行（新建表单用）；编辑面不传 */
  footerHint?: ReactNode;
}

/** 字段外壳：13px 标签 + 控件 + 提示行 / 字段错误行（预览 .field：纵向 gap 4px） */
function FieldShell({ id, label, error, hint, children }: {
  id: string;
  label: string;
  error?: string;
  /** 字段非空时的提示行（预览「更多设置展开」格的 .hint；为空时占位承载同一信息，不渲染） */
  hint?: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-[13px] text-secondary">
        {label}
      </label>
      {children}
      {hint && <p className="text-xs text-tertiary">{hint}</p>}
      {error && (
        <p role="alert" className="text-xs text-status-error">
          {error}
        </p>
      )}
    </div>
  );
}

export function McpOAuthFieldSet(props: McpOAuthFieldSetProps): JSX.Element {
  const { draft, onChange, defaultCallbackUri, errors, idPrefix, disabled = false, footerHint } = props;
  // 「更多设置」展开态是组件内部 state；高级字段错误**出现**时自动展开——
  // 按布尔跃迁触发而非 errors 对象引用：父层按 draft 重算 errors 时每次都是新对象，
  // 按引用会在用户收起后被任意一次重渲染再次拉开（同一错误持续期间收起即保持）
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const advancedFieldErrored =
    errors?.scope !== undefined ||
    errors?.redirectUri !== undefined ||
    errors?.authServerMetadataUrl !== undefined;

  useEffect(() => {
    if (advancedFieldErrored) setAdvancedOpen(true);
  }, [advancedFieldErrored]);

  const patch = (part: Partial<McpOAuthDraft>): void => {
    onChange({ ...draft, ...part });
  };

  // 生效回调地址；「读取中」只看生效值是否为空——用户填了合法覆盖值时生效地址完全
  // 确定（默认值读失败也不影响），此时照常显示并给复制按钮（终审修复 2026-12-02）
  const callbackUri = effectiveCallbackUri(draft, defaultCallbackUri);
  const loading = callbackUri === '';
  const errorInputClass = 'border-status-error';
  // 回调地址覆盖的「留空 = 用默认地址 …」：读取中（默认值空串）省略后半句——占位与提示行共用同一句
  const redirectUriDefaultHint =
    defaultCallbackUri === '' ? '留空 = 用默认地址' : `留空 = 用默认地址 ${defaultCallbackUri}`;
  // 提示行只在字段非空时渲染（为空时占位已承载同一信息，预览「更多设置展开」格同构）
  const redirectUriHint = draft.redirectUri !== '' ? redirectUriDefaultHint : undefined;
  const metadataUrlHint =
    draft.authServerMetadataUrl !== ''
      ? '留空 = 自动发现；服务端不发布资源元数据、或发布位置猜不到时手填'
      : undefined;
  const secretPlaceholder = draft.clearSecret
    ? '将清除（已设置的值）'
    : draft.hasClientSecret
      ? '已设置 · 输入以更换'
      : '公共客户端留空';

  return (
    <div className="flex flex-col gap-2 rounded-md border border-subtle bg-surface-1 px-3 py-2">
      {/* 回调地址行（预览 .cb-row / .cb-line / .code）：显示生效地址，不做输入 */}
      <div className="flex flex-col gap-1">
        <div className="text-xs text-tertiary">预注册客户端时，请让管理员登记这个回调地址：</div>
        <div className="flex items-center gap-1.5">
          <code className="min-w-0 flex-1 truncate rounded border border-subtle bg-surface-2 px-2 py-1 font-mono text-xs text-secondary">
            {loading ? '读取中…' : callbackUri}
          </code>
          {!loading && <CopyButton text={callbackUri} />}
        </div>
      </div>

      <FieldShell id={`${idPrefix}-clientId`} label="Client ID" error={errors?.clientId}>
        <Input
          id={`${idPrefix}-clientId`}
          value={draft.clientId}
          placeholder="留空 = 自动注册"
          disabled={disabled}
          className={cn('font-mono', errors?.clientId && errorInputClass)}
          onChange={(e) => patch({ clientId: e.target.value })}
        />
      </FieldShell>

      {/* Client Secret 三态（照 PluginSettings 敏感字段）：未设置 / 已设置（可清除）/ 将清除（输入框锁定） */}
      <FieldShell id={`${idPrefix}-secret`} label="Client Secret" error={errors?.clientSecret}>
        <div className="flex items-center gap-1.5">
          {/* Input 原子件把 className 落在 <input> 上、外面还包一层 flex-col wrapper——
              行内撑满须包 wrapper（flex-1 的 flex 项是 wrapper 而非 input），照 PluginSettings 惯例 */}
          <div className="min-w-0 flex-1">
            <Input
              id={`${idPrefix}-secret`}
              type="password"
              autoComplete="off"
              value={draft.clearSecret ? '' : draft.secretInput}
              disabled={disabled || draft.clearSecret}
              placeholder={secretPlaceholder}
              onChange={(e) => patch({ secretInput: e.target.value })}
              className={cn('w-full font-mono', errors?.clientSecret && errorInputClass)}
            />
          </div>
          {draft.hasClientSecret && (
            <Button
              variant="secondary"
              size="sm"
              disabled={disabled}
              onClick={() => patch(draft.clearSecret ? { clearSecret: false } : { clearSecret: true, secretInput: '' })}
            >
              {draft.clearSecret ? '撤销清除' : '清除'}
            </Button>
          )}
        </div>
      </FieldShell>

      {/* 「更多设置」（预览 .adv：分隔线 + chevron + 12px 小标题；展开体左缩进 22px） */}
      <details className="mt-1 border-t border-subtle pt-2" open={advancedOpen}>
        <summary
          className="flex cursor-default select-none items-center gap-1.5 text-xs text-secondary [&::-webkit-details-marker]:hidden"
          onClick={(e) => {
            e.preventDefault();
            setAdvancedOpen((v) => !v);
          }}
        >
          {advancedOpen ? (
            <ChevronDown size={14} strokeWidth={1.75} aria-hidden className="shrink-0 text-tertiary" />
          ) : (
            <ChevronRight size={14} strokeWidth={1.75} aria-hidden className="shrink-0 text-tertiary" />
          )}
          <span>{advancedOpen ? '更多设置' : '更多设置（Scope / 回调地址覆盖 / 授权服务器元数据地址）'}</span>
        </summary>
        {advancedOpen && (
          <div className="flex flex-col gap-2 pl-[22px] pt-2">
            <FieldShell id={`${idPrefix}-scope`} label="Scope" error={errors?.scope}>
              <Input
                id={`${idPrefix}-scope`}
                value={draft.scope}
                placeholder="留空 = 用服务端声明的范围"
                disabled={disabled}
                className={errors?.scope ? errorInputClass : undefined}
                onChange={(e) => patch({ scope: e.target.value })}
              />
            </FieldShell>
            <FieldShell id={`${idPrefix}-redirectUri`} label="回调地址覆盖" error={errors?.redirectUri} hint={redirectUriHint}>
              <Input
                id={`${idPrefix}-redirectUri`}
                value={draft.redirectUri}
                placeholder={redirectUriDefaultHint}
                disabled={disabled}
                className={cn('font-mono', errors?.redirectUri && errorInputClass)}
                onChange={(e) => patch({ redirectUri: e.target.value })}
              />
            </FieldShell>
            <FieldShell id={`${idPrefix}-metadataUrl`} label="授权服务器元数据地址" error={errors?.authServerMetadataUrl} hint={metadataUrlHint}>
              <Input
                id={`${idPrefix}-metadataUrl`}
                value={draft.authServerMetadataUrl}
                placeholder="留空 = 自动发现"
                disabled={disabled}
                className={cn('font-mono', errors?.authServerMetadataUrl && errorInputClass)}
                onChange={(e) => patch({ authServerMetadataUrl: e.target.value })}
              />
            </FieldShell>
          </div>
        )}
      </details>

      {footerHint && <div className="text-xs text-tertiary">{footerHint}</div>}
    </div>
  );
}
