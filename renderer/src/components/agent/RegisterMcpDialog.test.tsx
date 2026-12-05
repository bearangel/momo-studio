// renderer/src/components/agent/RegisterMcpDialog.test.tsx
//
// P2.4 Task 3：快速创建 MCP 表单测试（spec §4）。
//   - 传输二态 Segmented：本地（stdio）名称/命令/参数(一行一个)/高级(env KeyValueRows+cwd)；
//     远程（HTTP）名称/URL(https)/高级(headers KeyValueRows)；切换清空对方态字段
//   - 同名二段确认：预检命中 → 警示条 + 按钮变「确认覆盖」；改字段重置
//   - 提交 payload：stdio { name, version?, command, args, env, cwd? }；
//     http { name, version?, command:'', transport:'streamable_http', url, headers }
//   - 提交后 mcp.start + onSuccess + onClose；失败红字不关（既有语义）
// P2.5 Task 3：编辑模式（edit prop）——mount 经 resource.getMcpEditView 预填
// 全字段、提交走 resource.updateMcpEntry（name 是引用键不可改）、跳过同名
// 二段确认、加载失败红字；版本 '1.0.0' 缺省不回显（提交仍落 1.0.0），
// 非缺省版本必须原值回传（防 electron 全字段 UPDATE 静默降级回归锁）。
// Mock：window.api 桩（resource.registerMcp / resource.list /
// resource.getMcpEditView / resource.updateMcpEntry / mcp.start）+ workspace store 注入。
// Task 9：401 自动授权与兜底——oauth.beginAuthorizationForMcp（发起授权）、
// misc.openExternal（等待框挂载即开浏览器）。
// 定义落库即通知父层（onSaved，2026-12-05 修复）：registerMcp / updateMcpEntry
// 落库成功即回调一次——早于 OAuth 设置保存与 mcp.start。主进程 resource:registerMcp
// 通道不广播 resource:changed，修复前 onSuccess 是父层刷新列表的唯一信号：启动失败
// 进 catch 调不到它；401 转授权流程在授权完成前也不调（授权完成且重试启动成功后
// 仍会调）——那些窗口里已入库条目靠 onSaved 出现在列表。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { RegisterMcpDialog } from './RegisterMcpDialog';
import { useWorkspaceStore } from '../../stores/workspace.store';
import type {
  AuthorizationChangedPayload,
  McpEditView,
  McpOAuthClientConfigView,
  ResourceItem,
  Workspace,
} from '../../ipc/types';

const resourceRegisterMcp = vi.fn();
const resourceList = vi.fn();
const resourceGetMcpEditView = vi.fn();
const resourceUpdateMcpEntry = vi.fn();
const mcpStart = vi.fn();
// Task 16：内联认证面（McpAuthSection mount 拉 listConnections + 订阅授权推送；
// 订阅桩 impl 常驻——mockReset 会清掉返回退订函数的实现）
const oauthListConnections = vi.fn();
const oauthListBoundMcps = vi.fn();
// 撤销授权（McpAuthSection 两步确认的确认步）：disconnect 吊销令牌 + unbindMcp 清绑定
const oauthDisconnect = vi.fn();
const oauthUnbindMcp = vi.fn();
// 参数显式标注（Task 9）：测试要从 mock.calls 里取回订阅 handler，向等待框推 failed 载荷
const oauthOnAuthorizationChanged = vi.fn((_cb: (payload: AuthorizationChangedPayload) => void) => () => undefined);
// Task 8：OAuth 预注册设置读写与界面默认值（安装前进字面量——命名空间冻结后只能 mock*）
const oauthGetMcpClientConfig = vi.fn();
const oauthGetMcpOAuthDefaults = vi.fn();
const oauthSetMcpClientConfig = vi.fn();
// Task 9：授权发起（自动授权与横幅「去授权」共用）+ 等待框挂载开浏览器
const oauthBeginAuthorizationForMcp = vi.fn();
const miscOpenExternal = vi.fn();

/** oauth:getMcpClientConfig 的「全空」视图（未设置 = 四项空串 + 无 secret） */
const EMPTY_OAUTH_CONFIG_VIEW = {
  clientId: '',
  scope: '',
  redirectUri: '',
  authServerMetadataUrl: '',
  hasClientSecret: false,
};

const mockApi = {
  resource: {
    registerMcp: resourceRegisterMcp,
    list: resourceList,
    getMcpEditView: resourceGetMcpEditView,
    updateMcpEntry: resourceUpdateMcpEntry,
  },
  mcp: { start: mcpStart },
  misc: { openExternal: miscOpenExternal },
  oauth: {
    listConnections: oauthListConnections,
    listBoundMcps: oauthListBoundMcps,
    disconnect: oauthDisconnect,
    unbindMcp: oauthUnbindMcp,
    onAuthorizationChanged: oauthOnAuthorizationChanged,
    getMcpClientConfig: oauthGetMcpClientConfig,
    getMcpOAuthDefaults: oauthGetMcpOAuthDefaults,
    setMcpClientConfig: oauthSetMcpClientConfig,
    beginAuthorizationForMcp: oauthBeginAuthorizationForMcp,
  },
};

const REGISTERED_ITEM: ResourceItem = {
  id: 'custom-mcp-my-mcp',
  type: 'mcp',
  source: 'custom',
  slug: 'my-mcp',
  name: 'my-mcp',
  description: '自定义 MCP（npx）',
  installed: true,
  installable: false,
  removable: true,
};

const WS: Workspace = {
  id: 'ws-active',
  name: '当前工作空间',
  description: '',
  directoryPath: '/tmp/ws',
  gitInitialized: true,
  createdAt: '',
  ownerId: 'u',
  iconEmoji: '📁',
  defaultAgentInstanceId: null,
};

beforeEach(() => {
  resourceRegisterMcp.mockReset();
  resourceList.mockReset();
  resourceGetMcpEditView.mockReset();
  resourceUpdateMcpEntry.mockReset();
  mcpStart.mockReset();
  resourceRegisterMcp.mockResolvedValue(REGISTERED_ITEM);
  resourceList.mockResolvedValue([]); // 默认无同名
  resourceUpdateMcpEntry.mockResolvedValue(undefined);
  mcpStart.mockResolvedValue(undefined);
  oauthListConnections.mockReset();
  oauthListConnections.mockResolvedValue([]);
  oauthListBoundMcps.mockReset();
  oauthListBoundMcps.mockResolvedValue([]);
  oauthDisconnect.mockReset();
  oauthDisconnect.mockResolvedValue({ affectedMcpNames: [] });
  oauthUnbindMcp.mockReset();
  oauthUnbindMcp.mockResolvedValue(undefined);
  oauthGetMcpClientConfig.mockReset();
  oauthGetMcpClientConfig.mockResolvedValue({ ...EMPTY_OAUTH_CONFIG_VIEW });
  oauthGetMcpOAuthDefaults.mockReset();
  oauthGetMcpOAuthDefaults.mockResolvedValue({ defaultCallbackUri: 'http://127.0.0.1:48484/callback' });
  oauthSetMcpClientConfig.mockReset();
  oauthSetMcpClientConfig.mockResolvedValue({ ...EMPTY_OAUTH_CONFIG_VIEW });
  oauthBeginAuthorizationForMcp.mockReset();
  // 默认走动态注册形态：pendingId + URL 齐全（复用连接形态在各用例内覆盖）
  oauthBeginAuthorizationForMcp.mockResolvedValue({
    pendingId: 'pending-1',
    authorizationUrl: 'https://auth.example.com/authorize?x=1',
    redirectUri: 'http://127.0.0.1:48484/callback',
    existingConnectionId: null,
  });
  miscOpenExternal.mockReset();
  miscOpenExternal.mockResolvedValue(undefined);
  (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
  useWorkspaceStore.setState({ workspaces: [WS], activeWorkspaceId: 'ws-active', loading: false, error: null });
});

describe('RegisterMcpDialog — 快速创建 MCP：传输二态', () => {
  it('默认本地态：渲染 名称/版本/命令/参数；无 URL 字段', () => {
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    expect(screen.getByLabelText('名称')).toBeInTheDocument();
    expect(screen.getByLabelText('命令')).toBeInTheDocument();
    expect(screen.getByLabelText('参数')).toBeInTheDocument();
    expect(screen.queryByLabelText('URL')).toBeNull();
  });

  it('切到远程态：URL 出现、命令/参数隐藏', () => {
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    expect(screen.getByLabelText('URL')).toBeInTheDocument();
    expect(screen.queryByLabelText('命令')).toBeNull();
    expect(screen.queryByLabelText('参数')).toBeNull();
  });

  it('切换清空对方态字段：本地填命令 → 切远程 → URL 空；切回本地 → 命令空', () => {
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.change(screen.getByLabelText('命令'), { target: { value: 'npx' } });
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    expect((screen.getByLabelText('URL') as HTMLInputElement).value).toBe('');
    fireEvent.click(screen.getByRole('radio', { name: '本地（stdio）' }));
    expect((screen.getByLabelText('命令') as HTMLInputElement).value).toBe('');
  });

  it('远程态 URL 非 http(s)（如 ftp）→ 提交 disabled + 错误提示', () => {
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'm' } });
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'ftp://x.example.com' } });
    expect(screen.getByRole('button', { name: '注册并启动' })).toBeDisabled();
    expect(screen.getByText('URL 必须以 http:// 或 https:// 开头')).toBeInTheDocument();
  });

  it('远程态 http URL → 明文告警但不阻断提交（自建/本地测试）', () => {
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'm' } });
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'http://localhost:8931/mcp' } });
    expect(screen.getByRole('button', { name: '注册并启动' })).toBeEnabled();
    expect(screen.getByText(/非加密 http 连接/)).toBeInTheDocument();
    expect(screen.queryByText(/必须以 http/)).toBeNull();
  });
});

