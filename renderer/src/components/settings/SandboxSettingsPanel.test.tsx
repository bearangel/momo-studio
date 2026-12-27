// renderer/src/components/settings/SandboxSettingsPanel.test.tsx
//
// SandboxSettingsPanel 行为测试（v2.4 Task 8，spec §6.4；2026-09-13 修订 B 双态化）：
//   - 挂载时通过 ipc.sandbox.getState 拉取并渲染探测状态区
//   - 状态区四种文案分支：可用（版本）/ win32（pwsh 无 OS 沙箱）/ 不可用（原因）/ 未探测
//   - 模式切换 → ipc.settings.updateGlobal({ sandboxMode }) + 乐观更新
//   - 网络双态单选（永久允许（默认）/ 拒绝）→ updateGlobal({ sandboxNetworkPolicy })
//     + 分态说明文案切换
//   - 重新探测 → ipc.sandbox.reprobe 被调 + 状态刷新 + busy 态禁用
//   - 工具链双态单选（v2.5 Task 7，spec §10）：deny 默认渲染；allow/deny 互切
//     → updateGlobal({ sandboxToolchainPolicy })
//   - 目录清单 textarea（v2.5 Task 7）：初值 join('\n')；显式「保存清单」按钮
//     （编辑不自动保存；trim + 去空行归一化回显）；「恢复默认」写回 DEFAULT 五项；
//     空输入边界；reprobe 刷新同步 + dirty 保护
// mock 形态照抄 ConversationSettings.test.tsx（window.api 桩 + ipc Proxy 透传）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { SandboxSettingsPanel } from './SandboxSettingsPanel';
import { useOpenExternalStore } from '../../stores/open-external.store';
import type { PermissionGrantsListing, SandboxInfo } from '../../ipc/types';

const getStateMock = vi.fn();
const reprobeMock = vi.fn();
const updateGlobalMock = vi.fn();
const listWriteGrantsMock = vi.fn();
const revokeWriteMock = vi.fn();
const listOpenGrantsMock = vi.fn();
const revokeOpenGrantMock = vi.fn();
const listGrantsMock = vi.fn();
const revokeGrantMock = vi.fn();
const revokeRuleMock = vi.fn();
const setOpenExternalPolicyMock = vi.fn();

