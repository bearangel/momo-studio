// electron/src/main/oauth/ipc.handlers.ts
//
// oauth:* IPC 注册入口（thin adapter，零业务逻辑）。服务实例在 invoke 时刻解析
// （boot 顺序：registerIpcHandlers 先于 OAuth 生命周期启动）。
// 推送：oauth:authorizationChanged（流程状态）、oauth:connectionsChanged（列表刷新）。
import { ipcMain, BrowserWindow } from 'electron';
import { logger } from '../logger';
import { evictMcpsByConnection } from '../mcp/host-manager';
import {
  beginAuthorization, completeWithManualCallback, cancelAuthorization,
  listConnectionViews, getConnectionView, disconnect, removeConnection,
  listMcpNamesByConnection,
  setOAuthChangeListener, setAuthorizationCompleteListener, setAuthorizationFailureListener,
} from './service';
import { beginAuthorizationForMcp, bindConnectionToMcp, unbindConnectionFromMcp } from './mcp-trigger';
import { listPresets } from './presets';
import { isMcpOAuthClientConfigInput } from './mcp-client-config';
import { defaultMcpCallbackUri } from './mcp-registration';
import { loadMcpOAuthClientConfigView, saveMcpOAuthClientConfig } from './mcp-settings';
import { OAuthFailure, type OAuthFailurePayload } from './types';

const AUTHORIZATION_CHANGED = 'oauth:authorizationChanged';
const CONNECTIONS_CHANGED = 'oauth:connectionsChanged';

/** pendingId → 绑定的 MCP（授权完成后由监听器统一回写） */
const pendingMcpIntent = new Map<string, { mcpName: string; envVar: string | null }>();

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(channel, payload);
  }
}

/** 非字符串/空串的 id 类参数统一拒绝（畸形输入不得击穿到 sqlite 绑定层抛英文错） */
function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string' || value === '') {
    throw new OAuthFailure('no_connection', `${label} 不能为空`);
  }
  return value;
}

/** OAuthFailure → 推送载荷：connectionId / detail 有值才带，省略 undefined 键 */
function toFailurePayload(failure: OAuthFailure): OAuthFailurePayload {
  return {
    code: failure.code,
    message: failure.message,
    ...(failure.connectionId !== undefined ? { connectionId: failure.connectionId } : {}),
    ...(failure.detail !== undefined ? { detail: failure.detail } : {}),
  };
}

