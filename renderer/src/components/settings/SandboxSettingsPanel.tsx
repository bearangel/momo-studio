// renderer/src/components/settings/SandboxSettingsPanel.tsx
//
// v2.4 安全沙箱设置（spec §6.4）：沙箱模式 / 沙箱内网络出站 / 探测状态只读区。
// 状态与重探测走 ipc.sandbox（Task 7）；设置保存走 ipc.settings.updateGlobal。
// 2026-09-13 修订 B：网络出站三态收敛双态（永久允许（默认）/ 拒绝）——
// ask 信任卡机制已下线，垂直单选列表 + 行内说明保持既有形态。
// 2026-12-24（打开外部应用同意设计 §5.6）：新增「打开外部应用」组（单选 + 选「始终允许」
// 先二次确认；仅 macOS 可用）。
// 2026-12-27（沙箱权限模型 P1 / D2 / 预览已确认）：
//   - 「打开外部应用」单选改由权限用户规则驱动（存在 open_external allow 规则 = 始终允许），
//     读写走 permissions:setOpenExternalPolicy（旧 sandboxOpenExternalPolicy 不再参与授权）；
//   - 旧的「已允许的会话 / 已允许写入的位置」两块收成统一权限区：会话级授权（按会话标题分组、
//     混排外部应用与路径授权）、工作空间级授权（按空间名分组）、用户规则；每条撤销先二次确认；
//   - 挂载 / 窗口聚焦 / 卡片结算信号（settledSeq）/ 撤销后重拉 permissions:listGrants。
// 全语义 token；lucide ShieldCheck 图标由 SettingsNav 持有。
import { useEffect, useState } from 'react';
import { ipc } from '../../ipc/client';
import { useOpenExternalStore } from '../../stores/open-external.store';
import type {
  PermissionGrantView,
  PermissionGrantsListing,
  PermissionRuleView,
  SandboxInfo,
  SandboxMode,
  NetworkPolicy,
  SandboxWritePolicy,
} from '../../ipc/types';
import { Button } from '../ui/Button';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import {
  permissionGrantDisplay,
  permissionRevokePhrase,
  permissionRuleDisplay,
} from '../../lib/permission-display';

const NETWORK_POLICY_OPTIONS: readonly { value: NetworkPolicy; label: string; hint: string }[] = [
  { value: 'allow', label: '允许联网（默认）', hint: 'Agent 执行命令时可正常访问网络' },
  { value: 'deny', label: '禁止联网', hint: '命令一律不能访问网络；与 AI 模型的对话不受影响' },
];

const EMPTY_LISTING: PermissionGrantsListing = { sessions: [], workspaces: [], rules: [] };

// D3 防御归一：空 grants 的会话 / 工作空间组永远不进状态（历史空行或旧主进程返回空组时
// 界面仍只显示空态文案，不出现孤零零的组标题）；规则原样保留。
function normalizeListing(listing: PermissionGrantsListing): PermissionGrantsListing {
  return {
    ...listing,
    sessions: listing.sessions.filter((group) => group.grants.length > 0),
    workspaces: listing.workspaces.filter((group) => group.grants.length > 0),
  };
}

type PendingRevoke =
  | {
      kind: 'grant';
      scope: 'session' | 'workspace';
      key: string;
      groupName: string;
      grant: PermissionGrantView;
    }
  | { kind: 'rule'; rule: PermissionRuleView };

function isOpenExternalAllowRule(rule: PermissionRuleView): boolean {
  return rule.type === 'open_external' && rule.effect === 'allow';
}

function revokeDialogContent(pending: PendingRevoke): { title: string; message: string } {
  if (pending.kind === 'grant') {
    const phrase = permissionRevokePhrase(pending.grant.kind, pending.grant.display);
    if (pending.scope === 'session') {
      return {
        title: '撤销会话授权？',
        message: `确定撤销会话「${pending.groupName}」${phrase}？撤销后再次请求将重新询问。`,
      };
    }
    return {
      title: '撤销工作空间授权？',
      message: `确定撤销工作空间「${pending.groupName}」${phrase}？撤销后再次请求将重新询问。`,
    };
  }
  const summary = pending.rule.summary ?? pending.rule.type;
  return {
    title: '撤销用户规则？',
    message: `确定撤销用户规则「${summary}」？撤销后该规则不再生效，后续请求将按剩余规则与默认策略判断。`,
  };
}

