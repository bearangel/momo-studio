// electron/src/main/oauth/mcp-registration.ts
//
// MCP OAuth 客户端注册策略三级（spec 2026-11-30 §8.2）：
//   1. 预注册——「OAuth 设置」填了 Client ID：直接用；回调地址取覆盖值或默认值；
//      有 Client Secret 则走 client_secret_post。
//   2. 复用——同 issuer + resource 有已登记回调地址的历史连接（预注册来源的连接不
//      参与复用）：沿用它的客户端与回调地址，secret 从旧连接的密钥环键取。
//   3. 动态——RFC 7591 动态注册，回调端口由系统分配，客户端字段由 service 的 attachClient
//      注册成功后回填。
// 纯决策层：只产出 RegistrationPlan；起服务器、注册请求、授权 URL 的编排都在 service.ts。
// 依赖方向：只 import oauth 内部与 storage/keychain；不得 import electron / ./service（避免循环）。
import { parseLoopbackRedirectUri } from './mcp-client-config';
import { getMcpOAuthClientSecret } from './mcp-settings';
import { clientSecretKey } from './keys';
import { findRegisteredClient } from './store';
import { getSecret } from '../storage/keychain';
import { DEFAULT_MCP_CALLBACK_PORT } from './protocol/loopback-server';
import type { McpOAuthClientConfig } from './mcp-client-config';
import type { AuthRequirement, ClientAuthMethod, OAuthTrace } from './types';

export type ClientRegistrationMode = 'preregistered' | 'reused' | 'dynamic' | 'manual';

/** MCP 回调地址（port null = 系统分配；path 是 WHATWG 规范化后的 pathname，回环服务器逐字比对） */
export interface McpCallbackAddress {
  host: '127.0.0.1' | 'localhost';
  port: number | null;
  path: string;
}

export interface RegistrationPlan {
  mode: ClientRegistrationMode;
  callback: McpCallbackAddress;
  clientId: string | null;
  clientSecret: string | null;
  clientAuthMethod: ClientAuthMethod;
  reusedConnectionId: string | null;
}

/** MCP 默认回调地址（DEFAULT_MCP_CALLBACK_PORT，spec §8.4） */
export function defaultMcpCallbackAddress(): McpCallbackAddress {
  return { host: '127.0.0.1', port: DEFAULT_MCP_CALLBACK_PORT, path: '/callback' };
}

/**
 * 默认回调地址的完整 URI（界面默认值唯一来源，经 oauth:getMcpOAuthDefaults 下发）。
 * 经 effectiveCallbackUri({ redirectUri: '' }) 取值——无覆盖时正是默认地址，与
 * registration_failed 指引文案里的回调地址同一条推导，不另抄一份字面量。
 */
export function defaultMcpCallbackUri(): string {
  return effectiveCallbackUri({ redirectUri: '' });
}

/**
 * 预注册将生效的回调地址（指引文案用）：覆盖值可解析则用归一后的覆盖值，
 * 否则用默认地址。这是用户拿到 Client ID 之后授权将真正使用的地址——
 * 不是当前动态注册 attempt 的随机监听地址。
 */
export function effectiveCallbackUri(settings: Pick<McpOAuthClientConfig, 'redirectUri'>): string {
  const parsed = parseLoopbackRedirectUri(settings.redirectUri);
  const callback = parsed ?? defaultMcpCallbackAddress();
  return `http://${callback.host}:${callback.port}${callback.path}`;
}

/** 复用计划退到动态注册：端口置 null（系统分配）、客户端清空、复用关系解除 */
export function toDynamicPlan(plan: RegistrationPlan): RegistrationPlan {
  return {
    mode: 'dynamic',
    callback: { host: plan.callback.host, port: null, path: plan.callback.path },
    clientId: null,
    clientSecret: null,
    clientAuthMethod: 'none',
    reusedConnectionId: null,
  };
}

/** 端口被占的可执行提示：先说占用来源，再按模式给出出口 */
export function portInUseMessage(
  port: number,
  anotherAuthorizationPending: boolean,
  mode: ClientRegistrationMode,
): string {
  const source = anotherAuthorizationPending
    ? '本应用另一个授权正在进行，请先完成或取消它'
    : '被其他程序占用';
  const exit = mode === 'preregistered'
    ? '预注册客户端的回调地址不能更改；请让管理员换一个回调地址重新登记后填到「回调地址覆盖」，或释放该端口'
    : '请换一个回调端口，或释放该端口';
  return `回调端口 ${port} 已被占用：${source}。${exit}`;
}