export function registerOAuthHandlers(): void {
  // 令牌刷新/撤销 → 扇出驱逐 + 推送列表刷新
  setOAuthChangeListener(async (connectionId, kind) => {
    try {
      await evictMcpsByConnection(connectionId);
    } catch (err) {
      logger.warn('OAuth 变更后驱逐 MCP 池失败', { error: (err as Error).message });
    }
    broadcast(CONNECTIONS_CHANGED, { at: Date.now(), connectionId, kind });
  });

  // 授权完成（loopback 异步与手动回调两路共用——finishAuthorization 内触发）：
  // intent 回写绑定 + 推送的唯一单点，handler 侧不得再重复广播
  setAuthorizationCompleteListener((pendingId, view) => {
    const intent = pendingMcpIntent.get(pendingId);
    pendingMcpIntent.delete(pendingId);
    const finish = async (): Promise<void> => {
      if (intent) {
        await bindConnectionToMcp(intent.mcpName, view.id, intent.envVar);
      }
      broadcast(AUTHORIZATION_CHANGED, { pendingId, status: 'connected', connectionId: view.id });
      broadcast(CONNECTIONS_CHANGED, { at: Date.now(), connectionId: view.id, kind: 'connected' });
    };
    void finish().catch((err: unknown) => {
      broadcast(AUTHORIZATION_CHANGED, {
        pendingId,
        status: 'failed',
        error: toFailurePayload(err instanceof OAuthFailure
          ? err
          : new OAuthFailure('no_connection', (err as Error).message)),
      });
    });
  });

  // 浏览器回调链失败（带 error= 回跳 / 等待超时 / 换令牌被拒）：推送失败态——
  // 等待框显示 error.message 且不关窗；用户取消走 cancel 通道的 cancelled 推送。
  // intent 与完成 / 取消两路一样清掉（失败后不会再有完成回调来消费它）
  setAuthorizationFailureListener((pendingId, failure) => {
    pendingMcpIntent.delete(pendingId);
    broadcast(AUTHORIZATION_CHANGED, { pendingId, status: 'failed', error: toFailurePayload(failure) });
  });

  ipcMain.handle('oauth:listConnections', () => listConnectionViews());

  ipcMain.handle('oauth:getConnection', (_evt, id: unknown) =>
    getConnectionView(requireId(id, '连接 ID')),
  );

  ipcMain.handle('oauth:listPresets', () => listPresets());

  ipcMain.handle('oauth:beginAuthorization', async (_evt, input: unknown) => {
    if (typeof input !== 'object' || input === null) {
      throw new OAuthFailure('no_connection', '授权参数无效');
    }
    // BeginInput 两态（R5）：manual 表单或 mcpName——两者皆缺时放行会让
    // buildRequirement 落进 getMcpConfig(undefined) 的 sqlite 绑定异常
    const obj = input as Record<string, unknown>;
    const hasManual = typeof obj.manual === 'object' && obj.manual !== null;
    const hasMcpName = typeof obj.mcpName === 'string' && obj.mcpName !== '';
    if (!hasManual && !hasMcpName) {
      throw new OAuthFailure('no_connection', '授权参数无效：需 manual 表单或 mcpName');
    }
    return beginAuthorization(input as Parameters<typeof beginAuthorization>[0]);
  });

  ipcMain.handle(
    'oauth:beginAuthorizationForMcp',
    async (_evt, mcpName: unknown, envVar: unknown) => {
      const name = requireId(mcpName, 'MCP 名称');
      // envVar 只接受非空字符串或 null（其余一律降级为 null，不猜注入意图）
      const varName = typeof envVar === 'string' && envVar !== '' ? envVar : null;
      const result = await beginAuthorizationForMcp(name, varName);
      if (result.pendingId) {
        pendingMcpIntent.set(result.pendingId, { mcpName: name, envVar: varName });
      }
      return result;
    },
  );

  ipcMain.handle('oauth:completeWithManualCallback', async (_evt, payload: unknown) => {
    if (typeof payload !== 'object' || payload === null) {
      throw new OAuthFailure('no_connection', '回调参数无效');
    }
    const { pendingId, input } = payload as { pendingId?: unknown; input?: unknown };
    requireId(pendingId, 'pendingId');
    if (typeof input !== 'string' || input === '') {
      throw new OAuthFailure('no_connection', '回调内容无效');
    }
    // 完成后的绑定回写与广播由 authorizationCompleteListener 在
    // finishAuthorization 内统一执行——此处再广播即为重复推送（review 修复）
    return completeWithManualCallback({ pendingId: pendingId as string, input });
  });

  ipcMain.handle('oauth:cancelAuthorization', async (_evt, pendingId: unknown) => {
    const id = requireId(pendingId, 'pendingId');
    pendingMcpIntent.delete(id);
    await cancelAuthorization(id);
    broadcast(AUTHORIZATION_CHANGED, { pendingId: id, status: 'cancelled' });
  });

  ipcMain.handle('oauth:disconnect', (_evt, id: unknown) => disconnect(requireId(id, '连接 ID')));

  // Task 16：共享提示数据源——某连接被哪些 MCP 绑定（认证区块 sharedOthers 计数）
  ipcMain.handle('oauth:listBoundMcps', (_evt, id: unknown) =>
    listMcpNamesByConnection(requireId(id, '连接 ID')),
  );

  // Task 16：解除绑定（清绑定两列 + 驱逐池实例；授权本体保留，disconnect 才吊销令牌）
  ipcMain.handle('oauth:unbindMcp', (_evt, mcpName: unknown) =>
    unbindConnectionFromMcp(requireId(mcpName, 'MCP 名称')),
  );

  ipcMain.handle('oauth:removeConnection', (_evt, id: unknown) =>
    removeConnection(requireId(id, '连接 ID')),
  );

  // MCP 预注册客户端设置读写——读视图只带 hasClientSecret 布尔，永不含 secret 原文；
  // 写入先过形状守卫（畸形入参不得击穿到校验层），再交 saveMcpOAuthClientConfig
  // 按三态语义（undefined 保留 / null 清除 / 非空写入）落库与密钥环
  ipcMain.handle('oauth:getMcpClientConfig', (_evt, mcpName: unknown) =>
    loadMcpOAuthClientConfigView(requireId(mcpName, 'MCP 名称')));
  ipcMain.handle('oauth:setMcpClientConfig', (_evt, mcpName: unknown, input: unknown) => {
    const name = requireId(mcpName, 'MCP 名称');
    if (!isMcpOAuthClientConfigInput(input)) throw new OAuthFailure('invalid_oauth_config', 'OAuth 设置参数无效');
    return saveMcpOAuthClientConfig(name, input);
  });

  // MCP OAuth 界面默认值（只读）：默认回调地址与 defaultMcpCallbackAddress 同源，
  // 供 renderer 注册表单展示「登记时回调地址」
  ipcMain.handle('oauth:getMcpOAuthDefaults', () => ({ defaultCallbackUri: defaultMcpCallbackUri() }));

  logger.info('OAuth IPC handlers 已注册');
}