// 桩 window.api（sandbox + permissions + settings 三个命名空间）
const mockApi = {
  sandbox: {
    getState: getStateMock,
    reprobe: reprobeMock,
    installBwrap: vi.fn(),
    dismissPrompt: vi.fn(),
    listWriteGrants: listWriteGrantsMock,
    revokeWrite: revokeWriteMock,
    listOpenGrants: listOpenGrantsMock,
    revokeOpenGrant: revokeOpenGrantMock,
  },
  permissions: {
    listGrants: listGrantsMock,
    revokeGrant: revokeGrantMock,
    revokeRule: revokeRuleMock,
    setOpenExternalPolicy: setOpenExternalPolicyMock,
  },
  settings: {
    getGlobal: vi.fn(),
    updateGlobal: updateGlobalMock,
  },
};
(globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;

// 空授权列表（permissions:listGrants 默认返回）
function makeListing(overrides?: Partial<PermissionGrantsListing>): PermissionGrantsListing {
  return { sessions: [], workspaces: [], rules: [], ...overrides };
}

// 预览同款授权夹具：会话混排外部应用 + 路径、工作空间两条、用户规则三条
function makePopulatedListing(): PermissionGrantsListing {
  return {
    sessions: [
      {
        sessionId: 's-1',
        title: '生成项目投标书与施工方案',
        grants: [
          { id: 'g-open-1', kind: 'open_external', display: '打开外部应用', createdAt: '2026-12-27T10:00:00.000Z' },
          {
            id: 'g-write-1',
            kind: 'file_write',
            display: '/Users/lin/Documents/客户交付/2026年第四季度/投标文件/最终版本',
            match: 'subtree',
            createdAt: '2026-12-27T10:01:00.000Z',
          },
        ],
      },
      {
        sessionId: 's-2',
        title: '整理下载目录与归档资料',
        grants: [
          {
            id: 'g-write-2',
            kind: 'file_write',
            display: '/Users/lin/Downloads/图纸与附件',
            match: 'subtree',
            createdAt: '2026-12-27T10:02:00.000Z',
          },
        ],
      },
    ],
    workspaces: [
      {
        workspaceId: 'w-1',
        name: '建筑投标项目',
        grants: [
          {
            id: 'g-ws-write',
            kind: 'file_write',
            display: '/Users/lin/Documents/客户交付',
            match: 'subtree',
            createdAt: '2026-12-27T10:03:00.000Z',
          },
          { id: 'g-ws-open', kind: 'open_external', display: '打开外部应用', createdAt: '2026-12-27T10:04:00.000Z' },
        ],
      },
    ],
    rules: [
      { id: 'r-1', type: 'file', effect: 'allow', summary: '写入 /Users/lin/.zshrc' },
      { id: 'r-2', type: 'file', effect: 'deny', summary: '写入 /Users/lin/Documents/私人财务' },
      { id: 'r-open', type: 'open_external', effect: 'allow', summary: '打开外部应用' },
    ],
  };
}

// 模块级默认桩（所有 describe 共享；各 describe 的 beforeEach 再按需覆写）
beforeEach(() => {
  getStateMock.mockReset();
  reprobeMock.mockReset();
  updateGlobalMock.mockReset();
  updateGlobalMock.mockReturnValue(new Promise(() => {}));
  listGrantsMock.mockReset();
  listGrantsMock.mockResolvedValue(makeListing());
  revokeGrantMock.mockReset();
  revokeGrantMock.mockResolvedValue(undefined);
  revokeRuleMock.mockReset();
  revokeRuleMock.mockResolvedValue(undefined);
  setOpenExternalPolicyMock.mockReset();
  setOpenExternalPolicyMock.mockResolvedValue(undefined);
});

// 构造完整 SandboxInfo（真实形状——Task 7 types.d.ts 契约，不用简化占位）
function makeInfo(overrides?: Partial<SandboxInfo>): SandboxInfo {
  return {
    state: {
      platform: 'linux',
      sandboxTool: 'bwrap',
      toolVersion: '0.8.0',
      available: true,
      unavailableReason: null,
      windowsShell: null,
      executionPolicy: null,
      probedAt: 1757500000000,
    },
    settings: { mode: 'strict', networkPolicy: 'allow', writePolicy: 'confined', openExternalPolicy: 'request' },
    installCommand: null,
    bwrapPromptDismissed: false,
    winPolicyPromptDismissed: false,
    netPromptDismissed: false,
    ...overrides,
  };
}

// macOS 探测态夹具（「打开外部应用」仅在 macOS 可用）
function makeMacInfo(overrides?: Partial<SandboxInfo>): SandboxInfo {
  return makeInfo({
    state: {
      platform: 'darwin',
      sandboxTool: 'seatbelt',
      toolVersion: '2600.0',
      available: true,
      unavailableReason: null,
      windowsShell: null,
      executionPolicy: null,
      probedAt: 1757500000000,
    },
    ...overrides,
  });
}

describe('SandboxSettingsPanel', () => {
  beforeEach(() => {
    getStateMock.mockReset();
    reprobeMock.mockReset();
    updateGlobalMock.mockReset();
    listWriteGrantsMock.mockReset();
    listWriteGrantsMock.mockResolvedValue([]);
    listOpenGrantsMock.mockReset();
    listOpenGrantsMock.mockResolvedValue([]);
    revokeOpenGrantMock.mockReset();
    revokeOpenGrantMock.mockResolvedValue(undefined);
    // 保存路径 fire-and-forget：默认挂起，验证乐观更新不等保存返回
    updateGlobalMock.mockReturnValue(new Promise(() => {}));
  });

  it('挂载时显示"加载中..."（getState 未返回）', () => {
    getStateMock.mockReturnValue(new Promise(() => {}));
    render(<SandboxSettingsPanel />);
    expect(screen.getByText('加载中...')).toBeInTheDocument();
  });

  it('挂载后调用 ipc.sandbox.getState 并渲染可用状态（版本号）', async () => {
    getStateMock.mockResolvedValue(makeInfo());
    render(<SandboxSettingsPanel />);
    await waitFor(() => {
      expect(screen.getByText('已启用 · 0.8.0')).toBeInTheDocument();
    });
    expect(getStateMock).toHaveBeenCalledTimes(1);
  });

  it('available 且 toolVersion 为 null 时回退显示 sandboxTool 名', async () => {
    getStateMock.mockResolvedValue(
      makeInfo({
        state: {
          platform: 'darwin',
          sandboxTool: 'seatbelt',
          toolVersion: null,
          available: true,
          unavailableReason: null,
          windowsShell: null,
          executionPolicy: null,
          probedAt: 1757500000000,
        },
      }),
    );
    render(<SandboxSettingsPanel />);
    await waitFor(() => {
      expect(screen.getByText('已启用 · seatbelt')).toBeInTheDocument();
    });
  });

  it('win32 不可用时显示 pwsh · 无 OS 沙箱（Windows）', async () => {
    getStateMock.mockResolvedValue(
      makeInfo({
        state: {
          platform: 'win32',
          sandboxTool: null,
          toolVersion: null,
          available: false,
          unavailableReason: null,
          windowsShell: 'pwsh',
          executionPolicy: 'Restricted',
          probedAt: 1757500000000,
        },
      }),
    );
    render(<SandboxSettingsPanel />);
    await waitFor(() => {
      expect(screen.getByText('Windows：无系统级防护')).toBeInTheDocument();
    });
  });

  it('Linux 不可用时显示不可用原因', async () => {
    getStateMock.mockResolvedValue(
      makeInfo({
        state: {
          platform: 'linux',
          sandboxTool: null,
          toolVersion: null,
          available: false,
          unavailableReason: 'bwrap 未安装',
          windowsShell: null,
          executionPolicy: null,
          probedAt: 1757500000000,
        },
      }),
    );
    render(<SandboxSettingsPanel />);
    await waitFor(() => {
      expect(screen.getByText('暂不可用：bwrap 未安装')).toBeInTheDocument();
    });
  });

  it('不可用且原因为 null 时兜底"未知"（错误路径）', async () => {
    getStateMock.mockResolvedValue(
      makeInfo({
        state: {
          platform: 'linux',
          sandboxTool: null,
          toolVersion: null,
          available: false,
          unavailableReason: null,
          windowsShell: null,
          executionPolicy: null,
          probedAt: 1757500000000,
        },
      }),
    );
    render(<SandboxSettingsPanel />);
    await waitFor(() => {
      expect(screen.getByText('暂不可用：未知')).toBeInTheDocument();
    });
  });

  it('state 为 null 时显示"未探测"（boot 早期）', async () => {
    getStateMock.mockResolvedValue(makeInfo({ state: null }));
    render(<SandboxSettingsPanel />);
    await waitFor(() => {
      expect(screen.getByText('尚未检测')).toBeInTheDocument();
    });
  });

  it('切换模式为 permissive → 调 updateGlobal({ sandboxMode }) 且乐观选中', async () => {
    getStateMock.mockResolvedValue(makeInfo());
    render(<SandboxSettingsPanel />);
    await waitFor(() => expect(screen.getByText('已启用 · 0.8.0')).toBeInTheDocument());

    const permissiveRadio = screen.getByRole('radio', { name: /宽松/ });
    expect(permissiveRadio).not.toBeChecked();
    fireEvent.click(permissiveRadio);

    await waitFor(() => {
      expect(updateGlobalMock).toHaveBeenCalledWith({ sandboxMode: 'permissive' });
    });
    // 乐观更新：updateGlobal 挂起（默认 mock）但 radio 已切换
    expect(permissiveRadio).toBeChecked();
    expect(screen.getByRole('radio', { name: /严格/ })).not.toBeChecked();
  });

  it('网络双态：默认选中「永久允许（默认）」+ 两项行内说明常驻', async () => {
    getStateMock.mockResolvedValue(makeInfo());
    render(<SandboxSettingsPanel />);
    await waitFor(() => expect(screen.getByText('已启用 · 0.8.0')).toBeInTheDocument());

    expect(screen.getByRole('radio', { name: '允许联网（默认）' })).toBeChecked();
    expect(screen.getByRole('radio', { name: '禁止联网' })).not.toBeChecked();
    expect(screen.getByText(/正常访问网络/)).toBeInTheDocument();
    expect(screen.getByText(/对话不受影响/)).toBeInTheDocument();
  });

  it('网络双态：deny 态点「永久允许（默认）」→ updateGlobal({ sandboxNetworkPolicy: allow }) + 乐观选中', async () => {
    getStateMock.mockResolvedValue(makeInfo({ settings: { mode: 'strict', networkPolicy: 'deny', writePolicy: 'confined', openExternalPolicy: 'request' } }));
    render(<SandboxSettingsPanel />);
    await waitFor(() => expect(screen.getByText('已启用 · 0.8.0')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('radio', { name: '允许联网（默认）' }));

    await waitFor(() => {
      expect(updateGlobalMock).toHaveBeenCalledWith({ sandboxNetworkPolicy: 'allow' });
    });
    expect(screen.getByRole('radio', { name: '允许联网（默认）' })).toBeChecked();
    expect(screen.getByRole('radio', { name: '禁止联网' })).not.toBeChecked();
  });

  it('网络双态：点「拒绝」→ updateGlobal({ sandboxNetworkPolicy: deny })', async () => {
    getStateMock.mockResolvedValue(makeInfo());
    render(<SandboxSettingsPanel />);
    await waitFor(() => expect(screen.getByText('已启用 · 0.8.0')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('radio', { name: '禁止联网' }));

    await waitFor(() => {
      expect(updateGlobalMock).toHaveBeenCalledWith({ sandboxNetworkPolicy: 'deny' });
    });
    expect(screen.getByRole('radio', { name: '禁止联网' })).toBeChecked();
  });

  it('网络三态：deny 态挂载 → 「拒绝」初始选中', async () => {
    getStateMock.mockResolvedValue(makeInfo({ settings: { mode: 'strict', networkPolicy: 'deny', writePolicy: 'confined', openExternalPolicy: 'request' } }));
    render(<SandboxSettingsPanel />);
    await waitFor(() => {
      expect(screen.getByRole('radio', { name: '禁止联网' })).toBeChecked();
    });
  });

  it('点击"重新探测" → 调 reprobe 并用返回值刷新状态区', async () => {
    getStateMock.mockResolvedValue(makeInfo());
    const refreshed = makeInfo({
      state: {
        platform: 'linux',
        sandboxTool: 'bwrap',
        toolVersion: '0.9.0',
        available: true,
        unavailableReason: null,
        windowsShell: null,
        executionPolicy: null,
        probedAt: 1757500001000,
      },
      settings: { mode: 'permissive', networkPolicy: 'allow', writePolicy: 'confined', openExternalPolicy: 'request' },
    });
    reprobeMock.mockResolvedValue(refreshed);
    render(<SandboxSettingsPanel />);
    await waitFor(() => expect(screen.getByText('已启用 · 0.8.0')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: '重新检测' }));

    await waitFor(() => {
      expect(screen.getByText('已启用 · 0.9.0')).toBeInTheDocument();
    });
    expect(reprobeMock).toHaveBeenCalledTimes(1);
    // 返回值里的 settings 同步刷新（模式/网络控件跟随）
    expect(screen.getByRole('radio', { name: /宽松/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: '允许联网（默认）' })).toBeChecked();
  });

  it('探测进行中按钮禁用并显示"探测中..."，完成后恢复', async () => {
    getStateMock.mockResolvedValue(makeInfo());
    let resolveReprobe: (v: SandboxInfo) => void = () => {};
    reprobeMock.mockReturnValue(
      new Promise<SandboxInfo>((res) => {
        resolveReprobe = res;
      }),
    );
    render(<SandboxSettingsPanel />);
    await waitFor(() => expect(screen.getByText('已启用 · 0.8.0')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: '重新检测' }));

    const busyButton = screen.getByRole('button', { name: '检测中...' });
    expect(busyButton).toBeDisabled();

    await act(async () => {
      resolveReprobe(makeInfo());
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '重新检测' })).toBeEnabled();
    });
  });
});