function GrantEntry({
  typeLabel,
  value,
  mono,
  onRevoke,
  testId,
}: {
  typeLabel: string;
  value: string;
  mono: boolean;
  onRevoke: () => void;
  testId: string;
}) {
  return (
    <div className="flex items-start gap-2 border-b border-subtle px-2.5 py-2 last:border-b-0">
      <div className="min-w-0 flex-1 break-words">
        <div className="text-[11px] text-tertiary">{typeLabel}</div>
        <div
          className={
            mono
              ? 'break-all font-mono text-[11px] leading-[1.6] text-primary'
              : 'text-[13px] leading-[1.6] text-primary'
          }
        >
          {value}
        </div>
      </div>
      <Button
        variant="danger-outline"
        size="sm"
        className="h-6 shrink-0 px-[9px] text-[11.5px]"
        data-testid={testId}
        onClick={onRevoke}
      >
        撤销
      </Button>
    </div>
  );
}

function GrantGroup({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="overflow-hidden rounded-md border border-subtle bg-surface-1">
      <div className="break-words border-b border-subtle px-2.5 py-2 text-[13px] font-semibold text-primary">
        {title}
      </div>
      {children}
    </div>
  );
}

export function SandboxSettingsPanel() {
  const [info, setInfo] = useState<SandboxInfo | null>(null);
  const [busy, setBusy] = useState(false);
  // 统一权限视图（2026-12-27）：会话 / 工作空间授权 + 用户规则；挂载 / 聚焦 / 结算 / 撤销后重拉
  const [grantListing, setGrantListing] = useState<PermissionGrantsListing | null>(null);
  // 撤销授权二次确认项（会话 / 工作空间 grant 与用户规则各按文案）
  const [pendingRevoke, setPendingRevoke] = useState<PendingRevoke | null>(null);
  // 全盘可写待确认（2026-11-05 spec §5.7）：开启是放大写域的危险操作——先弹确认
  const [confirmFullDisk, setConfirmFullDisk] = useState(false);
  // 始终允许外部应用待确认（2026-12-24 设计 §5.6）：等于允许在沙箱外运行程序——先弹确认
  const [confirmOpenExternal, setConfirmOpenExternal] = useState(false);
  // 结算信号（终审修复波 I2）：卡片结算（本窗答复成功 / 收到主进程撤回）递增 → 重拉
  const settledSeq = useOpenExternalStore((s) => s.settledSeq);

  const refreshGrants = (): void => {
    void ipc.permissions
      .listGrants()
      .then((listing) => setGrantListing(normalizeListing(listing)))
      .catch(() => {});
  };

  useEffect(() => {
    const reload = (): void => {
      void ipc.sandbox.getState().then(setInfo).catch(() => {});
      void ipc.permissions
        .listGrants()
        .then((listing) => setGrantListing(normalizeListing(listing)))
        .catch(() => {});
    };
    reload();
    // 2026-12-24 设计 §5.6 / 2026-12-27：卡片结算会改全局策略与会话授权——订阅结算信号
    // （settledSeq 进依赖，卡片结算后自动重拉，不依赖窗口焦点；终审修复波 I2），
    // 另保留窗口重新获得焦点时的重拉
    const onFocus = (): void => {
      reload();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [settledSeq]);

  // 乐观更新：本地先改 UI，保存 fire-and-forget（与全局设置单一真相源弱一致）
  const save = (patch: {
    sandboxMode?: SandboxMode;
    sandboxNetworkPolicy?: NetworkPolicy;
    sandboxWritePolicy?: SandboxWritePolicy;
  }): void => {
    if (!info) return;
    setInfo({
      ...info,
      settings: {
        mode: patch.sandboxMode ?? info.settings.mode,
        networkPolicy: patch.sandboxNetworkPolicy ?? info.settings.networkPolicy,
        writePolicy: patch.sandboxWritePolicy ?? info.settings.writePolicy,
        openExternalPolicy: info.settings.openExternalPolicy,
      },
    });
    // IPC 拒绝不冒泡 unhandled rejection（乐观 UI 弱一致，下次拉取自然校正）
    void ipc.settings.updateGlobal(patch).catch(() => {});
  };

  // 「打开外部应用」策略写新权限用户规则（携带 Task 5 裁定）：request = 删全部 open_external
  // allow 规则；always = 追加一条去重规则。乐观改本地规则 → 调用 IPC → 无论成败重拉列表校正。
  const applyOpenExternalPolicy = (policy: 'request' | 'always'): void => {
    setGrantListing((prev) => {
      const base = prev ?? EMPTY_LISTING;
      if (policy === 'always') {
        if (base.rules.some(isOpenExternalAllowRule)) return base;
        return {
          ...base,
          rules: [
            ...base.rules,
            {
              id: 'optimistic-open-external',
              type: 'open_external',
              effect: 'allow',
              summary: '打开外部应用',
            },
          ],
        };
      }
      return { ...base, rules: base.rules.filter((rule) => !isOpenExternalAllowRule(rule)) };
    });
    void ipc.permissions
      .setOpenExternalPolicy({ policy })
      .then(refreshGrants)
      .catch(refreshGrants);
  };

  const removeGrantOptimistic = (
    scope: 'session' | 'workspace',
    key: string,
    grantId: string,
  ): void => {
    setGrantListing((prev) => {
      if (!prev) return prev;
      if (scope === 'session') {
        const sessions = prev.sessions
          .map((group) =>
            group.sessionId === key
              ? { ...group, grants: group.grants.filter((g) => g.id !== grantId) }
              : group,
          )
          .filter((group) => group.grants.length > 0);
        return { ...prev, sessions };
      }
      const workspaces = prev.workspaces
        .map((group) =>
          group.workspaceId === key
            ? { ...group, grants: group.grants.filter((g) => g.id !== grantId) }
            : group,
        )
        .filter((group) => group.grants.length > 0);
      return { ...prev, workspaces };
    });
  };

  const removeRuleOptimistic = (rule: PermissionRuleView): void => {
    setGrantListing((prev) => {
      if (!prev) return prev;
      const rules = prev.rules.filter((r) =>
        rule.id !== undefined ? r.id !== rule.id : r !== rule,
      );
      return { ...prev, rules };
    });
  };

  // 撤销确认后的执行：本地乐观移除 + IPC；失败重拉校正真值
  const executeRevoke = (pending: PendingRevoke): void => {
    if (pending.kind === 'grant') {
      removeGrantOptimistic(pending.scope, pending.key, pending.grant.id);
      void ipc.permissions
        .revokeGrant({ scope: pending.scope, key: pending.key, grantId: pending.grant.id })
        .then(refreshGrants)
        .catch(refreshGrants);
      return;
    }
    const { rule } = pending;
    removeRuleOptimistic(rule);
    if (rule.id === undefined) {
      refreshGrants();
      return;
    }
    void ipc.permissions
      .revokeRule({ ruleId: rule.id })
      .then(refreshGrants)
      .catch(refreshGrants);
  };

  const reprobe = async (): Promise<void> => {
    setBusy(true);
    try {
      setInfo(await ipc.sandbox.reprobe());
    } finally {
      setBusy(false);
    }
  };

  if (!info) return <div className="p-4 text-secondary text-sm">加载中...</div>;

  const st = info.state;
  const isWin = st?.platform === 'win32';
  const isMac = st?.platform === 'darwin';
  const statusText =
    st === null
      ? '尚未检测'
      : st.available
        ? `已启用 · ${st.toolVersion ?? st.sandboxTool}`
        : st.platform === 'win32'
          ? 'Windows：无系统级防护'
          : `暂不可用：${st.unavailableReason ?? '未知'}`;
  const listing = grantListing ?? EMPTY_LISTING;
  // 渲染期再兜底过滤一次（正常路径已在 normalizeListing 归一）
  const sessionGroups = listing.sessions.filter((group) => group.grants.length > 0);
  const workspaceGroups = listing.workspaces.filter((group) => group.grants.length > 0);
  const openExternalAlways = listing.rules.some(isOpenExternalAllowRule);
  const revokeDialog = pendingRevoke !== null ? revokeDialogContent(pendingRevoke) : null;

  return (
    <section className="flex flex-col gap-6" aria-label="安全沙箱设置">
      <div>
        <h2 className="text-base text-primary mb-1">安全沙箱</h2>
        <p className="text-sm text-secondary">
          控制 Agent 在电脑上执行命令时的权限边界：能改哪些文件、能否联网。
        </p>
      </div>

      <fieldset className="flex flex-col gap-2">
        <legend className="text-sm font-medium text-primary">防护级别</legend>
        {(['strict', 'permissive'] as const).map((m) => (
          <label key={m} className="flex items-start gap-2 text-sm text-secondary">
            <input
              type="radio"
              name="sandbox-mode"
              checked={info.settings.mode === m}
              onChange={() => save({ sandboxMode: m })}
              className="mt-1"
            />
            <span>
              {m === 'strict'
                ? '严格（推荐）——电脑缺少防护组件时，Agent 的命令将直接拒绝执行，绝不在无防护状态下运行'
                : '宽松——缺少防护组件时命令照常运行（此时没有额外防护，会做记录标记）'}
            </span>
          </label>
        ))}
      </fieldset>

      <fieldset className="flex flex-col gap-2">
        <legend className="text-sm font-medium text-primary">联网权限</legend>
        {NETWORK_POLICY_OPTIONS.map((o) => (
          <label key={o.value} className="flex items-start gap-2 text-sm text-secondary">
            <input
              type="radio"
              name="sandbox-network-policy"
              checked={info.settings.networkPolicy === o.value}
              onChange={() => save({ sandboxNetworkPolicy: o.value })}
              className="mt-1"
              aria-label={o.label}
            />
            <span>
              {o.label}——{o.hint}
            </span>
          </label>
        ))}
        <p className="text-xs text-tertiary">只作用于 Agent 执行的命令，不影响应用本身的联网。</p>
      </fieldset>

      <fieldset className="flex flex-col gap-2">
        <legend className="text-sm font-medium text-primary">文件写入范围</legend>
        <label className="flex items-start gap-2 text-sm text-secondary">
          <input
            type="radio"
            name="sandbox-write-policy"
            checked={info.settings.writePolicy === 'confined'}
            onChange={() => save({ sandboxWritePolicy: 'confined' })}
            className="mt-1"
            aria-label="仅工作空间（推荐）"
          />
          <span>仅工作空间（推荐）——Agent 只能改动本项目文件夹里的文件；要写到其他位置时会先征求你的同意</span>
        </label>
        <label className="flex items-start gap-2 text-sm text-secondary">
          <input
            type="radio"
            name="sandbox-write-policy"
            checked={info.settings.writePolicy === 'full-disk'}
            onChange={() => setConfirmFullDisk(true)}
            className="mt-1"
            aria-label="整台电脑"
            disabled={isWin}
          />
          <span>
            整台电脑——Agent 可直接读写电脑上绝大多数位置（桌面、下载、文稿等），不再逐次询问；系统关键位置与密钥类敏感信息仍受保护
            {isWin ? '（Windows 上暂不生效）' : ''}
          </span>
        </label>
        <p className="text-xs text-tertiary">更改立即对所有会话生效；聊天附件与文件列表始终限于工作空间内。</p>
      </fieldset>

      <fieldset className="flex flex-col gap-2">
        <legend className="text-sm font-medium text-primary">打开外部应用</legend>
        <label className="flex items-start gap-2 text-sm text-secondary">
          <input
            type="radio"
            name="sandbox-open-external-policy"
            checked={!openExternalAlways}
            onChange={() => applyOpenExternalPolicy('request')}
            className="mt-1"
            aria-label="需要时询问（默认）"
            disabled={!isMac}
          />
          <span>需要时询问（默认）——agent 想打开应用、文件或网页时，先弹卡片征求你的同意</span>
        </label>
        <label className="flex items-start gap-2 text-sm text-secondary">
          <input
            type="radio"
            name="sandbox-open-external-policy"
            checked={openExternalAlways}
            onChange={() => setConfirmOpenExternal(true)}
            className="mt-1"
            aria-label="始终允许"
            disabled={!isMac}
          />
          <span>始终允许——不再询问；这等于允许 agent 在沙箱外运行程序</span>
        </label>
        <p className="text-xs text-tertiary">
          {isMac ? '只作用于 Agent 执行的命令。更改立即对所有会话生效。' : '仅 macOS 生效'}
        </p>
      </fieldset>

      <section className="flex flex-col gap-2">
        <h3 className="text-[13px] font-medium text-primary">会话级授权</h3>
        {sessionGroups.length === 0 ? (
          <p className="text-xs text-tertiary">暂无会话级授权</p>
        ) : (
          sessionGroups.map((group) => (
            <GrantGroup key={group.sessionId} title={group.title ?? group.sessionId}>
              {group.grants.map((grant) => {
                const display = permissionGrantDisplay(grant.kind, grant.display);
                return (
                  <GrantEntry
                    key={grant.id}
                    typeLabel={display.typeLabel}
                    value={display.value}
                    mono={display.mono}
                    testId={`grant-revoke-${grant.id}`}
                    onRevoke={() =>
                      setPendingRevoke({
                        kind: 'grant',
                        scope: 'session',
                        key: group.sessionId,
                        groupName: group.title ?? group.sessionId,
                        grant,
                      })
                    }
                  />
                );
              })}
            </GrantGroup>
          ))
        )}
        <p className="text-[11px] text-tertiary">撤销后，该会话再次请求时将重新询问。</p>
      </section>

      <section className="flex flex-col gap-2">
        <h3 className="text-[13px] font-medium text-primary">工作空间级授权</h3>
        {workspaceGroups.length === 0 ? (
          <p className="text-xs text-tertiary">暂无工作空间级授权</p>
        ) : (
          workspaceGroups.map((group) => {
            const groupName = group.name ?? group.workspaceId;
            return (
              <GrantGroup key={group.workspaceId} title={`工作空间 · ${groupName}`}>
                {group.grants.map((grant) => {
                  const display = permissionGrantDisplay(grant.kind, grant.display);
                  return (
                    <GrantEntry
                      key={grant.id}
                      typeLabel={display.typeLabel}
                      value={display.value}
                      mono={display.mono}
                      testId={`grant-revoke-${grant.id}`}
                      onRevoke={() =>
                        setPendingRevoke({
                          kind: 'grant',
                          scope: 'workspace',
                          key: group.workspaceId,
                          groupName,
                          grant,
                        })
                      }
                    />
                  );
                })}
              </GrantGroup>
            );
          })
        )}
      </section>

      <section className="flex flex-col gap-2">
        <h3 className="text-[13px] font-medium text-primary">用户规则</h3>
        {listing.rules.length === 0 ? (
          <p className="text-xs text-tertiary">暂无用户规则</p>
        ) : (
          <div className="overflow-hidden rounded-md border border-subtle bg-surface-1">
            {listing.rules.map((rule, index) => {
              const display = permissionRuleDisplay(rule);
              return (
                <GrantEntry
                  key={rule.id ?? `${rule.type}-${index}`}
                  typeLabel={display.typeLabel}
                  value={display.value}
                  mono={display.mono}
                  testId={`rule-revoke-${rule.id ?? index}`}
                  onRevoke={() => setPendingRevoke({ kind: 'rule', rule })}
                />
              );
            })}
          </div>
        )}
      </section>

      {revokeDialog !== null && (
        <ConfirmDialog
          compact
          title={revokeDialog.title}
          message={revokeDialog.message}
          confirmLabel="撤销授权"
          onConfirm={() => {
            if (pendingRevoke !== null) executeRevoke(pendingRevoke);
          }}
          onClose={() => setPendingRevoke(null)}
        />
      )}

      {confirmFullDisk && (
        <ConfirmDialog
          title="允许写入整台电脑？"
          message={'开启后，Agent 无需逐次确认，即可修改这台电脑上大部分位置的文件（包括桌面、下载、文稿等个人文件夹）。\n系统关键位置与 SSH 密钥、钥匙串等敏感信息仍受保护。'}
          confirmLabel="允许"
          onConfirm={() => save({ sandboxWritePolicy: 'full-disk' })}
          onClose={() => setConfirmFullDisk(false)}
        />
      )}

      {confirmOpenExternal && (
        <ConfirmDialog
          title="始终允许打开外部应用？"
          message={'开启后，agent 无需再询问，就可以让系统打开应用、文件和网页——这等于允许它在沙箱外运行程序。\n你随时可以在这里改回「需要时询问」。'}
          confirmLabel="允许"
          onConfirm={() => applyOpenExternalPolicy('always')}
          onClose={() => setConfirmOpenExternal(false)}
        />
      )}

      <div className="rounded-lg border border-subtle bg-surface-2 p-3 flex flex-col gap-2">
        <div className="text-sm">
          <span className="text-tertiary">当前状态：</span>
          <span className="font-mono text-xs text-secondary">{statusText}</span>
        </div>
        <Button onClick={() => void reprobe()} disabled={busy}>
          {busy ? '检测中...' : '重新检测'}
        </Button>
      </div>
    </section>
  );
}