/** provider 身份（provider_key 首段）：issuer ?? authorization endpoint 的 origin，与 computeProviderKey 同口径 */
export function providerIdentity(
  req: Pick<AuthRequirement, 'issuer' | 'authorizationEndpoint'>,
): string {
  if (req.issuer) return req.issuer;
  try {
    return new URL(req.authorizationEndpoint).origin;
  } catch {
    return req.authorizationEndpoint;
  }
}

/** 回调地址覆盖 → 拆 host/port/path（Task 3 的校验保证可拆；拆不出退默认并记轨迹） */
function callbackFromSettings(settings: McpOAuthClientConfig, trace: OAuthTrace): McpCallbackAddress {
  const redirectUri = settings.redirectUri.trim();
  if (redirectUri !== '') {
    const parsed = parseLoopbackRedirectUri(redirectUri);
    if (parsed) return parsed;
    trace.push({
      step: '注册策略',
      result: `回调地址覆盖「${redirectUri}」不是合法的回环地址，退回默认回调地址`,
    });
  }
  return defaultMcpCallbackAddress();
}

/**
 * 注册策略三级（spec §8.2）：预注册 → 复用已注册 → 动态注册。每一级把结论追加进
 * trace（step「注册策略」），失败时经 failWithTrace 进入用户可见的诊断文案。
 * 复用级只复用自动获得的客户端——预注册来源的连接不参与复用：「清空 Client ID」
 * = 用户想回到自动注册，之前预注册得到的客户端不再被复用级捞回来。
 */
export async function planMcpClientRegistration(input: {
  mcpName: string;
  settings: McpOAuthClientConfig;
  issuer: string | null;
  resource: string;
  trace: OAuthTrace;
}): Promise<RegistrationPlan> {
  // 第一级：预注册——设置里填了 Client ID 即用（重授权时 provider_key 稳定，有效连接可复用）
  const clientId = input.settings.clientId.trim();
  if (clientId !== '') {
    const callback = callbackFromSettings(input.settings, input.trace);
    const clientSecret = await getMcpOAuthClientSecret(input.mcpName);
    input.trace.push({
      step: '注册策略',
      result: `预注册客户端 ${clientId}：回调地址 http://${callback.host}:${callback.port}${callback.path}，` +
        (clientSecret ? '使用填写的 Client Secret（client_secret_post）' : '无 Client Secret（公开客户端）'),
    });
    return {
      mode: 'preregistered',
      callback,
      clientId,
      clientSecret,
      clientAuthMethod: clientSecret ? 'client_secret_post' : 'none',
      reusedConnectionId: null,
    };
  }
  // 第二级：复用——同 issuer + resource 有已登记回调地址的历史连接。
  // 必须按 issuer 本身查（findRegisteredClient 做的是 issuer 列相等比较）：元数据缺
  // issuer 时连接行的 issuer 为 NULL，拿「issuer ?? origin」去查永远不命中——此时
  // 跳过复用并记轨迹，落到动态注册。预注册来源的连接在 findRegisteredClient 里
  // 已被排除（client_origin = 'preregistered' 的行不参与复用）。
  if (input.issuer === null) {
    input.trace.push({ step: '注册策略', result: '元数据无 issuer，不复用已注册客户端' });
  } else {
    const found = findRegisteredClient(input.issuer, input.resource);
    if (found && found.registeredRedirectUri) {
      const parsed = parseLoopbackRedirectUri(found.registeredRedirectUri);
      if (parsed) {
        // secret 从旧连接自己的密钥环键取（与 client_secret_post / basic 的用法一致）
        const clientSecret = await getSecret(clientSecretKey(found.id));
        input.trace.push({
          step: '注册策略',
          result: `复用已注册客户端 ${found.clientId}（连接 ${found.id}）：回调地址 ${found.registeredRedirectUri}`,
        });
        return {
          mode: 'reused',
          callback: parsed,
          clientId: found.clientId,
          clientSecret,
          clientAuthMethod: found.clientAuthMethod,
          reusedConnectionId: found.id,
        };
      }
      // 解析不出（理论上不该发生：登记时就该是回环地址）→ 落到动态
      input.trace.push({
        step: '注册策略',
        result: `旧连接登记的回调地址「${found.registeredRedirectUri}」解析不出，改走动态注册`,
      });
    }
  }
  // 第三级：动态注册——端口由系统分配，客户端字段由 attachClient 注册成功后回填
  input.trace.push({
    step: '注册策略',
    result: '无预注册客户端，也无可复用的旧连接（预注册来源的连接不参与复用）：走动态注册（系统分配回调端口）',
  });
  return {
    mode: 'dynamic',
    callback: { host: '127.0.0.1', port: null, path: '/callback' },
    clientId: null,
    clientSecret: null,
    clientAuthMethod: 'none',
    reusedConnectionId: null,
  };
}