// —— 工具链目录写入双态 + 目录清单编辑（v2.5 沙箱工具链授权 Task 7，spec §10）——
// radio 走既有 save 乐观模式；清单为显式「保存清单」按钮（编辑/失焦不自动保存）；
// 「恢复默认」写回与 electron 端 toolchain-grant.ts DEFAULT_TOOLCHAIN_DIRS 对齐的五项。
describe('SandboxSettingsPanel：按范围分组的授权与用户规则（Phase 1 / D2）', () => {
  it('挂载拉取 permissions.listGrants，按预览顺序渲染旧四组 + 会话级/工作空间级/用户规则 + 当前状态', async () => {
    getStateMock.mockResolvedValue(makeMacInfo());
    listGrantsMock.mockResolvedValue(makePopulatedListing());
    render(<SandboxSettingsPanel />);
    await screen.findByText('生成项目投标书与施工方案');

    expect(listGrantsMock).toHaveBeenCalledTimes(1);
    // 旧设置四组保留；旧「已允许的会话 / 已允许写入的位置」独立块被统一授权区取代
    const legends = screen
      .getAllByRole('group')
      .map((g) => g.querySelector('legend')?.textContent)
      .filter((t): t is string => typeof t === 'string');
    for (const name of ['防护级别', '联网权限', '文件写入范围', '打开外部应用']) {
      expect(legends).toContain(name);
    }
    expect(screen.queryByRole('group', { name: '已允许的会话' })).toBeNull();
    expect(screen.queryByRole('group', { name: '已允许写入的位置' })).toBeNull();

    // 三个新区块按顺序出现：会话级授权 → 工作空间级授权 → 用户规则
    const headings = screen.getAllByRole('heading').map((h) => h.textContent);
    const sessionIdx = headings.indexOf('会话级授权');
    const workspaceIdx = headings.indexOf('工作空间级授权');
    const rulesIdx = headings.indexOf('用户规则');
    expect(sessionIdx).toBeGreaterThan(-1);
    expect(workspaceIdx).toBe(sessionIdx + 1);
    expect(rulesIdx).toBe(workspaceIdx + 1);
    // 当前状态仍在最后
    expect(screen.getByText('已启用 · 2600.0')).toBeInTheDocument();

    // 会话分组：以会话标题为组名，组内混排「打开外部应用」与路径授权
    const sessionTitle = screen.getByText('生成项目投标书与施工方案');
    const sessionGroup = sessionTitle.parentElement;
    if (!sessionGroup) throw new Error('缺少会话授权分组');
    expect(within(sessionGroup).getByText('打开外部应用')).toBeInTheDocument();
    expect(within(sessionGroup).getByText('允许打开应用、文件和网址')).toBeInTheDocument();
    expect(within(sessionGroup).getByText('文件写入')).toBeInTheDocument();
    const path = within(sessionGroup).getByText(
      '/Users/lin/Documents/客户交付/2026年第四季度/投标文件/最终版本',
    );
    expect(path).toHaveClass('font-mono');
    expect(path).toHaveClass('text-[11px]');
    expect(path).toHaveClass('break-all');
    expect(screen.getByText('撤销后，该会话再次请求时将重新询问。')).toBeInTheDocument();
    expect(screen.getByText('整理下载目录与归档资料')).toBeInTheDocument();

    // 工作空间分组标题带「工作空间 · 」前缀
    expect(screen.getByText('工作空间 · 建筑投标项目')).toBeInTheDocument();

    // 用户规则逐条呈现
    expect(screen.getByText('永久允许 · 文件写入')).toBeInTheDocument();
    expect(screen.getByText('/Users/lin/.zshrc')).toBeInTheDocument();
    expect(screen.getByText('永久拒绝 · 文件写入')).toBeInTheDocument();
    expect(screen.getByText('/Users/lin/Documents/私人财务')).toBeInTheDocument();
    expect(screen.getByText('永久允许 · 打开外部应用')).toBeInTheDocument();

    // 打开外部应用单选由用户规则推出（存在 open_external allow 规则 → 始终允许）
    expect(screen.getByRole('radio', { name: '始终允许' })).toBeChecked();
    expect(screen.getByRole('radio', { name: '需要时询问（默认）' })).not.toBeChecked();
  });

  it('空授权列表 → 三块各自显示空态文案；会话说明仍显示', async () => {
    getStateMock.mockResolvedValue(makeMacInfo());
    listGrantsMock.mockResolvedValue(makeListing());
    render(<SandboxSettingsPanel />);
    await screen.findByText('已启用 · 2600.0');
    expect(screen.getByText('暂无会话级授权')).toBeInTheDocument();
    expect(screen.getByText('暂无工作空间级授权')).toBeInTheDocument();
    expect(screen.getByText('暂无用户规则')).toBeInTheDocument();
    expect(screen.getByText('撤销后，该会话再次请求时将重新询问。')).toBeInTheDocument();
    expect(screen.queryByTestId(/grant-revoke-/)).toBeNull();
  });

  it('D3：IPC 返回空 grants 的会话 / 工作空间组（历史遗留空行）→ 不渲染组标题，显示两份空态文案', async () => {
    getStateMock.mockResolvedValue(makeMacInfo());
    listGrantsMock.mockResolvedValue({
      sessions: [{ sessionId: 's-empty', title: '空会话标题', grants: [] }],
      workspaces: [{ workspaceId: 'w-empty', name: '空工作空间名', grants: [] }],
      rules: [],
    });
    render(<SandboxSettingsPanel />);
    await screen.findByText('已启用 · 2600.0');
    await waitFor(() => expect(listGrantsMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('空会话标题')).not.toBeInTheDocument();
    expect(screen.queryByText('工作空间 · 空工作空间名')).not.toBeInTheDocument();
    expect(screen.getByText('暂无会话级授权')).toBeInTheDocument();
    expect(screen.getByText('暂无工作空间级授权')).toBeInTheDocument();
    expect(screen.getByText('暂无用户规则')).toBeInTheDocument();
  });

  it('D3 回归：撤销最后一条会话 / 工作空间授权后 reload 返回空 grants 组 → 组标题消失、空态文案出现', async () => {
    getStateMock.mockResolvedValue(makeMacInfo());
    const initial: PermissionGrantsListing = {
      sessions: [
        {
          sessionId: 's-only',
          title: '唯一会话',
          grants: [
            { id: 'g-s', kind: 'open_external', display: '打开外部应用', createdAt: '2026-12-27T10:00:00.000Z' },
          ],
        },
      ],
      workspaces: [
        {
          workspaceId: 'w-only',
          name: '唯一空间',
          grants: [
            { id: 'g-w', kind: 'open_external', display: '打开外部应用', createdAt: '2026-12-27T10:01:00.000Z' },
          ],
        },
      ],
      rules: [],
    };
    const afterS: PermissionGrantsListing = {
      sessions: [{ sessionId: 's-only', title: '唯一会话', grants: [] }],
      workspaces: initial.workspaces,
      rules: [],
    };
    const afterW: PermissionGrantsListing = {
      sessions: [{ sessionId: 's-only', title: '唯一会话', grants: [] }],
      workspaces: [{ workspaceId: 'w-only', name: '唯一空间', grants: [] }],
      rules: [],
    };
    let resolveAfterS!: (value: PermissionGrantsListing) => void;
    let resolveAfterW!: (value: PermissionGrantsListing) => void;
    listGrantsMock
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(
        new Promise<PermissionGrantsListing>((resolve) => {
          resolveAfterS = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise<PermissionGrantsListing>((resolve) => {
          resolveAfterW = resolve;
        }),
      );
    render(<SandboxSettingsPanel />);
    await screen.findByText('唯一会话');
    expect(screen.getByText('工作空间 · 唯一空间')).toBeInTheDocument();

    // 撤销最后一条会话授权：乐观移除后 reload 返回「空 grants 组」——组标题不得复活
    fireEvent.click(screen.getByTestId('grant-revoke-g-s'));
    fireEvent.click(screen.getByRole('button', { name: '撤销授权' }));
    await waitFor(() => expect(revokeGrantMock).toHaveBeenCalledWith({ scope: 'session', key: 's-only', grantId: 'g-s' }));
    expect(screen.getByText('暂无会话级授权')).toBeInTheDocument();
    await act(async () => {
      resolveAfterS(afterS);
    });
    expect(screen.queryByText('唯一会话')).not.toBeInTheDocument();
    expect(screen.getByText('暂无会话级授权')).toBeInTheDocument();
    // 工作空间授权仍在（含授权的组保留）
    expect(screen.getByText('工作空间 · 唯一空间')).toBeInTheDocument();

    // 撤销最后一条工作空间授权：reload 返回空组 → 组标题消失、空态出现
    fireEvent.click(screen.getByTestId('grant-revoke-g-w'));
    fireEvent.click(screen.getByRole('button', { name: '撤销授权' }));
    await waitFor(() => expect(revokeGrantMock).toHaveBeenCalledWith({ scope: 'workspace', key: 'w-only', grantId: 'g-w' }));
    await act(async () => {
      resolveAfterW(afterW);
    });
    expect(screen.queryByText('工作空间 · 唯一空间')).not.toBeInTheDocument();
    expect(screen.getByText('暂无工作空间级授权')).toBeInTheDocument();
    expect(screen.getByText('暂无会话级授权')).toBeInTheDocument();
  });

  it('D3：混合场景（一个空组 + 一个含授权组）→ 只渲染含授权的组，空组不出现', async () => {
    getStateMock.mockResolvedValue(makeMacInfo());
    listGrantsMock.mockResolvedValue({
      sessions: [
        { sessionId: 's-empty', title: '空会话标题', grants: [] },
        {
          sessionId: 's-keep',
          title: '有授权的会话',
          grants: [
            { id: 'g-keep', kind: 'open_external', display: '打开外部应用', createdAt: '2026-12-27T10:00:00.000Z' },
          ],
        },
      ],
      workspaces: [
        { workspaceId: 'w-empty', name: '空工作空间名', grants: [] },
        {
          workspaceId: 'w-keep',
          name: '有授权的空间',
          grants: [
            { id: 'g-wkeep', kind: 'open_external', display: '打开外部应用', createdAt: '2026-12-27T10:00:00.000Z' },
          ],
        },
      ],
      rules: [],
    });
    render(<SandboxSettingsPanel />);
    await screen.findByText('有授权的会话');
    expect(screen.queryByText('空会话标题')).not.toBeInTheDocument();
    expect(screen.queryByText('工作空间 · 空工作空间名')).not.toBeInTheDocument();
    expect(screen.getByText('工作空间 · 有授权的空间')).toBeInTheDocument();
    expect(screen.queryByText('暂无会话级授权')).not.toBeInTheDocument();
    expect(screen.queryByText('暂无工作空间级授权')).not.toBeInTheDocument();
  });

  it('撤销会话授权：二次确认弹窗（宽 400 / 内距 16 / 圆角 8 / 标题 14px / 取消·撤销授权）→ 确认后调 revokeGrant 并乐观移除', async () => {
    getStateMock.mockResolvedValue(makeMacInfo());
    listGrantsMock.mockResolvedValueOnce(makePopulatedListing()).mockResolvedValue(makePopulatedListing());
    let resolveRevoke!: () => void;
    revokeGrantMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveRevoke = resolve;
        }),
    );
    render(<SandboxSettingsPanel />);
    await screen.findByText('生成项目投标书与施工方案');

    // 外部应用授权文案（预览定值）
    fireEvent.click(screen.getByTestId('grant-revoke-g-open-1'));
    const dialog = screen.getByRole('dialog', { name: '撤销会话授权？' });
    expect(dialog).toHaveStyle({ width: '400px' });
    expect(dialog).toHaveClass('rounded-lg');
    expect(screen.getByText('撤销会话授权？')).toHaveClass('text-sm');
    expect(dialog.querySelector('header')).toHaveClass('px-4');
    expect(dialog.querySelector('header')).toHaveClass('pt-4');
    expect(
      screen.getByText(
        '确定撤销会话「生成项目投标书与施工方案」的打开外部应用授权？撤销后再次请求将重新询问。',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '撤销授权' })).toBeInTheDocument();
    expect(revokeGrantMock).not.toHaveBeenCalled();

    // 取消：不撤销、不消失
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(revokeGrantMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('grant-revoke-g-open-1')).toBeInTheDocument();

    // 再点并确认：乐观移除该条 + 调 revokeGrant；回包后重拉列表
    fireEvent.click(screen.getByTestId('grant-revoke-g-open-1'));
    fireEvent.click(screen.getByRole('button', { name: '撤销授权' }));
    expect(revokeGrantMock).toHaveBeenCalledWith({ scope: 'session', key: 's-1', grantId: 'g-open-1' });
    expect(screen.queryByTestId('grant-revoke-g-open-1')).not.toBeInTheDocument();
    resolveRevoke();
    await waitFor(() => expect(listGrantsMock).toHaveBeenCalledTimes(2));
  });

  it('撤销会话路径授权：确认文案带真实规范路径与写入授权后果', async () => {
    getStateMock.mockResolvedValue(makeMacInfo());
    listGrantsMock.mockResolvedValue(makePopulatedListing());
    render(<SandboxSettingsPanel />);
    await screen.findByText('生成项目投标书与施工方案');

    fireEvent.click(screen.getByTestId('grant-revoke-g-write-1'));
    expect(screen.getByText('撤销会话授权？')).toBeInTheDocument();
    expect(
      screen.getByText(
        '确定撤销会话「生成项目投标书与施工方案」对 /Users/lin/Documents/客户交付/2026年第四季度/投标文件/最终版本 的写入授权？撤销后再次请求将重新询问。',
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '撤销授权' }));
    await waitFor(() =>
      expect(revokeGrantMock).toHaveBeenCalledWith({
        scope: 'session',
        key: 's-1',
        grantId: 'g-write-1',
      }),
    );
  });

  it('撤销工作空间授权：按工作空间名确认 → revokeGrant(scope:workspace) 并乐观移除', async () => {
    getStateMock.mockResolvedValue(makeMacInfo());
    listGrantsMock.mockResolvedValueOnce(makePopulatedListing()).mockReturnValue(new Promise(() => {}));
    render(<SandboxSettingsPanel />);
    await screen.findByText('工作空间 · 建筑投标项目');

    fireEvent.click(screen.getByTestId('grant-revoke-g-ws-write'));
    expect(screen.getByText('撤销工作空间授权？')).toBeInTheDocument();
    expect(
      screen.getByText(
        '确定撤销工作空间「建筑投标项目」对 /Users/lin/Documents/客户交付 的写入授权？撤销后再次请求将重新询问。',
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '撤销授权' }));
    await waitFor(() =>
      expect(revokeGrantMock).toHaveBeenCalledWith({
        scope: 'workspace',
        key: 'w-1',
        grantId: 'g-ws-write',
      }),
    );
    expect(screen.queryByTestId('grant-revoke-g-ws-write')).not.toBeInTheDocument();
    await waitFor(() => expect(listGrantsMock).toHaveBeenCalledTimes(2));
  });

  it('撤销用户规则：二次确认 → revokeRule 并乐观移除；失败时重拉恢复真值', async () => {
    getStateMock.mockResolvedValue(makeMacInfo());
    listGrantsMock.mockResolvedValueOnce(makePopulatedListing()).mockReturnValue(new Promise(() => {}));
    render(<SandboxSettingsPanel />);
    await screen.findByText('永久允许 · 文件写入');

    fireEvent.click(screen.getByTestId('rule-revoke-r-1'));
    expect(screen.getByRole('heading', { name: '撤销用户规则？' })).toBeInTheDocument();
    expect(screen.getByText(/确定撤销用户规则「写入 \/Users\/lin\/\.zshrc」/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '撤销授权' }));
    await waitFor(() => expect(revokeRuleMock).toHaveBeenCalledWith({ ruleId: 'r-1' }));
    expect(screen.queryByTestId('rule-revoke-r-1')).not.toBeInTheDocument();
    await waitFor(() => expect(listGrantsMock).toHaveBeenCalledTimes(2));

    // 失败路径：乐观移除后 listGrants 重拉给回真值，条目恢复
    revokeRuleMock.mockRejectedValueOnce(new Error('IPC 失败'));
    listGrantsMock.mockResolvedValueOnce(makePopulatedListing());
    fireEvent.click(screen.getByTestId('rule-revoke-r-2'));
    fireEvent.click(screen.getByRole('button', { name: '撤销授权' }));
    await waitFor(() => expect(screen.getByTestId('rule-revoke-r-2')).toBeInTheDocument());
  });

  it('撤销用户规则里的 open_external allow 后，单选立即回到「需要时询问」（同一份列表驱动）', async () => {
    getStateMock.mockResolvedValue(makeMacInfo());
    const withOpenRule: PermissionGrantsListing = {
      sessions: [],
      workspaces: [],
      rules: [{ id: 'r-open', type: 'open_external', effect: 'allow', summary: '打开外部应用' }],
    };
    const withoutOpenRule: PermissionGrantsListing = { sessions: [], workspaces: [], rules: [] };
    listGrantsMock.mockResolvedValueOnce(withOpenRule).mockResolvedValue(withoutOpenRule);
    render(<SandboxSettingsPanel />);
    await screen.findByText('永久允许 · 打开外部应用');
    expect(screen.getByRole('radio', { name: '始终允许' })).toBeChecked();

    fireEvent.click(screen.getByTestId('rule-revoke-r-open'));
    fireEvent.click(screen.getByRole('button', { name: '撤销授权' }));
    // 乐观移除规则 → 单选立即变回需要时询问
    expect(screen.getByRole('radio', { name: '需要时询问（默认）' })).toBeChecked();
    expect(screen.getByRole('radio', { name: '始终允许' })).not.toBeChecked();
    await waitFor(() => expect(revokeRuleMock).toHaveBeenCalledWith({ ruleId: 'r-open' }));
    await waitFor(() => expect(listGrantsMock).toHaveBeenCalledTimes(2));
  });
});