describe('RegisterMcpDialog — env 行编辑（KeyValueRows）', () => {
  it('删除第 1 行 env → 提交 payload env 为空对象', async () => {
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'm' } });
    fireEvent.change(screen.getByLabelText('命令'), { target: { value: 'cmd' } });
    // 高级区默认折叠——展开
    fireEvent.click(screen.getByText('高级：环境变量与工作目录'));
    fireEvent.change(screen.getByLabelText('环境变量名 1'), { target: { value: 'FOO' } });
    fireEvent.change(screen.getByLabelText('环境变量值 1'), { target: { value: 'bar' } });
    fireEvent.click(screen.getByRole('button', { name: '删除第 1 行' }));
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    await waitFor(() => expect(resourceRegisterMcp).toHaveBeenCalledTimes(1));
    const [config] = resourceRegisterMcp.mock.calls[0]!;
    expect(config.env).toEqual({});
  });

  it('env 两行 + cwd → payload 透传', async () => {
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'm' } });
    fireEvent.change(screen.getByLabelText('命令'), { target: { value: 'cmd' } });
    fireEvent.click(screen.getByText('高级：环境变量与工作目录'));
    fireEvent.change(screen.getByLabelText('环境变量名 1'), { target: { value: 'FOO' } });
    fireEvent.change(screen.getByLabelText('环境变量值 1'), { target: { value: 'bar' } });
    fireEvent.click(screen.getByRole('button', { name: '添加环境变量' }));
    fireEvent.change(screen.getByLabelText('环境变量名 2'), { target: { value: 'BAZ' } });
    fireEvent.change(screen.getByLabelText('环境变量值 2'), { target: { value: 'qux' } });
    fireEvent.change(screen.getByLabelText('工作目录'), { target: { value: '/opt/wd' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    await waitFor(() => expect(resourceRegisterMcp).toHaveBeenCalled());
    const [config] = resourceRegisterMcp.mock.calls[0]!;
    expect(config.env).toEqual({ FOO: 'bar', BAZ: 'qux' });
    expect(config.cwd).toBe('/opt/wd');
  });
});

describe('RegisterMcpDialog — args 一行一个', () => {
  it('参数 textarea 按行拆分（含带空格的参数值）', async () => {
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'm' } });
    fireEvent.change(screen.getByLabelText('命令'), { target: { value: 'cmd' } });
    fireEvent.change(screen.getByLabelText('参数'), { target: { value: '-y\nserver.js\n--port 3000' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    await waitFor(() => expect(resourceRegisterMcp).toHaveBeenCalled());
    const [config] = resourceRegisterMcp.mock.calls[0]!;
    expect(config.args).toEqual(['-y', 'server.js', '--port 3000']);
  });
});

describe('RegisterMcpDialog — 远程提交', () => {
  it('远程态提交 payload：transport/url/headers 透传，command 空串', async () => {
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'context7' } });
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://mcp.context7.com/mcp' } });
    fireEvent.click(screen.getByText('高级：请求头'));
    fireEvent.change(screen.getByLabelText('请求头名 1'), { target: { value: 'Authorization' } });
    fireEvent.change(screen.getByLabelText('请求头值 1'), { target: { value: 'Bearer ctx7sk-x' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    await waitFor(() => expect(resourceRegisterMcp).toHaveBeenCalledTimes(1));
    const [config] = resourceRegisterMcp.mock.calls[0]!;
    expect(config).toMatchObject({
      name: 'context7',
      command: '',
      transport: 'streamable_http',
      url: 'https://mcp.context7.com/mcp',
      headers: { Authorization: 'Bearer ctx7sk-x' },
    });
  });
});

describe('RegisterMcpDialog — 同名二段确认', () => {
  it('预检命中 → 警示条 + 按钮变「确认覆盖」且未提交；再点才提交', async () => {
    resourceList.mockResolvedValue([{ slug: 'dup-mcp' }]);
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'dup-mcp' } });
    fireEvent.change(screen.getByLabelText('命令'), { target: { value: 'cmd' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    await waitFor(() => expect(screen.getByText('将覆盖同名服务器：dup-mcp')).toBeInTheDocument());
    expect(resourceRegisterMcp).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '确认覆盖' }));
    await waitFor(() => expect(resourceRegisterMcp).toHaveBeenCalledTimes(1));
  });

  it('警示后改字段 → 重置回一段态（警示条消失）', async () => {
    resourceList.mockResolvedValue([{ slug: 'dup-mcp' }]);
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'dup-mcp' } });
    fireEvent.change(screen.getByLabelText('命令'), { target: { value: 'cmd' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    await waitFor(() => expect(screen.getByText('将覆盖同名服务器：dup-mcp')).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText('命令'), { target: { value: 'cmd2' } });
    expect(screen.queryByText('将覆盖同名服务器：dup-mcp')).toBeNull();
    expect(screen.getByRole('button', { name: '注册并启动' })).toBeInTheDocument();
    // 再触发一次警示后改「参数」字段——同样重置（Task 3 Minor：argsText onChange 缺重置）
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    await waitFor(() => expect(screen.getByText('将覆盖同名服务器：dup-mcp')).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText('参数'), { target: { value: '-y' } });
    expect(screen.queryByText('将覆盖同名服务器：dup-mcp')).toBeNull();
    expect(screen.getByRole('button', { name: '注册并启动' })).toBeInTheDocument();
  });

  it('预检 list 失败 → 不阻塞直接提交（主进程覆盖语义兜底）', async () => {
    resourceList.mockRejectedValue(new Error('net down'));
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'm' } });
    fireEvent.change(screen.getByLabelText('命令'), { target: { value: 'cmd' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    await waitFor(() => expect(resourceRegisterMcp).toHaveBeenCalledTimes(1));
  });
});

