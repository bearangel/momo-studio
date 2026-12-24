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
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { SandboxSettingsPanel } from './SandboxSettingsPanel';
import { useOpenExternalStore } from '../../stores/open-external.store';
import type { SandboxInfo } from '../../ipc/types';

const getStateMock = vi.fn();
const reprobeMock = vi.fn();
const updateGlobalMock = vi.fn();
const listWriteGrantsMock = vi.fn();
const revokeWriteMock = vi.fn();
const listOpenGrantsMock = vi.fn();
const revokeOpenGrantMock = vi.fn();

// 桩 window.api（sandbox + settings 两个命名空间）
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
  settings: {
    getGlobal: vi.fn(),
    updateGlobal: updateGlobalMock,
  },
};
(globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;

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
describe('SandboxSettingsPanel：已授权目录', () => {
  beforeEach(() => {
    listWriteGrantsMock.mockReset();
    revokeWriteMock.mockReset();
    revokeWriteMock.mockResolvedValue(undefined);
    listOpenGrantsMock.mockReset();
    listOpenGrantsMock.mockResolvedValue([]);
  });

  it('列出工作空间持久授权 + 删除经确认弹窗后才调 revokeWrite（红色危险按钮）', async () => {
    getStateMock.mockResolvedValue(makeInfo());
    listWriteGrantsMock.mockResolvedValue([{ workspaceId: 'w-1', dirs: ['/tmp/grant-a'] }]);
    render(<SandboxSettingsPanel />);
    await waitFor(() => expect(screen.getByText('/tmp/grant-a')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    // 确认弹窗出现；未确认前不撤销
    expect(screen.getByText(/确定撤销 \/tmp\/grant-a/)).toBeInTheDocument();
    expect(revokeWriteMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '撤销授权' }));
    await waitFor(() =>
      expect(revokeWriteMock).toHaveBeenCalledWith({ scope: 'workspace', key: 'w-1', dir: '/tmp/grant-a' }),
    );
    await waitFor(() => expect(screen.queryByText('/tmp/grant-a')).toBeNull());
  });

  it('确认弹窗取消 → 不调 revokeWrite、授权保留', async () => {
    getStateMock.mockResolvedValue(makeInfo());
    listWriteGrantsMock.mockResolvedValue([{ workspaceId: 'w-1', dirs: ['/tmp/grant-a'] }]);
    render(<SandboxSettingsPanel />);
    await waitFor(() => expect(screen.getByText('/tmp/grant-a')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(revokeWriteMock).not.toHaveBeenCalled();
    expect(screen.getByText('/tmp/grant-a')).toBeInTheDocument();
    expect(screen.queryByText(/确定撤销/)).toBeNull();
  });

  it('空授权 → 空态文案', async () => {
    getStateMock.mockResolvedValue(makeInfo());
    listWriteGrantsMock.mockResolvedValue([]);
    render(<SandboxSettingsPanel />);
    await waitFor(() => expect(screen.getByText('暂无额外允许的位置')).toBeInTheDocument());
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
describe('SandboxSettingsPanel：打开外部应用与已允许的会话（2026-12-24）', () => {
  beforeEach(() => {
    useOpenExternalStore.getState().__resetForTest();
    getStateMock.mockReset();
    updateGlobalMock.mockReset();
    updateGlobalMock.mockReturnValue(new Promise(() => {}));
    listWriteGrantsMock.mockReset();
    listWriteGrantsMock.mockResolvedValue([]);
    listOpenGrantsMock.mockReset();
    listOpenGrantsMock.mockResolvedValue([]);
    revokeOpenGrantMock.mockReset();
    revokeOpenGrantMock.mockResolvedValue(undefined);
  });

  it('渲染「打开外部应用」一组：两项单选、说明行、位于「文件写入范围」之后「已允许写入的位置」之前', async () => {
    getStateMock.mockResolvedValue(makeMacInfo());
    render(<SandboxSettingsPanel />);
    await screen.findByText('已启用 · 2600.0');

    // 组位置：文件写入范围 → 打开外部应用 → 已允许的会话 → 已允许写入的位置
    const legends = screen.getAllByRole('group').map((g) => g.querySelector('legend')?.textContent);
    const writeIdx = legends.indexOf('文件写入范围');
    const openIdx = legends.indexOf('打开外部应用');
    const grantsIdx = legends.indexOf('已允许的会话');
    const writeGrantsIdx = legends.indexOf('已允许写入的位置');
    expect(writeIdx).toBeGreaterThanOrEqual(0);
    expect(openIdx).toBe(writeIdx + 1);
    expect(grantsIdx).toBe(openIdx + 1);
    expect(writeGrantsIdx).toBe(grantsIdx + 1);

    // 两项单选：文案逐字、name、aria-label、默认选中「需要时询问（默认）」
    const askRadio = screen.getByRole('radio', { name: '需要时询问（默认）' });
    const alwaysRadio = screen.getByRole('radio', { name: '始终允许' });
    expect(askRadio).toHaveAttribute('name', 'sandbox-open-external-policy');
    expect(alwaysRadio).toHaveAttribute('name', 'sandbox-open-external-policy');
    expect(askRadio).toBeChecked();
    expect(alwaysRadio).not.toBeChecked();
    expect(
      screen.getByText('需要时询问（默认）——agent 想打开应用、文件或网页时，先弹卡片征求你的同意'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('始终允许——不再询问；这等于允许 agent 在沙箱外运行程序'),
    ).toBeInTheDocument();
    expect(screen.getByText('只作用于 Agent 执行的命令。更改立即对所有会话生效。')).toBeInTheDocument();
  });

  it('选「需要时询问」→ 直接保存 sandboxOpenExternalPolicy: request（不弹确认）', async () => {
    getStateMock.mockResolvedValue(
      makeMacInfo({
        settings: { mode: 'strict', networkPolicy: 'allow', writePolicy: 'confined', openExternalPolicy: 'always' },
      }),
    );
    render(<SandboxSettingsPanel />);
    await screen.findByText('已启用 · 2600.0');
    expect(screen.getByRole('radio', { name: '始终允许' })).toBeChecked();

    fireEvent.click(screen.getByRole('radio', { name: '需要时询问（默认）' }));

    await waitFor(() => {
      expect(updateGlobalMock).toHaveBeenCalledWith({ sandboxOpenExternalPolicy: 'request' });
    });
    expect(screen.getByRole('radio', { name: '需要时询问（默认）' })).toBeChecked();
    expect(screen.getByRole('radio', { name: '始终允许' })).not.toBeChecked();
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull();
  });

  it('选「始终允许」→ 先出二次确认；取消不保存，允许才保存 always', async () => {
    getStateMock.mockResolvedValue(makeMacInfo());
    render(<SandboxSettingsPanel />);
    await screen.findByText('已启用 · 2600.0');

    fireEvent.click(screen.getByRole('radio', { name: '始终允许' }));

    // 二次确认框出现（标题 + 两行正文），确认前单选仍停在原选项、未保存
    expect(screen.getByText('始终允许打开外部应用？')).toBeInTheDocument();
    // 正文两句以 \n 分行（ConfirmDialog 的 whitespace-pre-line 渲染为两行）
    expect(screen.getByText(/开启后，agent 无需再询问/).textContent).toBe(
      '开启后，agent 无需再询问，就可以让系统打开应用、文件和网页——这等于允许它在沙箱外运行程序。\n你随时可以在这里改回「需要时询问」。',
    );
    expect(updateGlobalMock).not.toHaveBeenCalled();
    expect(screen.getByRole('radio', { name: '需要时询问（默认）' })).toBeChecked();
    expect(screen.getByRole('radio', { name: '始终允许' })).not.toBeChecked();

    // 取消：不保存、弹窗关闭、单选仍停在原选项
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByText('始终允许打开外部应用？')).toBeNull();
    expect(updateGlobalMock).not.toHaveBeenCalled();
    expect(screen.getByRole('radio', { name: '需要时询问（默认）' })).toBeChecked();

    // 再次选择并确认「允许」：保存 always 并乐观选中
    fireEvent.click(screen.getByRole('radio', { name: '始终允许' }));
    fireEvent.click(await screen.findByRole('button', { name: '允许' }));
    await waitFor(() => {
      expect(updateGlobalMock).toHaveBeenCalledWith({ sandboxOpenExternalPolicy: 'always' });
    });
    expect(screen.queryByText('始终允许打开外部应用？')).toBeNull();
    expect(screen.getByRole('radio', { name: '始终允许' })).toBeChecked();
    expect(screen.getByRole('radio', { name: '需要时询问（默认）' })).not.toBeChecked();
  });

  it('非 macOS：两项单选禁用、说明行为「仅 macOS 生效」、「已允许的会话」组不渲染', async () => {
    getStateMock.mockResolvedValue(makeInfo());
    render(<SandboxSettingsPanel />);
    await screen.findByText('已启用 · 0.8.0');

    expect(screen.getByRole('radio', { name: '需要时询问（默认）' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: '始终允许' })).toBeDisabled();
    expect(screen.getByText('仅 macOS 生效')).toBeInTheDocument();
    expect(screen.queryByText('只作用于 Agent 执行的命令。更改立即对所有会话生效。')).toBeNull();
    expect(screen.queryByRole('group', { name: '已允许的会话' })).toBeNull();
  });

  it('探测未完成（state 为 null）→ 按非 macOS 处理：两项单选禁用', async () => {
    getStateMock.mockResolvedValue(makeInfo({ state: null }));
    render(<SandboxSettingsPanel />);
    await screen.findByText('尚未检测');

    expect(screen.getByRole('radio', { name: '需要时询问（默认）' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: '始终允许' })).toBeDisabled();
    expect(screen.getByText('仅 macOS 生效')).toBeInTheDocument();
  });

  it('「已允许的会话」：列出标题（无标题回落 sessionId）与撤销按钮；撤销调用 revokeOpenGrant 并移除', async () => {
    getStateMock.mockResolvedValue(makeMacInfo());
    listOpenGrantsMock.mockResolvedValue([
      { sessionId: 's-1', title: '重构登录页的表单校验', grantedAt: '2026-12-24T10:00:00.000Z' },
      { sessionId: 's-2', title: null, grantedAt: null },
    ]);
    render(<SandboxSettingsPanel />);
    await screen.findByText('重构登录页的表单校验');

    const group = screen.getByRole('group', { name: '已允许的会话' });
    expect(group).toHaveTextContent(
      '这里列出你点过「本会话允许」的会话；撤销后，该会话的 Agent 再要打开时会重新询问。',
    );
    expect(screen.getByText('s-2')).toBeInTheDocument();
    expect(screen.getByText('s-2')).toHaveAttribute('title', 's-2');
    expect(screen.getByText('重构登录页的表单校验')).toHaveAttribute('title', '重构登录页的表单校验');
    const revokeButtons = screen.getAllByRole('button', { name: '撤销' });
    expect(revokeButtons).toHaveLength(2);

    // 撤销无二次确认：点击即调 revokeOpenGrant 并乐观移除该条
    const firstRevoke = revokeButtons[0];
    if (!firstRevoke) throw new Error('缺少撤销按钮');
    fireEvent.click(firstRevoke);
    await waitFor(() => {
      expect(revokeOpenGrantMock).toHaveBeenCalledWith({ sessionId: 's-1' });
    });
    expect(screen.queryByText('重构登录页的表单校验')).toBeNull();
    expect(screen.getByText('s-2')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull();
  });

  it('「已允许的会话」空态为「暂无」', async () => {
    getStateMock.mockResolvedValue(makeMacInfo());
    listOpenGrantsMock.mockResolvedValue([]);
    render(<SandboxSettingsPanel />);
    await screen.findByText('已启用 · 2600.0');

    const group = screen.getByRole('group', { name: '已允许的会话' });
    expect(group).toHaveTextContent('暂无');
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull();
  });

  it('窗口重获焦点时重拉 getState 与 listOpenGrants 并更新界面；卸载后移除监听', async () => {
    getStateMock.mockResolvedValue(makeMacInfo());
    listOpenGrantsMock.mockResolvedValue([]);
    const { unmount } = render(<SandboxSettingsPanel />);
    await screen.findByText('已启用 · 2600.0');
    expect(getStateMock).toHaveBeenCalledTimes(1);
    expect(listOpenGrantsMock).toHaveBeenCalledTimes(1);

    // 别处（例如卡片结算）改了值：模拟窗口重新获得焦点后拉回最新状态
    getStateMock.mockResolvedValue(
      makeMacInfo({
        settings: { mode: 'strict', networkPolicy: 'allow', writePolicy: 'confined', openExternalPolicy: 'always' },
      }),
    );
    listOpenGrantsMock.mockResolvedValue([
      { sessionId: 's-9', title: '整理下载文件夹里的截图', grantedAt: '2026-12-24T11:00:00.000Z' },
    ]);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() => {
      expect(getStateMock).toHaveBeenCalledTimes(2);
      expect(listOpenGrantsMock).toHaveBeenCalledTimes(2);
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
    expect(listOpenGrantsMock).toHaveBeenCalledTimes(2);
  });

  it('卡片结算（store 结算信号变化）→ 已挂载的设置页自动重拉 getState 与 listOpenGrants，选项与列表更新（不依赖窗口焦点；I2）', async () => {
    getStateMock.mockResolvedValue(makeMacInfo());
    listOpenGrantsMock.mockResolvedValue([]);
    const { unmount } = render(<SandboxSettingsPanel />);
    await screen.findByText('已启用 · 2600.0');
    expect(getStateMock).toHaveBeenCalledTimes(1);
    expect(listOpenGrantsMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('radio', { name: '需要时询问（默认）' })).toBeChecked();

    // 卡片在设置页打开着时结算（例如点了「永久允许」/「本会话允许」）：窗口全程有焦点，
    // 主进程结算后广播撤回 → store 的结算信号递增。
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
    listOpenGrantsMock.mockResolvedValue([
      { sessionId: 's-live', title: '设置页开着时点过本会话允许的会话', grantedAt: '2026-12-24T12:00:00.000Z' },
    ]);
    act(() => {
      useOpenExternalStore.getState().receive({
        requestId: 'req-settled',
        agentName: '通用助手',
        sessionTitle: '设置页开着时结算',
        target: '用 VS Code 打开 /tmp/proj',
        canSession: true,
        expiresAt: Date.now() + 10 * 60_000,
      });
    });
    act(() => {
      useOpenExternalStore.getState().withdraw('req-settled');
    });

    await waitFor(() => {
      expect(getStateMock).toHaveBeenCalledTimes(2);
      expect(listOpenGrantsMock).toHaveBeenCalledTimes(2);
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