describe('SandboxSettingsPanel 写域开关（2026-11-05 全盘可写 spec §5.7）', () => {
  beforeEach(() => {
    listOpenGrantsMock.mockReset();
    listOpenGrantsMock.mockResolvedValue([]);
  });

  it('渲染写域区块：confined 默认选中', async () => {
    getStateMock.mockResolvedValue(makeInfo());
    render(<SandboxSettingsPanel />);
    expect(await screen.findByLabelText('仅工作空间（推荐）')).toBeChecked();
    expect(screen.getByLabelText('整台电脑')).not.toBeChecked();
  });

  it('选 full-disk → 弹确认对话框；取消 → 不落值不乐观更新', async () => {
    getStateMock.mockResolvedValue(makeInfo());
    render(<SandboxSettingsPanel />);
    fireEvent.click(await screen.findByLabelText('整台电脑'));
    // ConfirmDialog 出现（取消钮在场即对话框已开——标题与确认钮同文案，findByText 会多匹配）
    expect(await screen.findByRole('button', { name: '取消' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => {
      expect(updateGlobalMock).not.toHaveBeenCalledWith(expect.objectContaining({ sandboxWritePolicy: 'full-disk' }));
    });
  });

  it('确认 → updateGlobal 落值 full-disk（开启需二次确认）', async () => {
    getStateMock.mockResolvedValue(makeInfo());
    render(<SandboxSettingsPanel />);
    fireEvent.click(await screen.findByLabelText('整台电脑'));
    fireEvent.click(await screen.findByRole('button', { name: '允许' }));
    await waitFor(() => {
      expect(updateGlobalMock).toHaveBeenCalledWith({ sandboxWritePolicy: 'full-disk' });
    });
  });

  it('full-disk 已开 → 选中态渲染；切回 confined 直接落值（关闭无需确认）', async () => {
    getStateMock.mockResolvedValue(makeInfo({
      settings: { mode: 'strict', networkPolicy: 'allow', writePolicy: 'full-disk', openExternalPolicy: 'request' },
    }));
    render(<SandboxSettingsPanel />);
    expect(await screen.findByLabelText('整台电脑')).toBeChecked();
    fireEvent.click(screen.getByLabelText('仅工作空间（推荐）'));
    await waitFor(() => {
      expect(updateGlobalMock).toHaveBeenCalledWith({ sandboxWritePolicy: 'confined' });
    });
  });

  it('win32 → 开关禁用 + 不生效说明（无 OS 沙箱，spec §5.7）', async () => {
    getStateMock.mockResolvedValue(makeInfo({
      state: {
        platform: 'win32', sandboxTool: null, toolVersion: null, available: false,
        unavailableReason: null, windowsShell: 'pwsh.exe', executionPolicy: 'Restricted', probedAt: 0,
      },
    }));
    render(<SandboxSettingsPanel />);
    expect(await screen.findByLabelText('整台电脑')).toBeDisabled();
    expect(screen.getByText(/Windows 上暂不生效/)).toBeInTheDocument();
  });
});

// —— 打开外部应用 + 已允许的会话（2026-12-24 打开外部应用同意设计 §5.6）——
describe('SandboxSettingsPanel：打开外部应用（走 permissions 用户规则，2026-12-27 修订）', () => {
  beforeEach(() => {
    useOpenExternalStore.getState().__resetForTest();
  });

  it('保留旧四组且顺序不变：防护级别 → 联网权限 → 文件写入范围 → 打开外部应用；旧独立授权块已被统一区取代', async () => {
    getStateMock.mockResolvedValue(makeMacInfo());
    render(<SandboxSettingsPanel />);
    await screen.findByText('已启用 · 2600.0');

    const legends = screen
      .getAllByRole('group')
      .map((g) => g.querySelector('legend')?.textContent)
      .filter((t): t is string => typeof t === 'string');
    expect(legends).toEqual(['防护级别', '联网权限', '文件写入范围', '打开外部应用']);

    // 两项单选：文案逐字、name、aria-label
    const askRadio = screen.getByRole('radio', { name: '需要时询问（默认）' });
    const alwaysRadio = screen.getByRole('radio', { name: '始终允许' });
    expect(askRadio).toHaveAttribute('name', 'sandbox-open-external-policy');
    expect(alwaysRadio).toHaveAttribute('name', 'sandbox-open-external-policy');
    expect(
      screen.getByText('需要时询问（默认）——agent 想打开应用、文件或网页时，先弹卡片征求你的同意'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('始终允许——不再询问；这等于允许 agent 在沙箱外运行程序'),
    ).toBeInTheDocument();
    expect(screen.getByText('只作用于 Agent 执行的命令。更改立即对所有会话生效。')).toBeInTheDocument();
    // 不再调用旧列表通道
    expect(listWriteGrantsMock).not.toHaveBeenCalled();
    expect(listOpenGrantsMock).not.toHaveBeenCalled();
  });

  it('单选态来自 permissions 用户规则：旧 settings.openExternalPolicy=always 但不含规则 → 仍是「需要时询问」', async () => {
    getStateMock.mockResolvedValue(
      makeMacInfo({
        settings: {
          mode: 'strict',
          networkPolicy: 'allow',
          writePolicy: 'confined',
          openExternalPolicy: 'always',
        },
      }),
    );
    listGrantsMock.mockResolvedValue(makeListing());
    render(<SandboxSettingsPanel />);
    await screen.findByText('已启用 · 2600.0');
    await waitFor(() => expect(listGrantsMock).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('radio', { name: '需要时询问（默认）' })).toBeChecked();
    expect(screen.getByRole('radio', { name: '始终允许' })).not.toBeChecked();
  });

  it('存在 open_external allow 用户规则 → 「始终允许」选中（不看旧 settings.openExternalPolicy=request）', async () => {
    getStateMock.mockResolvedValue(
      makeMacInfo({
        settings: {
          mode: 'strict',
          networkPolicy: 'allow',
          writePolicy: 'confined',
          openExternalPolicy: 'request',
        },
      }),
    );
    listGrantsMock.mockResolvedValue(
      makeListing({
        rules: [{ id: 'r-open', type: 'open_external', effect: 'allow', summary: '打开外部应用' }],
      }),
    );
    render(<SandboxSettingsPanel />);
    await screen.findByText('永久允许 · 打开外部应用');
    expect(screen.getByRole('radio', { name: '始终允许' })).toBeChecked();
    expect(screen.getByRole('radio', { name: '需要时询问（默认）' })).not.toBeChecked();
  });

  it('选「需要时询问」→ 调 permissions.setOpenExternalPolicy({policy:"request"})（不弹确认、不写旧 updateGlobal）并重拉列表', async () => {
    getStateMock.mockResolvedValue(makeMacInfo());
    listGrantsMock
      .mockResolvedValueOnce(
        makeListing({
          rules: [{ id: 'r-open', type: 'open_external', effect: 'allow', summary: '打开外部应用' }],
        }),
      )
      .mockResolvedValue(makeListing());
    render(<SandboxSettingsPanel />);
    await screen.findByText('永久允许 · 打开外部应用');
    expect(screen.getByRole('radio', { name: '始终允许' })).toBeChecked();

    fireEvent.click(screen.getByRole('radio', { name: '需要时询问（默认）' }));

    await waitFor(() =>
      expect(setOpenExternalPolicyMock).toHaveBeenCalledWith({ policy: 'request' }),
    );
    expect(updateGlobalMock).not.toHaveBeenCalled();
    expect(screen.getByRole('radio', { name: '需要时询问（默认）' })).toBeChecked();
    expect(screen.getByRole('radio', { name: '始终允许' })).not.toBeChecked();
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull();
    // 乐观移除 open_external 规则（列表里不再出现）+ 重拉
    expect(screen.queryByText('永久允许 · 打开外部应用')).not.toBeInTheDocument();
    await waitFor(() => expect(listGrantsMock).toHaveBeenCalledTimes(2));
  });

  it('选「始终允许」→ 先二次确认；取消不发请求，确认后调 permissions.setOpenExternalPolicy({policy:"always"}) 并重拉列表', async () => {
    getStateMock.mockResolvedValue(makeMacInfo());
    listGrantsMock.mockResolvedValueOnce(makeListing()).mockResolvedValue(
      makeListing({
        rules: [{ id: 'r-open-new', type: 'open_external', effect: 'allow', summary: '打开外部应用' }],
      }),
    );
    render(<SandboxSettingsPanel />);
    await screen.findByText('已启用 · 2600.0');

    fireEvent.click(screen.getByRole('radio', { name: '始终允许' }));

    // 二次确认框（标题 + 两行正文），确认前单选仍停在原选项、未保存
    expect(screen.getByText('始终允许打开外部应用？')).toBeInTheDocument();
    expect(screen.getByText(/开启后，agent 无需再询问/).textContent).toBe(
      '开启后，agent 无需再询问，就可以让系统打开应用、文件和网页——这等于允许它在沙箱外运行程序。\n你随时可以在这里改回「需要时询问」。',
    );
    expect(setOpenExternalPolicyMock).not.toHaveBeenCalled();
    expect(updateGlobalMock).not.toHaveBeenCalled();
    expect(screen.getByRole('radio', { name: '需要时询问（默认）' })).toBeChecked();
    expect(screen.getByRole('radio', { name: '始终允许' })).not.toBeChecked();

    // 取消：不发请求、弹窗关闭、单选仍停在原选项
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByText('始终允许打开外部应用？')).toBeNull();
    expect(setOpenExternalPolicyMock).not.toHaveBeenCalled();
    expect(screen.getByRole('radio', { name: '需要时询问（默认）' })).toBeChecked();

    // 再次选择并确认：调用新 IPC，单选乐观选中、规则列表出现、列表重拉
    fireEvent.click(screen.getByRole('radio', { name: '始终允许' }));
    fireEvent.click(await screen.findByRole('button', { name: '允许' }));
    await waitFor(() =>
      expect(setOpenExternalPolicyMock).toHaveBeenCalledWith({ policy: 'always' }),
    );
    expect(updateGlobalMock).not.toHaveBeenCalled();
    expect(screen.queryByText('始终允许打开外部应用？')).toBeNull();
    expect(screen.getByRole('radio', { name: '始终允许' })).toBeChecked();
    expect(screen.getByRole('radio', { name: '需要时询问（默认）' })).not.toBeChecked();
    await waitFor(() => expect(listGrantsMock).toHaveBeenCalledTimes(2));
  });

  it('非 macOS：两项单选禁用、说明行为「仅 macOS 生效」；统一的授权区块仍渲染（空态）', async () => {
    getStateMock.mockResolvedValue(makeInfo());
    render(<SandboxSettingsPanel />);
    await screen.findByText('已启用 · 0.8.0');

    expect(screen.getByRole('radio', { name: '需要时询问（默认）' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: '始终允许' })).toBeDisabled();
    expect(screen.getByText('仅 macOS 生效')).toBeInTheDocument();
    expect(screen.queryByText('只作用于 Agent 执行的命令。更改立即对所有会话生效。')).toBeNull();
    expect(screen.getByRole('heading', { name: '会话级授权' })).toBeInTheDocument();
    expect(screen.getByText('暂无会话级授权')).toBeInTheDocument();
  });

  it('探测未完成（state 为 null）→ 按非 macOS 处理：两项单选禁用', async () => {
    getStateMock.mockResolvedValue(makeInfo({ state: null }));
    render(<SandboxSettingsPanel />);
    await screen.findByText('尚未检测');

    expect(screen.getByRole('radio', { name: '需要时询问（默认）' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: '始终允许' })).toBeDisabled();
    expect(screen.getByText('仅 macOS 生效')).toBeInTheDocument();
  });

  it('窗口重获焦点时重拉 getState 与 permissions.listGrants 并更新界面；卸载后移除监听', async () => {
    getStateMock.mockResolvedValue(makeMacInfo());
    listGrantsMock.mockResolvedValue(makeListing());
    const { unmount } = render(<SandboxSettingsPanel />);
    await screen.findByText('已启用 · 2600.0');
    expect(getStateMock).toHaveBeenCalledTimes(1);
    expect(listGrantsMock).toHaveBeenCalledTimes(1);

    // 别处（卡片结算等）改了值：模拟窗口重新获得焦点后拉回最新状态
    getStateMock.mockResolvedValue(makeMacInfo());
    listGrantsMock.mockResolvedValue(
      makeListing({
        sessions: [
          {
            sessionId: 's-9',
            title: '整理下载文件夹里的截图',
            grants: [
              { id: 'g-9', kind: 'open_external', display: '打开外部应用', createdAt: '2026-12-27T11:00:00.000Z' },
            ],
          },
        ],
        rules: [{ id: 'r-open', type: 'open_external', effect: 'allow', summary: '打开外部应用' }],
      }),
    );
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() => {
      expect(getStateMock).toHaveBeenCalledTimes(2);
      expect(listGrantsMock).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.getByRole('radio', { name: '始终允许' })).toBeChecked();
      expect(screen.getByText('整理下载文件夹里的截图')).toBeInTheDocument();
    });

    unmount();
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(getStateMock).toHaveBeenCalledTimes(2);
    expect(listGrantsMock).toHaveBeenCalledTimes(2);
  });

  it('卡片结算（settledSeq 变化）→ 已挂载的设置页自动重拉 getState 与 listGrants，选项与列表更新（I2 保持）', async () => {
    getStateMock.mockResolvedValue(makeMacInfo());
    listGrantsMock.mockResolvedValue(makeListing());
    const { unmount } = render(<SandboxSettingsPanel />);
    await screen.findByText('已启用 · 2600.0');
    expect(getStateMock).toHaveBeenCalledTimes(1);
    expect(listGrantsMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('radio', { name: '需要时询问（默认）' })).toBeChecked();

    // 卡片在设置页打开着时结算：主进程广播撤回 → store 结算信号递增
    listGrantsMock.mockResolvedValue(
      makeListing({
        sessions: [
          {
            sessionId: 's-live',
            title: '设置页开着时点过本会话允许的会话',
            grants: [
              { id: 'g-live', kind: 'open_external', display: '打开外部应用', createdAt: '2026-12-27T12:00:00.000Z' },
            ],
          },
        ],
        rules: [{ id: 'r-open', type: 'open_external', effect: 'allow', summary: '打开外部应用' }],
      }),
    );
    act(() => {
      useOpenExternalStore.getState().receive({
        requestId: 'req-settled',
        agentName: '通用助手',
        sessionTitle: '设置页开着时结算',
        target: '用 VS Code 打开 /tmp/proj',
        canSession: true,
        canWorkspace: true,
        scopes: ['once', 'session', 'workspace', 'forever'],
        expiresAt: Date.now() + 10 * 60_000,
      });
    });
    act(() => {
      useOpenExternalStore.getState().withdraw('req-settled');
    });

    await waitFor(() => {
      expect(getStateMock).toHaveBeenCalledTimes(2);
      expect(listGrantsMock).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.getByRole('radio', { name: '始终允许' })).toBeChecked();
      expect(screen.getByText('设置页开着时点过本会话允许的会话')).toBeInTheDocument();
    });
    unmount();
  });

  afterEach(() => {
    useOpenExternalStore.getState().__resetForTest();
  });
});