describe('RegisterMcpDialog — 既有语义回归', () => {
  it('成功 → mcp.start(activeWorkspaceId, name) + onSuccess + onClose', async () => {
    const onClose = vi.fn();
    const onSuccess = vi.fn();
    render(<RegisterMcpDialog onClose={onClose} onSuccess={onSuccess} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'runner' } });
    fireEvent.change(screen.getByLabelText('命令'), { target: { value: 'cmd' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    await waitFor(() => expect(mcpStart).toHaveBeenCalledWith('ws-active', 'runner'));
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('提交失败 → 红字不关弹窗', async () => {
    resourceRegisterMcp.mockRejectedValueOnce(new Error('启动失败'));
    const onClose = vi.fn();
    render(<RegisterMcpDialog onClose={onClose} onSuccess={() => {}} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'm' } });
    fireEvent.change(screen.getByLabelText('命令'), { target: { value: 'cmd' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    await waitFor(() => expect(screen.getByText('启动失败')).toBeInTheDocument());
    expect(onClose).not.toHaveBeenCalled();
  });

  it('版本留空 → payload version undefined', async () => {
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'm' } });
    fireEvent.change(screen.getByLabelText('命令'), { target: { value: 'cmd' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    await waitFor(() => expect(resourceRegisterMcp).toHaveBeenCalled());
    expect(resourceRegisterMcp.mock.calls[0]![0].version).toBeUndefined();
  });
});

// ── 定义落库即通知父层（onSaved，2026-12-05 修复）─────────────────────────
// 根因：registerMcp / updateMcpEntry 落库成功后启动一失败（非 401）就进 catch，
// onSuccess（修复前父层刷新列表的唯一信号）调不到——已入库条目从列表缺席；
// 401 转授权流程在授权完成前同样不调（授权完成且重试启动成功后仍会调）。
// 修法：落库后立刻回调 onSaved，父层据此重拉列表；启动成功仍照旧
// onSuccess + onClose，启动失败 / 401 时弹窗留在原地报错（或横幅）。
describe('RegisterMcpDialog — 定义落库即通知父层（onSaved）', () => {
  it('新建：注册成功、启动失败（非 401）→ onSaved 一次，onSuccess/onClose 未调，错误文案在场', async () => {
    mcpStart.mockRejectedValueOnce(new Error('MCP server 退出 (code=0)'));
    const onSaved = vi.fn();
    const onSuccess = vi.fn();
    const onClose = vi.fn();
    render(<RegisterMcpDialog onSaved={onSaved} onSuccess={onSuccess} onClose={onClose} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'runner' } });
    fireEvent.change(screen.getByLabelText('命令'), { target: { value: 'not-an-mcp-server' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    // 先等终态（错误红字渲染，整个提交流已走完），再断言回调次数
    expect(await screen.findByText('MCP server 退出 (code=0)')).toBeInTheDocument();
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('新建：注册成功、启动 401（stdio 态只置横幅）→ onSaved 一次、onSuccess 未调（卡片在授权完成前就该可见）', async () => {
    mcpStart.mockRejectedValueOnce(new Error('MCP x 需要授权（HTTP 401）'));
    const onSaved = vi.fn();
    const onSuccess = vi.fn();
    render(<RegisterMcpDialog onSaved={onSaved} onSuccess={onSuccess} onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'x' } });
    fireEvent.change(screen.getByLabelText('命令'), { target: { value: 'npx' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    // stdio 401 分支只置横幅、不自动发起授权——授权等待框（misc.openExternal）不挂载
    expect(await screen.findByText('该服务器需要 OAuth 授权')).toBeInTheDocument();
    expect(miscOpenExternal).not.toHaveBeenCalled();
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('编辑：保存成功、启动失败 → onSaved 一次，onSuccess/onClose 未调', async () => {
    resourceGetMcpEditView.mockResolvedValue({
      name: 'my-mcp',
      transport: 'stdio',
      version: '1.0.0',
      command: 'npx',
      args: [],
      env: {},
      headers: {},
      enabled: true,
    });
    mcpStart.mockRejectedValueOnce(new Error('MCP my-mcp 启动失败'));
    const onSaved = vi.fn();
    const onSuccess = vi.fn();
    const onClose = vi.fn();
    render(<RegisterMcpDialog edit={{ name: 'my-mcp' }} onSaved={onSaved} onSuccess={onSuccess} onClose={onClose} />);
    fireEvent.click(await screen.findByRole('button', { name: '保存' }));
    // 先等终态（错误红字渲染），再断言回调次数
    expect(await screen.findByText('MCP my-mcp 启动失败')).toBeInTheDocument();
    expect(resourceUpdateMcpEntry).toHaveBeenCalledTimes(1);
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('新建全成功：onSaved 一次且先于 onSuccess（共享数组记序）；onClose 一次', async () => {
    const calls: string[] = [];
    const onClose = vi.fn();
    render(
      <RegisterMcpDialog
        onSaved={() => calls.push('saved')}
        onSuccess={() => calls.push('success')}
        onClose={onClose}
      />,
    );
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'ok' } });
    fireEvent.change(screen.getByLabelText('命令'), { target: { value: 'cmd' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(calls).toEqual(['saved', 'success']);
  });

  it('注册本身失败：onSaved 不调（定义未落库，不得误报刷新）', async () => {
    resourceRegisterMcp.mockRejectedValueOnce(new Error('注册失败'));
    const onSaved = vi.fn();
    render(<RegisterMcpDialog onSaved={onSaved} onSuccess={() => {}} onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'm' } });
    fireEvent.change(screen.getByLabelText('命令'), { target: { value: 'cmd' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    expect(await screen.findByText('注册失败')).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });
});

// ── Task 16：401 内联认证（spec §13，预览 v2 区块 G）─────────────────────
// ── R8：新建态不渲染认证区块（认证只在编辑态与提交后 401 横幅出现；
// 新建时 MCP 尚未注册，区块里的「授权」必然失败，展示即误导）──────────
describe('RegisterMcpDialog — 新建态不渲染认证区块（R8）', () => {
  it('新建（默认 stdio 态）：无「认证」区块', () => {
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    expect(screen.queryByText('认证')).toBeNull();
  });

  it('新建切远程（HTTP）态：仍无「认证」区块', () => {
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    expect(screen.queryByText('认证')).toBeNull();
    // Task 8：认证方式默认「无」——字段组不出现
    expect(screen.queryByLabelText('Client ID')).toBeNull();
  });

  it('编辑态（http）：已绑定 OAuth → 直接渲染「认证」区块', async () => {
    resourceGetMcpEditView.mockResolvedValue({
      name: 'notion',
      transport: 'streamable_http',
      version: '1.0.0',
      command: '',
      args: [],
      env: {},
      url: 'https://mcp.notion.com/mcp',
      headers: {},
      enabled: true,
      oauthConnectionId: 'conn-1',
    });
    render(<RegisterMcpDialog edit={{ name: 'notion' }} onClose={() => {}} onSuccess={() => {}} />);
    expect(await screen.findByText('认证')).toBeInTheDocument();
    // 已绑定 = 有状态要管理，直接可见；不出现「高级：OAuth 授权」折叠入口
    expect(screen.queryByText('高级：OAuth 授权')).toBeNull();
  });

  it('编辑态（http）未绑定：无 OAuth 字段组，只有「认证方式」选择器（R12：binding 即标记）', async () => {
    resourceGetMcpEditView.mockResolvedValue({
      name: 'context7',
      transport: 'streamable_http',
      version: '1.0.0',
      command: '',
      args: [],
      env: {},
      url: 'https://mcp.context7.com/mcp',
      headers: { Authorization: 'Bearer manual-token' },
      enabled: true,
    });
    render(<RegisterMcpDialog edit={{ name: 'context7' }} onClose={() => {}} onSuccess={() => {}} />);
    await screen.findByLabelText('URL');
    expect(screen.queryByText('认证')).toBeNull();
    expect(screen.queryByText('高级：OAuth 授权')).toBeNull();
    // Task 8：未绑定 + 预注册设置为空 → 认证方式保持「无」，字段组不出现
    expect(screen.getByRole('radio', { name: '无' })).toBeChecked();
    expect(screen.queryByLabelText('Client ID')).toBeNull();
  });

  it('编辑态不渲染传输类型切换器，改只读说明（R12）', async () => {
    resourceGetMcpEditView.mockResolvedValue({
      name: 'my-mcp',
      transport: 'stdio',
      version: '1.0.0',
      command: 'npx',
      args: [],
      env: {},
      headers: {},
      enabled: true,
    });
    render(<RegisterMcpDialog edit={{ name: 'my-mcp' }} onClose={() => {}} onSuccess={() => {}} />);
    // 文本跨 span 拆分，用函数匹配器断言整行
    expect(
      await screen.findByText((_, el) => el?.tagName === 'DIV' && el.textContent === '传输类型：本地（stdio）'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: '本地（stdio）' })).toBeNull();
    expect(screen.queryByRole('radio', { name: '远程（HTTP）' })).toBeNull();
  });

  it('编辑态（stdio）：OAuth 区块仍在「高级：环境变量与工作目录」内且默认收起', async () => {
    resourceGetMcpEditView.mockResolvedValue({
      name: 'local-gh',
      transport: 'stdio',
      version: '1.0.0',
      command: 'node',
      args: ['server.js'],
      env: {},
      headers: {},
      enabled: true,
      oauthConnectionId: 'conn-1',
      oauthEnvVar: 'GITHUB_TOKEN',
    });
    render(<RegisterMcpDialog edit={{ name: 'local-gh' }} onClose={() => {}} onSuccess={() => {}} />);
    const summary = await screen.findByText('高级：环境变量与工作目录');
    const details = summary.closest('details');
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
  });
});

describe('RegisterMcpDialog — 401 需要授权横幅（Task 16）', () => {
  it('mcp.start 401 → 「需要授权」横幅 + 去授权按钮，原始红字被横幅替代（R9）', async () => {
    mcpStart.mockRejectedValueOnce(new Error('MCP github-mcp 需要授权（HTTP 401）'));
    const onClose = vi.fn();
    render(<RegisterMcpDialog onClose={onClose} onSuccess={() => {}} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'github-mcp' } });
    fireEvent.change(screen.getByLabelText('命令'), { target: { value: 'npx' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    expect(await screen.findByText('该服务器需要 OAuth 授权')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '去授权' })).toBeInTheDocument();
    expect(screen.queryByText('MCP github-mcp 需要授权（HTTP 401）')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('非 401 启动失败 → 不渲染横幅（错误路径专项）', async () => {
    mcpStart.mockRejectedValueOnce(new Error('MCP runner 连接超时'));
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'runner' } });
    fireEvent.change(screen.getByLabelText('命令'), { target: { value: 'cmd' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    expect(await screen.findByText('MCP runner 连接超时')).toBeInTheDocument();
    expect(screen.queryByText('该服务器需要 OAuth 授权')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '去授权' })).not.toBeInTheDocument();
  });
});

// ── P2.5 Task 3：编辑模式（edit prop；spec §3.4/D4）─────────────────────
// mount 拉取 getMcpEditView 预填全字段；提交分流到 updateMcpEntry
// （name 引用键不可改）；无同名二段确认；加载失败红字。
describe('RegisterMcpDialog — 编辑模式（P2.5 Task 3）', () => {
  const STDIO_VIEW: McpEditView = {
    name: 'my-mcp',
    transport: 'stdio',
    version: '1.0.0',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    env: { GITHUB_TOKEN: 'ghp_x' },
    headers: {},
    cwd: '/opt/wd',
    enabled: true,
  };

  const HTTP_VIEW: McpEditView = {
    name: 'context7',
    transport: 'streamable_http',
    version: '1.0.0',
    command: '',
    args: [],
    env: {},
    url: 'https://mcp.context7.com/mcp',
    headers: { Authorization: 'Bearer ctx7sk-x' },
    enabled: true,
  };

  it('edit stdio 条目：mount 拉取视图并全字段预填（命令/参数按行 join/env 行/version 缺省留空/cwd；传输态 stdio）', async () => {
    resourceGetMcpEditView.mockResolvedValue(STDIO_VIEW);
    render(<RegisterMcpDialog edit={{ name: 'my-mcp' }} onClose={() => {}} onSuccess={() => {}} />);
    expect(await screen.findByLabelText('命令')).toBeInTheDocument();
    expect(resourceGetMcpEditView).toHaveBeenCalledWith('my-mcp');
    // stdio 编辑不发起 OAuth 预注册设置读取（认证方式选择器只在远程态渲染，多等一次 IPC 纯浪费）
    expect(oauthGetMcpClientConfig).not.toHaveBeenCalled();
    expect((screen.getByLabelText('命令') as HTMLInputElement).value).toBe('npx');
    expect((screen.getByLabelText('参数') as HTMLTextAreaElement).value).toBe(
      '-y\n@modelcontextprotocol/server-github',
    );
    // version '1.0.0' 是 electron 端缺省值——不回显（提交仍落 1.0.0，闭环不降级）
    expect((screen.getByLabelText('版本') as HTMLInputElement).value).toBe('');
    // 高级区折叠：展开后断言 env 行与 cwd
    fireEvent.click(screen.getByText('高级：环境变量与工作目录'));
    expect((screen.getByLabelText('环境变量名 1') as HTMLInputElement).value).toBe('GITHUB_TOKEN');
    expect((screen.getByLabelText('环境变量值 1') as HTMLInputElement).value).toBe('ghp_x');
    expect((screen.getByLabelText('工作目录') as HTMLInputElement).value).toBe('/opt/wd');
    // 传输态 stdio：URL 字段不出现
    expect(screen.queryByLabelText('URL')).toBeNull();
  });

  it('edit 远程条目：预填 url/headers 行，传输态 http', async () => {
    resourceGetMcpEditView.mockResolvedValue(HTTP_VIEW);
    render(<RegisterMcpDialog edit={{ name: 'context7' }} onClose={() => {}} onSuccess={() => {}} />);
    expect(await screen.findByLabelText('URL')).toBeInTheDocument();
    expect((screen.getByLabelText('URL') as HTMLInputElement).value).toBe('https://mcp.context7.com/mcp');
    fireEvent.click(screen.getByText('高级：请求头'));
    expect((screen.getByLabelText('请求头名 1') as HTMLInputElement).value).toBe('Authorization');
    expect((screen.getByLabelText('请求头值 1') as HTMLInputElement).value).toBe('Bearer ctx7sk-x');
    // 传输态 http：命令/参数字段不出现
    expect(screen.queryByLabelText('命令')).toBeNull();
    expect(screen.queryByLabelText('参数')).toBeNull();
  });

  it('名称 Input disabled（name 是 agent 引用键，编辑不可改）', async () => {
    resourceGetMcpEditView.mockResolvedValue(STDIO_VIEW);
    render(<RegisterMcpDialog edit={{ name: 'my-mcp' }} onClose={() => {}} onSuccess={() => {}} />);
    expect(await screen.findByLabelText('名称')).toBeDisabled();
  });

  it('提交走 updateMcpEntry(name, payload)（非 registerMcp）→ mcp.start + onSuccess + onClose', async () => {
    resourceGetMcpEditView.mockResolvedValue(STDIO_VIEW);
    const onClose = vi.fn();
    const onSuccess = vi.fn();
    render(<RegisterMcpDialog edit={{ name: 'my-mcp' }} onClose={onClose} onSuccess={onSuccess} />);
    expect(await screen.findByLabelText('命令')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(resourceUpdateMcpEntry).toHaveBeenCalledTimes(1));
    const [editName, payload] = resourceUpdateMcpEntry.mock.calls[0]!;
    expect(editName).toBe('my-mcp');
    expect(payload).toEqual({
      version: undefined,
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_TOKEN: 'ghp_x' },
      cwd: '/opt/wd',
    });
    expect(resourceRegisterMcp).not.toHaveBeenCalled();
    expect(mcpStart).toHaveBeenCalledWith('ws-active', 'my-mcp');
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('edit 模式无同名二段确认：list 预检返回同名也不出现警示条（且不调 list）', async () => {
    resourceList.mockResolvedValue([{ slug: 'my-mcp' }]);
    resourceGetMcpEditView.mockResolvedValue(STDIO_VIEW);
    render(<RegisterMcpDialog edit={{ name: 'my-mcp' }} onClose={() => {}} onSuccess={() => {}} />);
    expect(await screen.findByLabelText('命令')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(resourceUpdateMcpEntry).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/将覆盖同名服务器/)).toBeNull();
    expect(resourceList).not.toHaveBeenCalled();
  });

  it('getMcpEditView reject → 红字「读取 MCP 配置失败：…」', async () => {
    resourceGetMcpEditView.mockRejectedValue(new Error('MCP my-mcp 未注册'));
    render(<RegisterMcpDialog edit={{ name: 'my-mcp' }} onClose={() => {}} onSuccess={() => {}} />);
    await waitFor(() =>
      expect(screen.getByText('读取 MCP 配置失败：MCP my-mcp 未注册')).toBeInTheDocument(),
    );
    expect(resourceUpdateMcpEntry).not.toHaveBeenCalled();
  });

  it('版本防降级回归锁：预填 version 2.1.0 → 提交 updateMcpEntry 收到 version 2.1.0', async () => {
    // electron UPDATE 是全字段替换，version 省略会静默回落 '1.0.0'——
    // 非缺省版本必须回显并原值回传，否则已存 '2.1.0' 的条目被降级
    resourceGetMcpEditView.mockResolvedValue({ ...STDIO_VIEW, version: '2.1.0' });
    render(<RegisterMcpDialog edit={{ name: 'my-mcp' }} onClose={() => {}} onSuccess={() => {}} />);
    expect(await screen.findByLabelText('命令')).toBeInTheDocument();
    expect((screen.getByLabelText('版本') as HTMLInputElement).value).toBe('2.1.0');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(resourceUpdateMcpEntry).toHaveBeenCalledTimes(1));
    expect(resourceUpdateMcpEntry.mock.calls[0]![1].version).toBe('2.1.0');
  });
});

// ── Task 8：认证方式选择器 + OAuth 预注册设置随表单一次保存（预览 v2 §1）──
// 远程态：URL 下方「认证方式」（无/OAuth，Segmented 同款）；选 OAuth 出字段组、
// 按钮变「注册并授权」。提交顺序：镜像校验（有错不发任何请求）→ 注册/覆盖更新 →
// setMcpClientConfig（新建态草稿全空不保存；编辑未绑定态一律保存、清空即清空；
// 已绑定态跳过；被拒 → OAuthErrorBlock、不启动）→ mcp.start。
describe('RegisterMcpDialog — 认证方式与 OAuth 设置（Task 8）', () => {
  it('远程新建：认证方式默认「无」，无 Client ID 字段，按钮「注册并启动」；切到 OAuth 出现字段组，按钮变「注册并授权」', async () => {
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    expect(screen.getByRole('radio', { name: '无' })).toBeChecked();
    expect(screen.queryByLabelText('Client ID')).toBeNull();
    expect(screen.getByRole('button', { name: '注册并启动' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'OAuth' }));
    expect(await screen.findByLabelText('Client ID')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '注册并授权' })).toBeInTheDocument();
    // 默认回调地址来自 oauth:getMcpOAuthDefaults（锁成功路径——defaults effect 被删则此断言红）
    expect(await screen.findByText('http://127.0.0.1:48484/callback', { selector: 'code' })).toBeInTheDocument();
  });

  it('镜像校验不过：不再发请求，字段红字 role=alert 在回调地址覆盖下方、旧 general 红字被清', async () => {
    // 先制造一条 general 错误（启动失败、非 401）——校验不过时它必须被清掉：
    // 字段级红字才是可操作的，两路错误不同现
    mcpStart.mockRejectedValueOnce(new Error('MCP m 连接超时'));
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    fireEvent.click(screen.getByRole('radio', { name: 'OAuth' }));
    fireEvent.change(await screen.findByLabelText('名称'), { target: { value: 'm' } });
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://mcp.example.com/mcp' } });
    fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: 'client-1' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并授权' }));
    expect(await screen.findByText('MCP m 连接超时')).toBeInTheDocument();
    // 再展开「更多设置」，把回调地址覆盖填成非回环地址（镜像校验必拒）→ 再提交
    fireEvent.click(screen.getByText('更多设置（Scope / 回调地址覆盖 / 授权服务器元数据地址）'));
    fireEvent.change(screen.getByLabelText('回调地址覆盖'), { target: { value: 'https://example.com/cb' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并授权' }));
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.map((el) => el.textContent).join('\n')).toContain('回调地址覆盖必须是');
    expect(screen.queryByText('MCP m 连接超时')).toBeNull();
    // 校验失败提前返回：第二次提交不发任何请求（两调各停在第一次的次数）
    expect(resourceRegisterMcp).toHaveBeenCalledTimes(1);
    expect(mcpStart).toHaveBeenCalledTimes(1);
  });

  it('远程切 OAuth 后切回本地：OAuth 态复位——按钮回「注册并启动」，提交不调 setMcpClientConfig', async () => {
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    fireEvent.click(screen.getByRole('radio', { name: 'OAuth' }));
    // 草稿填成非空——复位必须连草稿一起清，否则提交仍带保存副作用
    fireEvent.change(await screen.findByLabelText('Client ID'), { target: { value: 'client-1' } });
    fireEvent.click(screen.getByRole('radio', { name: '本地（stdio）' }));
    expect(screen.getByRole('button', { name: '注册并启动' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'm' } });
    fireEvent.change(screen.getByLabelText('命令'), { target: { value: 'cmd' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    await waitFor(() => expect(mcpStart).toHaveBeenCalledTimes(1));
    expect(oauthSetMcpClientConfig).not.toHaveBeenCalled();
    // 切回远程：从「无」重新开始（与 URL 等字段被清空一致），字段组不出现
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    expect(screen.getByRole('radio', { name: '无' })).toBeChecked();
    expect(screen.queryByLabelText('Client ID')).toBeNull();
  });

  it('提交顺序：registerMcp → setMcpClientConfig(名, 草稿) → mcp.start（按 invocationCallOrder）', async () => {
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    fireEvent.click(screen.getByRole('radio', { name: 'OAuth' }));
    fireEvent.change(await screen.findByLabelText('名称'), { target: { value: 'gh' } });
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://mcp.example.com/mcp' } });
    fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: 'client-1' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并授权' }));
    await waitFor(() => expect(mcpStart).toHaveBeenCalledTimes(1));
    expect(resourceRegisterMcp).toHaveBeenCalledTimes(1);
    expect(oauthSetMcpClientConfig).toHaveBeenCalledTimes(1);
    const registerOrder = resourceRegisterMcp.mock.invocationCallOrder[0]!;
    const saveOrder = oauthSetMcpClientConfig.mock.invocationCallOrder[0]!;
    const startOrder = mcpStart.mock.invocationCallOrder[0]!;
    expect(registerOrder).toBeLessThan(saveOrder);
    expect(saveOrder).toBeLessThan(startOrder);
    // 名与注册用名一致（targetName）；草稿经 draftToInput（本次 Secret 输入为空 → 保留现值 undefined）
    expect(oauthSetMcpClientConfig).toHaveBeenCalledWith('gh', {
      clientId: 'client-1',
      scope: '',
      redirectUri: '',
      authServerMetadataUrl: '',
      clientSecret: undefined,
    });
  });

  it('草稿为空：不调 setMcpClientConfig；setMcpClientConfig 拒绝：OAuthErrorBlock 显示文案、不调 mcp.start', async () => {
    // 前半：选了 OAuth 但草稿全空 → 不保存设置（注册与启动照常走）
    const { unmount } = render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    fireEvent.click(screen.getByRole('radio', { name: 'OAuth' }));
    fireEvent.change(await screen.findByLabelText('名称'), { target: { value: 'bare' } });
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://mcp.example.com/mcp' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并授权' }));
    await waitFor(() => expect(mcpStart).toHaveBeenCalledTimes(1));
    expect(oauthSetMcpClientConfig).not.toHaveBeenCalled();
    unmount();

    // 后半：填了设置但保存被拒 → OAuth 错误块显示首行文案、不再启动
    oauthSetMcpClientConfig.mockRejectedValueOnce(new Error('OAuth 设置保存失败\n• Client ID 超长'));
    mcpStart.mockClear();
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    fireEvent.click(screen.getByRole('radio', { name: 'OAuth' }));
    fireEvent.change(await screen.findByLabelText('名称'), { target: { value: 'refused' } });
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://mcp.example.com/mcp' } });
    fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: 'client-1' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并授权' }));
    expect(await screen.findByTestId('oauth-error-headline')).toHaveTextContent('OAuth 设置保存失败');
    expect(mcpStart).not.toHaveBeenCalled();
  });

  it('getMcpOAuthDefaults 失败：字段组仍渲染、回调地址行显示「读取中…」，注册与启动照常', async () => {
    oauthGetMcpOAuthDefaults.mockRejectedValue(new Error('defaults down'));
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    fireEvent.click(screen.getByRole('radio', { name: 'OAuth' }));
    expect(await screen.findByLabelText('Client ID')).toBeInTheDocument();
    expect(screen.getByText('读取中…')).toBeInTheDocument();
    // Review Focus ③：defaults 拉取失败不阻塞注册（草稿为空不保存设置，直接注册启动）
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'm' } });
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://mcp.example.com/mcp' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并授权' }));
    await waitFor(() => expect(mcpStart).toHaveBeenCalledTimes(1));
    expect(resourceRegisterMcp).toHaveBeenCalledTimes(1);
    expect(oauthSetMcpClientConfig).not.toHaveBeenCalled();
  });

  it('编辑态已绑定：只读行「认证方式：OAuth」，页面只有折叠里的那一个 Client ID 字段', async () => {
    resourceGetMcpEditView.mockResolvedValue({
      name: 'notion',
      transport: 'streamable_http',
      version: '1.0.0',
      command: '',
      args: [],
      env: {},
      url: 'https://mcp.notion.com/mcp',
      headers: {},
      enabled: true,
      oauthConnectionId: 'conn-1',
    });
    render(<RegisterMcpDialog edit={{ name: 'notion' }} onClose={() => {}} onSuccess={() => {}} />);
    // 文本跨 span 拆分，用函数匹配器断言整行（写法同「传输类型」只读行用例）
    expect(
      await screen.findByText((_, el) => el?.tagName === 'DIV' && el.textContent === '认证方式：OAuth'),
    ).toBeInTheDocument();
    // 绑定即只读：不渲染认证方式选择器
    expect(screen.queryByRole('radio', { name: '无' })).toBeNull();
    // 新表单不渲染 OAuth 字段组——展开认证区块的「高级：OAuth 设置」后，
    // 页面上的 Client ID 只有折叠区里那一个
    fireEvent.click(screen.getByText('高级：OAuth 设置'));
    expect((await screen.findAllByLabelText('Client ID')).length).toBe(1);
  });

  it('编辑态未绑定但设置非空：认证方式为 OAuth、字段预填', async () => {
    resourceGetMcpEditView.mockResolvedValue({
      name: 'context7',
      transport: 'streamable_http',
      version: '1.0.0',
      command: '',
      args: [],
      env: {},
      url: 'https://mcp.context7.com/mcp',
      headers: {},
      enabled: true,
    });
    oauthGetMcpClientConfig.mockResolvedValue({
      clientId: 'momo-studio',
      scope: 'read',
      redirectUri: '',
      authServerMetadataUrl: '',
      hasClientSecret: true,
    });
    render(<RegisterMcpDialog edit={{ name: 'context7' }} onClose={() => {}} onSuccess={() => {}} />);
    expect(await screen.findByLabelText('Client ID')).toHaveValue('momo-studio');
    expect(screen.getByRole('radio', { name: 'OAuth' })).toBeChecked();
    // 只清除 Secret 再保存：编辑未绑定态一律保存（不受草稿全空门限制），落 clientSecret: null
    fireEvent.click(screen.getByRole('button', { name: '清除' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(oauthSetMcpClientConfig).toHaveBeenCalledTimes(1));
    expect(oauthSetMcpClientConfig).toHaveBeenCalledWith('context7', expect.objectContaining({ clientSecret: null }));
  });

  it('编辑态未绑定但设置非空：表单等 OAuth 初值落定才渲染——首帧即 OAuth 选中，无「先画无后翻」覆盖窗口', async () => {
    resourceGetMcpEditView.mockResolvedValue({
      name: 'context7',
      transport: 'streamable_http',
      version: '1.0.0',
      command: '',
      args: [],
      env: {},
      url: 'https://mcp.context7.com/mcp',
      headers: {},
      enabled: true,
    });
    // 手动 deferred 卡住 getMcpClientConfig，观察「视图就位、初值未落定」的窗口
    let resolveConfig!: (value: McpOAuthClientConfigView) => void;
    oauthGetMcpClientConfig.mockImplementation(
      () => new Promise<McpOAuthClientConfigView>((resolve) => {
        resolveConfig = resolve;
      }),
    );
    render(<RegisterMcpDialog edit={{ name: 'context7' }} onClose={() => {}} onSuccess={() => {}} />);
    // 视图 promise 已落定（配置读取已在 .then 里发起）但初值未落定：表单仍是加载占位
    await waitFor(() => expect(oauthGetMcpClientConfig).toHaveBeenCalledWith('context7'));
    expect(screen.getByText('加载中…')).toBeInTheDocument();
    expect(screen.queryByLabelText('名称')).toBeNull();
    expect(screen.queryByRole('radio', { name: 'OAuth' })).toBeNull();
    // 初值落定：首帧即 OAuth 选中、草稿预填——不存在先画「无」再翻 OAuth 的覆盖窗口
    resolveConfig({ clientId: 'momo-studio', scope: '', redirectUri: '', authServerMetadataUrl: '', hasClientSecret: true });
    expect(await screen.findByRole('radio', { name: 'OAuth' })).toBeChecked();
    expect(screen.getByLabelText('Client ID')).toHaveValue('momo-studio');
  });

  it('编辑态未绑定的读取被拒（未注册过 OAuth 的最常见远程编辑路径）：认证方式保持「无」、无读取失败红字', async () => {
    resourceGetMcpEditView.mockResolvedValue({
      name: 'fresh',
      transport: 'streamable_http',
      version: '1.0.0',
      command: '',
      args: [],
      env: {},
      url: 'https://mcp.example.com/mcp',
      headers: {},
      enabled: true,
    });
    // 内层 .catch 是承重件：reject =「未注册」裁定为认证方式「无」。若删掉它，
    // reject 直达外层 .catch——每一条从未配过 OAuth 的远程条目打开编辑弹窗都显示红字
    oauthGetMcpClientConfig.mockRejectedValueOnce(new Error('MCP fresh 未注册'));
    render(<RegisterMcpDialog edit={{ name: 'fresh' }} onClose={() => {}} onSuccess={() => {}} />);
    await screen.findByLabelText('URL');
    expect(screen.getByRole('radio', { name: '无' })).toBeChecked();
    expect(screen.queryByText(/读取 MCP 配置失败/)).toBeNull();
    expect(screen.queryByLabelText('Client ID')).toBeNull();
  });

  it('仅存 Secret 的条目：只清除再保存仍落 clientSecret: null（编辑未绑定态一律保存）', async () => {
    resourceGetMcpEditView.mockResolvedValue({
      name: 'secretly',
      transport: 'streamable_http',
      version: '1.0.0',
      command: '',
      args: [],
      env: {},
      url: 'https://mcp.example.com/mcp',
      headers: {},
      enabled: true,
    });
    // 四项全空 + 已存 Secret：hasClientSecret 是认证方式判定与 draftIsBlank 的唯一信号
    oauthGetMcpClientConfig.mockResolvedValue({
      clientId: '',
      scope: '',
      redirectUri: '',
      authServerMetadataUrl: '',
      hasClientSecret: true,
    });
    render(<RegisterMcpDialog edit={{ name: 'secretly' }} onClose={() => {}} onSuccess={() => {}} />);
    expect(await screen.findByLabelText('Client ID')).toHaveValue('');
    expect(screen.getByRole('radio', { name: 'OAuth' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: '清除' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(oauthSetMcpClientConfig).toHaveBeenCalledTimes(1));
    expect(oauthSetMcpClientConfig).toHaveBeenCalledWith('secretly', {
      clientId: '',
      scope: '',
      redirectUri: '',
      authServerMetadataUrl: '',
      clientSecret: null,
    });
  });

  it('编辑态未绑定：四项全清后保存仍调 setMcpClientConfig（撤销预注册、回到动态注册的入口）', async () => {
    resourceGetMcpEditView.mockResolvedValue({
      name: 'context7',
      transport: 'streamable_http',
      version: '1.0.0',
      command: '',
      args: [],
      env: {},
      url: 'https://mcp.context7.com/mcp',
      headers: {},
      enabled: true,
    });
    oauthGetMcpClientConfig.mockResolvedValue({
      clientId: 'momo-studio',
      scope: '',
      redirectUri: '',
      authServerMetadataUrl: '',
      hasClientSecret: false,
    });
    render(<RegisterMcpDialog edit={{ name: 'context7' }} onClose={() => {}} onSuccess={() => {}} />);
    const clientId = await screen.findByLabelText('Client ID');
    expect(screen.getByRole('radio', { name: 'OAuth' })).toBeChecked();
    // 用户清空唯一填过的 Client ID：草稿全空，但编辑态必须落库（否则库里旧值仍在、无入口撤销）
    fireEvent.change(clientId, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(oauthSetMcpClientConfig).toHaveBeenCalledTimes(1));
    expect(oauthSetMcpClientConfig).toHaveBeenCalledWith('context7', {
      clientId: '',
      scope: '',
      redirectUri: '',
      authServerMetadataUrl: '',
      clientSecret: undefined,
    });
  });

  it('编辑态已绑定：提交不调 setMcpClientConfig（空草稿不得覆盖库里已存设置）', async () => {
    const onClose = vi.fn();
    resourceGetMcpEditView.mockResolvedValue({
      name: 'notion',
      transport: 'streamable_http',
      version: '1.0.0',
      command: '',
      args: [],
      env: {},
      url: 'https://mcp.notion.com/mcp',
      headers: {},
      enabled: true,
      oauthConnectionId: 'conn-1',
    });
    render(<RegisterMcpDialog edit={{ name: 'notion' }} onClose={onClose} onSuccess={() => {}} />);
    await screen.findByLabelText('URL');
    // 已绑定 = 认证方式只读、字段组由认证区块接管；弹窗表单里的空草稿不是用户清空
    expect(screen.queryByRole('radio', { name: 'OAuth' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(oauthSetMcpClientConfig).not.toHaveBeenCalled();
  });

  // ── 终审修复 2026-12-02：撤销授权不得连带抹掉预注册设置 ──────────────
  // 撤销只清绑定列（主进程 unbindConnectionFromMcp），不动 oauth_client_json；
  // 但绑定期草稿从未预填（预填链对已绑定条目早退）——旧实现里撤销后提交会用
  // 四项空串整体覆盖设置（数据丢失）。现在撤销后先锁就绪位、重读设置再放行。
  const BOUND_HTTP_VIEW: McpEditView = {
    name: 'notion',
    transport: 'streamable_http',
    version: '1.0.0',
    command: '',
    args: [],
    env: {},
    url: 'https://mcp.notion.com/mcp',
    headers: {},
    enabled: true,
    oauthConnectionId: 'conn-1',
  };
  const CONNECTION_VIEW = {
    id: 'conn-1',
    displayName: 'Notion',
    accountLabel: '',
    status: 'connected' as const,
    scopes: '',
    expiresAt: null,
    source: 'mcp' as const,
  };

  /** 渲染已绑定编辑态并走完「撤销授权…」两步确认 */
  const renderAndRevoke = async (onClose: () => void): Promise<void> => {
    resourceGetMcpEditView.mockResolvedValue(BOUND_HTTP_VIEW);
    oauthListConnections.mockResolvedValue([CONNECTION_VIEW]);
    oauthListBoundMcps.mockResolvedValue(['notion']);
    oauthDisconnect.mockResolvedValue({ affectedMcpNames: ['notion'] });
    oauthUnbindMcp.mockResolvedValue(undefined);
    render(<RegisterMcpDialog edit={{ name: 'notion' }} onClose={onClose} onSuccess={() => {}} />);
    await screen.findByLabelText('URL');
    fireEvent.click(await screen.findByText('撤销授权…'));
    fireEvent.click(await screen.findByRole('button', { name: '确认撤销' }));
    // 撤销落定：只读行消失、绑定态认证区块卸载（认证方式选择器出现）
    expect(await screen.findByRole('radio', { name: '无' })).toBeInTheDocument();
  };

  it('已绑定 → 撤销授权 → 重读在途时保存：setMcpClientConfig 未被调用（空草稿不得抹掉库里设置）', async () => {
    // 重读设置卡住：停在「绑定已清、草稿尚未回填」的窗口
    let resolveConfig!: (value: McpOAuthClientConfigView) => void;
    oauthGetMcpClientConfig.mockImplementation(
      () => new Promise<McpOAuthClientConfigView>((resolve) => { resolveConfig = resolve; }),
    );
    const onClose = vi.fn();
    await renderAndRevoke(onClose);
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(oauthSetMcpClientConfig).not.toHaveBeenCalled();
    // 释放在途重读（避免卸载后悬着的 promise；就绪位此后才置真）
    await act(async () => {
      resolveConfig({ clientId: 'library-client', scope: '', redirectUri: '', authServerMetadataUrl: '', hasClientSecret: false });
    });
  });

  it('已绑定 → 撤销授权 → 重读回填库里的设置；此后再保存把该值写回（撤销不丢设置）', async () => {
    oauthGetMcpClientConfig.mockResolvedValue({
      clientId: 'library-client',
      scope: 'read',
      redirectUri: '',
      authServerMetadataUrl: '',
      hasClientSecret: false,
    });
    await renderAndRevoke(() => {});
    // 重读落定：认证方式回到 OAuth、Client ID 显示库里的真值
    await waitFor(() => expect(screen.getByLabelText('Client ID')).toHaveValue('library-client'));
    expect(screen.getByRole('radio', { name: 'OAuth' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(oauthSetMcpClientConfig).toHaveBeenCalledTimes(1));
    expect(oauthSetMcpClientConfig).toHaveBeenCalledWith('notion', {
      clientId: 'library-client',
      scope: 'read',
      redirectUri: '',
      authServerMetadataUrl: '',
      clientSecret: undefined,
    });
  });

  it('已绑定 → 撤销授权 → 点保存后在途重读才落定：仍不调 setMcpClientConfig（判定读入口快照，不读实时就绪位）', async () => {
    // 重读设置卡住；提交里的 updateMcpEntry 也卡住——制造「提交已发出、重读在往返中落定」的窗口
    let resolveConfig!: (value: McpOAuthClientConfigView) => void;
    oauthGetMcpClientConfig.mockImplementation(
      () => new Promise<McpOAuthClientConfigView>((resolve) => { resolveConfig = resolve; }),
    );
    let resolveUpdate!: () => void;
    resourceUpdateMcpEntry.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveUpdate = resolve; }),
    );
    const onClose = vi.fn();
    await renderAndRevoke(onClose);
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(resourceUpdateMcpEntry).toHaveBeenCalledTimes(1));
    // 提交已在 IPC 往返中：此刻重读落定（就绪位移到真、草稿回填库里的真值）
    await act(async () => {
      resolveConfig({ clientId: 'library-client', scope: 'read', redirectUri: '', authServerMetadataUrl: '', hasClientSecret: false });
    });
    expect(screen.getByLabelText('Client ID')).toHaveValue('library-client');
    await act(async () => { resolveUpdate(); });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    // 这次提交在点击那一刻拿到的是撤销后的空草稿 / 未就绪位——不落库（落库即四项空串整体覆盖）
    expect(oauthSetMcpClientConfig).not.toHaveBeenCalled();
  });

  it('已绑定 → 撤销授权 → 重读落定前：OAuth 字段组禁用（手输必被重读结果覆写或清掉）', async () => {
    let resolveConfig!: (value: McpOAuthClientConfigView) => void;
    oauthGetMcpClientConfig.mockImplementation(
      () => new Promise<McpOAuthClientConfigView>((resolve) => { resolveConfig = resolve; }),
    );
    await renderAndRevoke(() => {});
    // 重读在途：草稿不可信——字段组已渲染但禁用
    expect(screen.getByLabelText('Client ID')).toBeDisabled();
    await act(async () => {
      resolveConfig({ clientId: 'library-client', scope: '', redirectUri: '', authServerMetadataUrl: '', hasClientSecret: false });
    });
    // 落定：回填库里的真值并恢复可编辑
    await waitFor(() => expect(screen.getByLabelText('Client ID')).toHaveValue('library-client'));
    expect(screen.getByLabelText('Client ID')).toBeEnabled();
  });

  it('编辑态未绑定：getMcpClientConfig 因「密钥环不可用」被拒 → 认证方式「无」+ 可关闭的黄字提示', async () => {
    resourceGetMcpEditView.mockResolvedValue({
      name: 'keyless',
      transport: 'streamable_http',
      version: '1.0.0',
      command: '',
      args: [],
      env: {},
      url: 'https://mcp.example.com/mcp',
      headers: {},
      enabled: true,
    });
    oauthGetMcpClientConfig.mockRejectedValueOnce(new Error('密钥环不可用'));
    render(<RegisterMcpDialog edit={{ name: 'keyless' }} onClose={() => {}} onSuccess={() => {}} />);
    await screen.findByLabelText('URL');
    // 非「未注册」原因不再静默：认证方式仍按「无」，但把原因留成黄字（不是 general 红字）
    expect(screen.getByRole('radio', { name: '无' })).toBeChecked();
    const warning = screen.getByText(/密钥环不可用/);
    expect(warning).toBeInTheDocument();
    expect(screen.queryByText(/读取 MCP 配置失败/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '关闭提示' }));
    expect(screen.queryByText(/密钥环不可用/)).toBeNull();
  });

  it('父层重渲染（内联 edit 对象换新身份）不重跑预填：用户刚填的 OAuth 草稿不被冲掉', async () => {
    resourceGetMcpEditView.mockResolvedValue({
      name: 'context7',
      transport: 'streamable_http',
      version: '1.0.0',
      command: '',
      args: [],
      env: {},
      url: 'https://mcp.context7.com/mcp',
      headers: {},
      enabled: true,
    });
    oauthGetMcpClientConfig.mockResolvedValue({
      clientId: 'momo-studio',
      scope: '',
      redirectUri: '',
      authServerMetadataUrl: '',
      hasClientSecret: false,
    });
    const { rerender } = render(
      <RegisterMcpDialog edit={{ name: 'context7' }} onClose={() => {}} onSuccess={() => {}} />,
    );
    const clientId = await screen.findByLabelText('Client ID');
    expect(clientId).toHaveValue('momo-studio');
    fireEvent.change(clientId, { target: { value: 'typed-by-user' } });
    // 父层每次渲染都传内联字面量：依赖整个 edit 会让 effect 重跑、重读视图把草稿冲回去
    rerender(<RegisterMcpDialog edit={{ name: 'context7' }} onClose={() => {}} onSuccess={() => {}} />);
    // 收紧微任务队列（若 effect 重跑，其读取链会在此期间落定并覆写）
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(screen.getByLabelText('Client ID')).toHaveValue('typed-by-user');
  });
});

// ── Task 9：401 自动授权与兜底（预览 v2 §2「点『注册并授权』之后」/「401 兜底」）──
// 选了 OAuth 的远程注册：启动报「需要授权」后自动 beginAuthorizationForMcp（弹等待框；
// 发起失败 → 不留横幅，错误留在表单 OAuth 组）。「无」兜底：自动切到 OAuth + 横幅带
// 提示，不自动授权。横幅「去授权」在 OAuth 态走底部按钮同一条提交路径（先存设置再授权）。
describe('RegisterMcpDialog — 401 自动授权与兜底（Task 9）', () => {
  it('OAuth + 401：自动调 beginAuthorizationForMcp，等待框出现', async () => {
    mcpStart.mockRejectedValueOnce(new Error('MCP gh 需要授权（HTTP 401）'));
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    fireEvent.click(screen.getByRole('radio', { name: 'OAuth' }));
    fireEvent.change(await screen.findByLabelText('名称'), { target: { value: 'gh' } });
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://mcp.example.com/mcp' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并授权' }));
    await waitFor(() => expect(oauthBeginAuthorizationForMcp).toHaveBeenCalledWith('gh', null));
    expect(await screen.findByText('等待授权')).toBeInTheDocument();
  });

  it('OAuth + 401 + 自动授权发起失败：不显示横幅，OAuthErrorBlock 显示首行', async () => {
    mcpStart.mockRejectedValueOnce(new Error('MCP gh 需要授权（HTTP 401）'));
    oauthBeginAuthorizationForMcp.mockRejectedValue(
      new Error('该授权服务器不支持自动注册，请手填预注册的 Client ID\n注册策略：动态注册 → 失败（元数据无 registration_endpoint）'),
    );
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    fireEvent.click(screen.getByRole('radio', { name: 'OAuth' }));
    fireEvent.change(await screen.findByLabelText('名称'), { target: { value: 'gh' } });
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://mcp.example.com/mcp' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并授权' }));
    expect(await screen.findByTestId('oauth-error-headline')).toHaveTextContent(
      '该授权服务器不支持自动注册，请手填预注册的 Client ID',
    );
    // 预览定值：自动授权发起失败那一格没有黄色横幅——错误块 + 展开的 OAuth 组即全部
    expect(screen.queryByText(/该服务器需要 OAuth 授权/)).not.toBeInTheDocument();
    // OAuth 组保持展开（发起失败 → 引导手填预注册设置）
    expect(screen.getByLabelText('Client ID')).toBeInTheDocument();
    // 预览 v2 §2 顺序：URL → 认证方式 → 错误块 → OAuth 组——错误块须在 Client ID 之前
    const errorBlock = screen.getByTestId('oauth-error-headline').closest('[role="alert"]');
    expect(errorBlock).not.toBeNull();
    expect(
      errorBlock!.compareDocumentPosition(screen.getByLabelText('Client ID')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('OAuth + 401 复用既有连接：重试启动失败落 general 红字，不冒充 OAuth 设置错误', async () => {
    // 主进程已回写绑定后直接重试启动；启动失败与「发起授权失败」不同类——
    // 与 authorizeAndRetry / 等待框 onSuccess 同口径落 general 红字，
    // 否则会冒出一块引导用户手填预注册设置的 OAuthErrorBlock（评审轮 1 Minor 3）
    mcpStart
      .mockRejectedValueOnce(new Error('MCP gh 需要授权（HTTP 401）'))
      .mockRejectedValueOnce(new Error('MCP gh 连接超时'));
    oauthBeginAuthorizationForMcp.mockResolvedValue({
      pendingId: null,
      authorizationUrl: null,
      redirectUri: null,
      existingConnectionId: 'conn-1',
    });
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    fireEvent.click(screen.getByRole('radio', { name: 'OAuth' }));
    fireEvent.change(await screen.findByLabelText('名称'), { target: { value: 'gh' } });
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://mcp.example.com/mcp' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并授权' }));
    await waitFor(() => expect(mcpStart).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('MCP gh 连接超时')).toBeInTheDocument();
    // general 单行红字，不是多行 OAuth 错误块；也没有授权等待框
    expect(screen.queryByTestId('oauth-error-headline')).toBeNull();
    expect(screen.queryByText('等待授权')).toBeNull();
  });

  it('空草稿 + OAuth + 401：仍自动授权（走动态注册）', async () => {
    mcpStart.mockRejectedValueOnce(new Error('MCP bare 需要授权（HTTP 401）'));
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    fireEvent.click(screen.getByRole('radio', { name: 'OAuth' }));
    fireEvent.change(await screen.findByLabelText('名称'), { target: { value: 'bare' } });
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://mcp.example.com/mcp' } });
    // Client ID 留空——草稿全空不保存设置，但 401 后仍自动发起（服务器支持自动注册）
    fireEvent.click(screen.getByRole('button', { name: '注册并授权' }));
    await waitFor(() => expect(oauthBeginAuthorizationForMcp).toHaveBeenCalledWith('bare', null));
    expect(oauthSetMcpClientConfig).not.toHaveBeenCalled();
  });

  it('「无」+ 401：认证方式切到 OAuth、横幅文案含「已为你切到 OAuth」、beginAuthorizationForMcp 未被调用', async () => {
    mcpStart.mockRejectedValueOnce(new Error('MCP note 需要授权（HTTP 401）'));
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    fireEvent.change(await screen.findByLabelText('名称'), { target: { value: 'note' } });
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://mcp.notion.com/mcp' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    // 横幅带兜底提示；认证方式已自动切到 OAuth 且字段组出现（草稿保持为空）
    expect(await screen.findByText(/已为你切到 OAuth/)).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'OAuth' })).toBeChecked();
    expect((screen.getByLabelText('Client ID') as HTMLInputElement).value).toBe('');
    // 兜底不自动授权——「去授权」留给用户（可能想先填预注册设置）
    expect(oauthBeginAuthorizationForMcp).not.toHaveBeenCalled();
  });

  it('兜底态填了 Client ID 后点「去授权」：先 setMcpClientConfig 再 beginAuthorizationForMcp', async () => {
    // 常驻 401：兜底后的再提交启动仍报需要授权 → 走到自动授权
    mcpStart.mockRejectedValue(new Error('MCP note 需要授权（HTTP 401）'));
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    fireEvent.change(await screen.findByLabelText('名称'), { target: { value: 'note' } });
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://mcp.notion.com/mcp' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    await screen.findByText(/已为你切到 OAuth/);
    fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: 'client-9' } });
    fireEvent.click(screen.getByRole('button', { name: '去授权' }));
    await waitFor(() => expect(oauthBeginAuthorizationForMcp).toHaveBeenCalledWith('note', null));
    expect(oauthSetMcpClientConfig).toHaveBeenCalledTimes(1);
    // 提交路径：先存预注册设置再发起授权
    expect(oauthSetMcpClientConfig.mock.invocationCallOrder[0]!).toBeLessThan(
      oauthBeginAuthorizationForMcp.mock.invocationCallOrder[0]!,
    );
  });

  it('本弹窗会话刚注册过的名字免同名预检：兜底改完再点一次即可（不弹确认覆盖）', async () => {
    // 主进程语义：首次预检 list 还没有它（未注册）→ 注册成功；再点时 list 已含它。
    // Once 优先——第一次预检返回空、第二次起返回已注册
    resourceList.mockResolvedValue([{ slug: 'note' }]);
    resourceList.mockResolvedValueOnce([]);
    // 常驻 401：再提交启动仍报需要授权 → 走到自动授权
    mcpStart.mockRejectedValue(new Error('MCP note 需要授权（HTTP 401）'));
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    fireEvent.change(await screen.findByLabelText('名称'), { target: { value: 'note' } });
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://mcp.notion.com/mcp' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    await screen.findByText(/已为你切到 OAuth/);
    fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: 'client-9' } });
    fireEvent.click(screen.getByRole('button', { name: '去授权' }));
    // 免预检：直接走完整提交，不弹「将覆盖同名服务器」/按钮不变「确认覆盖」
    expect(await screen.findByText('等待授权')).toBeInTheDocument();
    expect(screen.queryByText(/将覆盖同名服务器/)).toBeNull();
    expect(screen.queryByRole('button', { name: '确认覆盖' })).toBeNull();
    // 对自己刚建的条目做覆盖更新（既有覆盖更新路径 = registerMcp 覆盖语义）→ 存设置 → 发起授权
    expect(resourceRegisterMcp).toHaveBeenCalledTimes(2);
    expect(oauthSetMcpClientConfig).toHaveBeenCalledTimes(1);
    expect(oauthBeginAuthorizationForMcp).toHaveBeenCalledWith('note', null);
  });

  it('等待框 onFailure：错误留在表单的 OAuthErrorBlock', async () => {
    mcpStart.mockRejectedValueOnce(new Error('MCP gh 需要授权（HTTP 401）'));
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    fireEvent.click(screen.getByRole('radio', { name: 'OAuth' }));
    fireEvent.change(await screen.findByLabelText('名称'), { target: { value: 'gh' } });
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://mcp.example.com/mcp' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并授权' }));
    await waitFor(() => expect(oauthBeginAuthorizationForMcp).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('等待授权')).toBeInTheDocument();
    // 主进程推送 failed（写法同 McpAuthSection：取回订阅 handler 直调）
    await act(async () => {
      for (const cb of oauthOnAuthorizationChanged.mock.calls.map((c) => c[0])) {
        cb({
          pendingId: 'pending-1',
          status: 'failed',
          error: { code: 'token_exchange_failed', message: '交换令牌被拒绝\nPOST /token → HTTP 400 invalid_grant' },
        });
      }
    });
    // 等待框内一份 + 表单一份（onFailure 上抛 → 错误留在表单 OAuth 组）
    const headlines = screen.getAllByTestId('oauth-error-headline');
    expect(headlines).toHaveLength(2);
    for (const el of headlines) expect(el).toHaveTextContent('交换令牌被拒绝');
  });

  it('兜底横幅后用户手动切认证方式：提示复位、横幅回基础文案', async () => {
    mcpStart.mockRejectedValueOnce(new Error('MCP note 需要授权（HTTP 401）'));
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    fireEvent.change(await screen.findByLabelText('名称'), { target: { value: 'note' } });
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://mcp.notion.com/mcp' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    await screen.findByText(/已为你切到 OAuth/);
    // 用户手动切回「无」——兜底提示作废，横幅回基础文案
    fireEvent.click(screen.getByRole('radio', { name: '无' }));
    expect(screen.getByText('该服务器需要 OAuth 授权')).toBeInTheDocument();
    expect(screen.queryByText(/已为你切到 OAuth/)).toBeNull();
  });

  it('兜底横幅后切换传输：兜底提示复位（横幅回基础文案）', async () => {
    mcpStart.mockRejectedValueOnce(new Error('MCP note 需要授权（HTTP 401）'));
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    fireEvent.change(await screen.findByLabelText('名称'), { target: { value: 'note' } });
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://mcp.notion.com/mcp' } });
    fireEvent.click(screen.getByRole('button', { name: '注册并启动' }));
    await screen.findByText(/已为你切到 OAuth/);
    // 切回本地：选择器消失、authMode 复位——提示不能再声称「已切到 OAuth」
    fireEvent.click(screen.getByRole('radio', { name: '本地（stdio）' }));
    expect(screen.getByText('该服务器需要 OAuth 授权')).toBeInTheDocument();
    expect(screen.queryByText(/已为你切到 OAuth/)).toBeNull();
  });

  it('提交防重入：第一击预检在途时第二击不再进入提交链（双击注册并启动）', async () => {
    // 重入窗：非豁免链的同步前缀止于预检 await list——此时 submitting 仍 false、
    // 底部按钮未禁用，双击的第二击会再走一轮 registerMcp → setMcpClientConfig → mcp.start。
    // 守卫在 submitFlow 入口（底部按钮与横幅「去授权」共用一道）；横幅入口因 needsAuth
    // 同步复位、重渲染即卸载，天然无第二击，故用例落在有真实窗口的底部按钮上
    // 每次调 list 的 resolver 都收起来一起放行——只留一个的话第二击会覆盖第一击的
    // resolver，第一击永远悬着、用例对重入失去辨别力（守卫删掉也照样绿）
    const listResolvers: Array<(value: ResourceItem[]) => void> = [];
    resourceList.mockImplementation(
      () => new Promise<ResourceItem[]>((resolve) => { listResolvers.push(resolve); }),
    );
    mcpStart.mockRejectedValueOnce(new Error('MCP note 需要授权（HTTP 401）'));
    render(<RegisterMcpDialog onClose={() => {}} onSuccess={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: '远程（HTTP）' }));
    fireEvent.change(await screen.findByLabelText('名称'), { target: { value: 'note' } });
    fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://mcp.notion.com/mcp' } });
    const submitButton = screen.getByRole('button', { name: '注册并启动' });
    fireEvent.click(submitButton);
    fireEvent.click(submitButton); // 第二击：第一击仍卡在预检（按钮未禁用）
    // 守卫在场时只有一个在途预检；无守卫时两个都进链，一起放行即各自注册一轮
    expect(listResolvers).toHaveLength(1);
    listResolvers[0]!([]);
    // 只有第一击走完整提交链：注册恰 1 次；401 → 兜底（不自动授权）
    await waitFor(() => expect(resourceRegisterMcp).toHaveBeenCalledTimes(1));
    await screen.findByText(/已为你切到 OAuth/);
    expect(oauthBeginAuthorizationForMcp).not.toHaveBeenCalled();
  });
});
