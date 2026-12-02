// electron/src/main/oauth/service.ts
//
// OAuth 编排层（spec §8）。职责边界：
//   - 只做流程编排与状态机，不含 UI、不含消费者知识
//   - 令牌只在主进程内流转；对外只交付 ConnectionView / AuthMaterial
//   - 连接变更经 setOAuthChangeListener 通知（MCP 池驱逐由消费方订阅）
// 依赖方向：oauth/* 可 import mcp/host-manager；反向禁止（mcp 侧用 setter 注入反接，见 Task 12）。
import { randomUUID } from 'node:crypto';
import { logger } from '../logger';
import { getDb } from '../storage/db';
import { getSecret, setSecret } from '../storage/keychain';
import {
  insertConnection, getConnection, listConnections, findReusable,
  updateConnection, deleteConnection,
} from './store';
import { clientSecretKey, clearTokenSet, loadTokenSet, saveTokenSet } from './keys';
import { createPkcePair, createState } from './protocol/pkce';
import { exchangeCode, revokeToken } from './protocol/token';
import { registerClient, type RegisterClientResult } from './protocol/registration';
import { buildAuthorizationUrl } from './protocol/authorize';
import { startLoopbackServer, parseManualCallback, type LoopbackServer } from './protocol/loopback-server';
import { resolveFetch } from './protocol/http';
import { assertEndpointAllowed } from './protocol/endpoint-guard';
import { getMcpConfig, getMcpOAuthClientConfigJson } from '../mcp/host-manager';
import {
  OAuthFailure, type AuthRequirement, type ClientAuthMethod, type ConnectionView,
  type OAuthConnection, type OAuthTokenSet, type OAuthTrace,
} from './types';
import { resolveMcpAuthorization } from './mcp-discovery';
import { failWithTrace, formatTrace } from './trace';
import { parseMcpOAuthClientConfigJson } from './mcp-client-config';
import type { McpOAuthClientConfig } from './mcp-client-config';
import {
  planMcpClientRegistration, portInUseMessage, providerIdentity, toDynamicPlan,
  effectiveCallbackUri, type RegistrationPlan, type ClientRegistrationMode,
} from './mcp-registration';

export type OnConnectionChanged = (
  connectionId: string,
  kind: 'refreshed' | 'needs_reauth' | 'revoked',
) => void;

let changeListener: OnConnectionChanged | null = null;

export function setOAuthChangeListener(listener: OnConnectionChanged | null): void {
  changeListener = listener;
}

export function emitOAuthChange(
  connectionId: string,
  kind: 'refreshed' | 'needs_reauth' | 'revoked',
): void {
  try {
    changeListener?.(connectionId, kind);
  } catch (err) {
    // 监听方异常不得影响主流程
    logger.warn('OAuth 变更监听异常', { error: (err as Error).message });
  }
}

export type OnAuthorizationComplete = (pendingId: string, view: ConnectionView) => void;

let authorizationCompleteListener: OnAuthorizationComplete | null = null;

/** loopback 异步完成时通知 IPC 层（回写 MCP 绑定 + 推送 renderer） */
export function setAuthorizationCompleteListener(
  listener: OnAuthorizationComplete | null,
): void {
  authorizationCompleteListener = listener;
}

export type OnAuthorizationFailure = (pendingId: string, failure: OAuthFailure) => void;

let authorizationFailureListener: OnAuthorizationFailure | null = null;

/**
 * 浏览器回调链失败（带 error= 回跳 / 等待超时 / 换令牌被拒）时通知 IPC 层——
 * 用户取消、TTL 清扫与手动回调失败不经此监听（前两者属预期路径，后者直接向调用方拒绝）。
 */
export function setAuthorizationFailureListener(
  listener: OnAuthorizationFailure | null,
): void {
  authorizationFailureListener = listener;
}

/** 授权回跳错误码 → 可执行的提示文案（spec 2026-11-30 §8.7 的表）；无提示的码返回 null */
export function challengeFailureMessage(errorCode: string): string | null {
  switch (errorCode) {
    case 'access_denied':
      return '你在授权页取消了授权';
    case 'invalid_client':
    case 'unauthorized_client':
      return '授权服务器不认可这个客户端，请核对 Client ID 与 Client Secret';
    case 'invalid_scope':
      return '授权服务器不接受请求的范围，请在 Scope 里填写管理员登记的范围';
    case 'invalid_request':
      return '授权请求被拒，常见原因是回调地址与服务端登记的不一致，请核对「回调地址覆盖」';
    default:
      return null;
  }
}

/** 换令牌阶段（token_exchange_failed）的错误码 → 可执行提示。只认 invalid_client /
 *  unauthorized_client / invalid_scope（文案与 challengeFailureMessage 同码同文，复用其返回值）；
 *  换令牌阶段的 access_denied / invalid_request 与授权页无关，不套回跳阶段的提示——
 *  授权码已正常下发、失败发生在换令牌一步，套「你在授权页取消了授权」文不对题；其余返回 null */
function tokenStageHint(errorCode: string): string | null {
  switch (errorCode) {
    case 'invalid_client':
    case 'unauthorized_client':
    case 'invalid_scope':
      return challengeFailureMessage(errorCode);
    default:
      return null;
  }
}

export interface ManualAuthInput {
  displayName: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string | null;
  clientAuthMethod?: ClientAuthMethod;
  scopes?: string;
  resource?: string | null;
  issuer?: string | null;
  revocationEndpoint?: string | null;
  userinfoEndpoint?: string | null;
  redirectHost?: string;
  redirectPort?: number | null;
  allowInsecureTls?: boolean;
  extraAuthorizeParams?: Record<string, string>;
  extraTokenParams?: Record<string, string>;
}

// 预设仅用于 renderer 预填手动表单（listPresets/loadPreset）——内置预设 clientId 为空且
// 无注册端点，故不入 BeginInput（裁决 R5）。手工授权必须填写 Client ID：主进程在发起
// 授权时即拒绝空值（beginAuthorization 的 manual 分支，registration_failed）。
export type BeginInput = { manual: ManualAuthInput } | { mcpName: string };

export interface BeginResult {
  pendingId: string | null;
  authorizationUrl: string | null;
  redirectUri: string | null;
  existingConnectionId: string | null;
}

interface PendingAuthorization {
  id: string;
  requirement: AuthRequirement;
  verifier: string;
  state: string;
  redirectUri: string;
  server: LoopbackServer;
  createdAt: number;
  /** 复用模式记录被复用的连接行 id（失败推送据此作废旧行的已登记地址；其余模式为 null） */
  reusedConnectionId: string | null;
  /** 本轮注册模式：落库时定 client_origin（'preregistered' 记预注册；动态 / 复用记自动获得） */
  clientMode: ClientRegistrationMode;
}

const pending = new Map<string, PendingAuthorization>();
const PENDING_TTL_MS = 10 * 60 * 1000;

function sweepPending(): void {
  const now = Date.now();
  for (const [id, item] of pending) {
    if (now - item.createdAt > PENDING_TTL_MS) {
      pending.delete(id);
      void item.server.close();
    }
  }
}

/** 测试缝：覆盖回环等待超时（生产默认 10 分钟，测试给毫秒级）；undefined = 生产默认 */
interface OAuthServiceTestHooks {
  loopbackTimeoutMs?: number;
}

let loopbackTimeoutMs: number | undefined;

/** 测试缝：注入回环等待超时覆盖（生产不调用） */
export function setOAuthServiceTestHooks(hooks: OAuthServiceTestHooks): void {
  loopbackTimeoutMs = hooks.loopbackTimeoutMs;
}

/** 测试专用：清空内存中的待授权项并复位监听与测试缝，避免用例间状态泄漏 */
export function __resetOAuthServiceForTest(): void {
  for (const item of pending.values()) void item.server.close();
  pending.clear();
  changeListener = null;
  authorizationCompleteListener = null;
  authorizationFailureListener = null;
  loopbackTimeoutMs = undefined;
}

export function toConnectionView(conn: OAuthConnection): ConnectionView {
  return {
    id: conn.id,
    displayName: conn.displayName,
    accountLabel: conn.accountLabel,
    status: conn.status,
    scopes: conn.scopes,
    expiresAt: conn.expiresAt,
    source: conn.source,
  };
}

export function listConnectionViews(): ConnectionView[] {
  return listConnections().map(toConnectionView);
}

export function getConnectionView(id: string): ConnectionView | null {
  const conn = getConnection(id);
  return conn ? toConnectionView(conn) : null;
}

/** provider_key 归一：identity|client_id|resource|scopes；identity = issuer ?? authorization origin */
export function computeProviderKey(req: Pick<AuthRequirement,
  'issuer' | 'authorizationEndpoint' | 'clientId' | 'resource' | 'scopes'>): string {
  return [providerIdentity(req), req.clientId ?? '', req.resource ?? '', req.scopes].join('|');
}

/** manual / mcp 两态 → AuthRequirement（mcp 分支做发现；预设已降级为 renderer 预填）。
 *  MCP 分支同时带出 mcpName 与设置块，供注册策略与发起失败日志使用。 */
async function buildRequirement(
  input: BeginInput,
  trace: OAuthTrace,
): Promise<{ requirement: AuthRequirement; mcpName?: string; settings?: McpOAuthClientConfig }> {
  if ('manual' in input) {
    const m = input.manual;
    const req: AuthRequirement = {
      providerKey: '',
      displayName: m.displayName,
      authorizationEndpoint: m.authorizationEndpoint,
      tokenEndpoint: m.tokenEndpoint,
      issuer: m.issuer ?? null,
      registrationEndpoint: null,
      revocationEndpoint: m.revocationEndpoint ?? null,
      userinfoEndpoint: m.userinfoEndpoint ?? null,
      clientId: m.clientId,
      clientSecret: m.clientSecret ?? null,
      clientAuthMethod: m.clientAuthMethod ?? 'none',
      scopes: m.scopes ?? '',
      resource: m.resource ?? null,
      extraAuthorizeParams: m.extraAuthorizeParams ?? {},
      extraTokenParams: m.extraTokenParams ?? {},
      redirectHost: m.redirectHost ?? '127.0.0.1',
      redirectPort: m.redirectPort ?? null,
      allowInsecureTls: m.allowInsecureTls ?? false,
      source: 'manual',
    };
    req.providerKey = computeProviderKey(req);
    return { requirement: req };
  }

  const config = getMcpConfig(input.mcpName);
  if (!config) throw new OAuthFailure('no_connection', `MCP ${input.mcpName} 未注册`);
  if ((config.transport ?? 'stdio') !== 'streamable_http' || !config.url) {
    throw new OAuthFailure('no_connection', `MCP ${input.mcpName} 不是远程条目，无法使用 OAuth`);
  }
  // 每个 MCP 的 OAuth 设置块（容错读取：库里坏值按全空处理，不让授权发起崩掉）
  const settings = parseMcpOAuthClientConfigJson(getMcpOAuthClientConfigJson(config.name));
  const info = await resolveMcpAuthorization(
    { url: config.url, headers: config.headers },
    settings,
    undefined,
    trace,
  );
  // 预注册客户端：clientId 在此定型 → provider_key 的 client_id 段就是填的值
  // （重授权时稳定，同一预注册客户端的有效连接可被复用）；动态 / 复用模式为 null（空串段）。
  const preregisteredClientId = settings.clientId.trim();
  const req: AuthRequirement = {
    providerKey: '',
    displayName: config.name,
    authorizationEndpoint: info.authServer.authorizationEndpoint,
    tokenEndpoint: info.authServer.tokenEndpoint,
    issuer: info.authServer.issuer,
    registrationEndpoint: info.authServer.registrationEndpoint,
    revocationEndpoint: info.authServer.revocationEndpoint,
    userinfoEndpoint: info.authServer.userinfoEndpoint,
    clientId: preregisteredClientId !== '' ? preregisteredClientId : null,
    clientAuthMethod: 'none',
    scopes: info.scopes,
    resource: info.resource,
    extraAuthorizeParams: {},
    extraTokenParams: {},
    redirectHost: '127.0.0.1',
    redirectPort: null,
    allowInsecureTls: config.url.startsWith('http://'),
    source: 'mcp',
  };
  req.providerKey = computeProviderKey(req);
  return { requirement: req, mcpName: config.name, settings };
}

/** 按计划起回环服务器；复用计划的端口被占时退到动态注册（系统分配端口），其余报可执行提示 */
async function startCallbackServer(
  plan: RegistrationPlan,
  expectedState: string,
  trace: OAuthTrace,
): Promise<{ server: LoopbackServer; plan: RegistrationPlan }> {
  const listen = (p: RegistrationPlan): Promise<LoopbackServer> => startLoopbackServer({
    host: p.callback.host,
    port: p.callback.port,
    callbackPath: p.callback.path,
    expectedState,
    // 测试缝：超时可覆盖（undefined 时不带该键，走生产默认 10 分钟）
    ...(loopbackTimeoutMs !== undefined ? { timeoutMs: loopbackTimeoutMs } : {}),
  });
  let effective = plan;
  try {
    const server = await listen(effective);
    return { server, plan: effective };
  } catch (err) {
    if (err instanceof OAuthFailure && err.code === 'redirect_port_in_use' && effective.mode === 'reused') {
      // 复用端口被占：不作废旧行（作废由失败推送按回跳错误负责），退到动态注册换系统分配端口
      effective = toDynamicPlan(effective);
      // 降级记进轨迹：否则诊断文案停在「复用已注册客户端」，与实际在跑的 DCR 不符
      trace.push({ step: '注册策略', result: '复用登记的回调端口被占，改走动态注册' });
      const server = await listen(effective);
      return { server, plan: effective };
    }
    if (err instanceof OAuthFailure && err.code === 'redirect_port_in_use' && effective.callback.port !== null) {
      // 固定端口（预注册 / 手动）被占：换成指明占用来源与出口的提示；经 failWithTrace
      // 带上已收集的轨迹（如「注册策略」一级的结论），不丢诊断上下文
      throw failWithTrace(
        'redirect_port_in_use',
        portInUseMessage(effective.callback.port, pending.size > 0, effective.mode),
        trace,
      );
    }
    throw err;
  }
}

/**
 * 客户端装配：非 dynamic 直接填计划携带的客户端（预注册 / 复用 / 手动）；dynamic 走
 * RFC 7591 注册（redirect_uri 用回环服务器实际地址），注册失败包上诊断轨迹再抛。
 */
async function attachClient(
  req: AuthRequirement,
  plan: RegistrationPlan,
  server: LoopbackServer,
  trace: OAuthTrace,
  settings: Pick<McpOAuthClientConfig, 'redirectUri'> | null,
): Promise<AuthRequirement> {
  if (plan.mode !== 'dynamic') {
    return {
      ...req,
      clientId: plan.clientId,
      clientSecret: plan.clientSecret,
      clientAuthMethod: plan.clientAuthMethod,
      redirectHost: plan.callback.host,
      redirectPort: plan.callback.port,
    };
  }
  if (!req.registrationEndpoint) {
    // 「登记时回调地址」给用户拿到 Client ID 之后授权将真正使用的地址
    //（覆盖归一值，缺省默认 48484）——不是本次动态 attempt 的随机监听地址
    throw failWithTrace(
      'registration_failed',
      '该授权服务器不支持自动注册。请向管理员申请预注册的 Client ID，填到 OAuth 设置的 Client ID；登记时回调地址用 ' +
        effectiveCallbackUri(settings ?? { redirectUri: '' }),
      trace,
    );
  }
  let result: RegisterClientResult;
  try {
    result = await registerClient({
      registrationEndpoint: req.registrationEndpoint,
      redirectUris: [server.redirectUri],
      clientName: 'Momo Studio',
      scopes: req.scopes,
      allowInsecureTls: req.allowInsecureTls,
    });
  } catch (err) {
    // 注册失败带上诊断轨迹（注册端点从哪来、scope 怎么定的），用户能看懂整条链路；
    // 网络层失败的原因在 detail 里——先补记进轨迹，否则会被轨迹单行覆盖、用户和日志都看不到
    if (err instanceof OAuthFailure) {
      if (typeof err.detail === 'string') {
        trace.push({ step: '动态注册', result: err.detail });
      }
      throw failWithTrace(err.code, err.message, trace);
    }
    throw err;
  }
  return {
    ...req,
    clientId: result.clientId,
    clientAuthMethod: result.authMethod,
    clientSecret: result.clientSecret,
  };
}

export async function beginAuthorization(input: BeginInput): Promise<BeginResult> {
  sweepPending();
  const trace: OAuthTrace = [];
  let mcpName: string | null = null;
  try {
    const built = await buildRequirement(input, trace);
    let requirement = built.requirement;
    mcpName = built.mcpName ?? null;

    // 复用检查（provider_key 相同且有效 → 不新建、不弹浏览器）。
    // provider_key 的 client_id 段：预注册客户端为填写的值（重授权稳定、有效连接可复用），
    // 动态 / 复用模式为空串（DCR 尚未发生，重算仍为空串）——两种口径下复用检查都成立。
    {
      const reusable = findReusable(requirement.providerKey);
      if (reusable) {
        return {
          pendingId: null,
          authorizationUrl: null,
          redirectUri: null,
          existingConnectionId: reusable.id,
        };
      }
    }

    const { verifier, challenge } = createPkcePair();
    const state = createState();

    // 注册策略：MCP 走三级（预注册 → 复用 → 动态），manual 按表单直接定型
    let plan: RegistrationPlan;
    if (built.settings) {
      plan = await planMcpClientRegistration({
        mcpName: built.mcpName ?? '',
        settings: built.settings,
        issuer: requirement.issuer,
        resource: requirement.resource ?? '',
        trace,
      });
    } else {
      // 手工授权必须填写 Client ID（手工端点不走自动注册）——空值在发起时即拒绝，
      // 不起回环、不弹浏览器（旧 ensureClientRegistration 的快速失败语义）
      if (!requirement.clientId || requirement.clientId.trim() === '') {
        throw new OAuthFailure('registration_failed', '手工授权必须填写 Client ID（手工端点不走自动注册）');
      }
      plan = {
        mode: 'manual',
        callback: {
          host: requirement.redirectHost === 'localhost' ? 'localhost' : '127.0.0.1',
          port: requirement.redirectPort,
          path: '/callback',
        },
        clientId: requirement.clientId,
        clientSecret: requirement.clientSecret ?? null,
        clientAuthMethod: requirement.clientAuthMethod,
        reusedConnectionId: null,
      };
    }

    // 需要 DCR 时必须先起服务器拿实际端口——注册要带 redirect_uri
    const { server, plan: effectivePlan } = await startCallbackServer(plan, state, trace);

    try {
      requirement = await attachClient(requirement, effectivePlan, server, trace, built.settings ?? null);

      const authorizationUrl = buildAuthorizationUrl({
        authorizationEndpoint: requirement.authorizationEndpoint,
        clientId: requirement.clientId ?? '',
        redirectUri: server.redirectUri,
        scopes: requirement.scopes,
        state,
        codeChallenge: challenge,
        resource: requirement.resource,
        extraParams: requirement.extraAuthorizeParams,
      });

      const pendingId = randomUUID();
      pending.set(pendingId, {
        id: pendingId,
        requirement,
        verifier,
        state,
        redirectUri: server.redirectUri,
        server,
        createdAt: Date.now(),
        reusedConnectionId: effectivePlan.mode === 'reused' ? effectivePlan.reusedConnectionId : null,
        clientMode: effectivePlan.mode,
      });

      // 浏览器回调路径：成功后走同一条完成链（异步，不阻塞 begin 返回）；失败经
      // notifyBrowserPathFailure 收口（换文案 / 作废失效复用客户端 / 推送失败态）
      void server
        .waitForCallback()
        .then(async ({ code }) => {
          const item = pending.get(pendingId);
          if (!item) return;                       // pending 已不在：手动回调已完成；取消与清扫走的是下面的 catch
          try {
            await finishAuthorization(pendingId, code);
          } catch (err) {
            await notifyBrowserPathFailure(item, err);         // finishAuthorization 已删 pending，item 从这里带出
          }
        })
        .catch((err: unknown) => {
          const item = pending.get(pendingId);
          if (!item) return;                                   // 取消 / 清扫先删 pending 再关服务器：预期路径
          pending.delete(pendingId);
          // belt-and-braces：notifyBrowserPathFailure 自身保证不抛，这里仍接住拒绝
          void notifyBrowserPathFailure(item, err).catch(() => undefined);            // 超时 / 带 error= 回跳
        });

      return { pendingId, authorizationUrl, redirectUri: server.redirectUri, existingConnectionId: null };
    } catch (err) {
      // 注册/URL 构造失败：回环服务器已监听但从未挂等待者，必须显式关闭避免端口泄漏
      await server.close();
      throw err;
    }
  } catch (err) {
    // 发起失败留痕（代码与消息给诊断用；手动分支 mcpName 为 null）；轨迹带单行格式化串
    logger.warn('OAuth 授权发起失败', {
      mcpName,
      code: err instanceof OAuthFailure ? err.code : 'unknown',
      message: err instanceof Error ? err.message : String(err),
      trace: formatTrace(trace, ' | '),
    });
    throw err;
  }
}

/**
 * 浏览器回调链失败收口：换上可执行的文案、作废失效的复用客户端、留痕并通知失败监听。
 * 汇集两条失败路径——finishAuthorization 的拒绝（换令牌被拒等，pending 已由它删除）
 * 与回环服务器的拒绝（带 error= 回跳 / 超时，调用方已删 pending）。两路的服务器都已
 * 关闭，此处无需再关；用户取消与 TTL 清扫不经过这里（pending 已先删，属预期路径）。
 * 本函数保证不向外抛：作废写入与监听调用各自有 try/catch——.catch 路径是 void 调用，
 * 未处理的 rejection 会崩溃主进程；.then 路径抛出会被外层 catch 静默吞掉。
 */
async function notifyBrowserPathFailure(item: PendingAuthorization, err: unknown): Promise<void> {
  let failure = err instanceof OAuthFailure
    ? err
    : new OAuthFailure(
      'token_exchange_failed',
      '授权完成处理失败',
      undefined,
      err instanceof Error ? err.message : String(err),
    );
  // 复用失效的判定先算好：文案替换（进日志与推送）与作废写入共用同一个条件——
  // 只对授权服务器带 error= 回跳的 authorization_cancelled 生效；换令牌阶段的
  // invalid_client 不作废复用登记（那不是「登记的回调地址失效」的证据）
  const reusedConnectionId = item.reusedConnectionId;
  const shouldInvalidate =
    failure.code === 'authorization_cancelled'
    && reusedConnectionId !== null
    && (failure.detail === 'invalid_client' || failure.detail === 'unauthorized_client');
  if (shouldInvalidate) {
    failure = new OAuthFailure(
      failure.code,
      '授权服务器不认识之前自动注册的客户端，已改为重新注册，请再点一次授权',
      failure.connectionId,
      failure.detail,
    );
  } else {
    // 可执行提示覆盖两类失败：授权服务器带 error= 回跳（authorization_cancelled）
    // 与换令牌被拒（token_exchange_failed，如预注册 Secret 抄错时的 invalid_client——
    // 此时授权码能正常下发，失败发生在换令牌一步，用户只看到服务端原文会无从下手）。
    // 提示按阶段取表：authorization_cancelled 走 challengeFailureMessage、
    // token_exchange_failed 只认 tokenStageHint 的三类（不套回跳阶段的五码全表）；
    // 两者都取不到（hint === null）时保留服务端原文——不必再按 code 枚举一遍，
    // hint 非 null 已蕴含码合法（终审 M-6：与上方阶段分支重复的条件收口）
    const hint =
      failure.code === 'authorization_cancelled'
        ? challengeFailureMessage(failure.detail ?? '')
        : failure.code === 'token_exchange_failed'
          ? tokenStageHint(failure.detail ?? '')
          : null;
    if (hint !== null) {
      failure = new OAuthFailure(failure.code, `${hint}（${failure.message}）`, failure.connectionId, failure.detail);
    } else if (failure.code === 'authorization_timeout') {
      failure = new OAuthFailure(failure.code, `${failure.message}，请重新点授权`, failure.connectionId, failure.detail);
    }
    // 无提示的码保留原 message
  }
  logger.warn('OAuth 授权未完成', {
    pendingId: item.id,
    code: failure.code,
    message: failure.message,
    detail: failure.detail,
  });
  if (shouldInvalidate) {
    // 作废写入失败（如 DB 异常）只告警：文案与推送照旧——本函数不许向外抛
    try {
      updateConnection(reusedConnectionId, { registeredRedirectUri: null });
    } catch (dbErr) {
      logger.warn('作废失效的复用客户端登记失败', {
        connectionId: reusedConnectionId,
        error: dbErr instanceof Error ? dbErr.message : String(dbErr),
      });
    }
  }
  try {
    authorizationFailureListener?.(item.id, failure);
  } catch (listenErr) {
    // 监听方异常不得影响失败收口（与 emitOAuthChange 同语义）
    logger.warn('OAuth 授权失败监听异常', {
      error: listenErr instanceof Error ? listenErr.message : String(listenErr),
    });
  }
}

export async function completeWithManualCallback(input: {
  pendingId: string;
  input: string;
}): Promise<ConnectionView> {
  const item = pending.get(input.pendingId);
  if (!item) throw new OAuthFailure('authorization_cancelled', '授权流程已失效，请重新发起');
  // state 校验失败时保留 pending（用户可重试）——parseManualCallback 抛错在前
  const code = parseManualCallback(input.input, item.state);
  return finishAuthorization(input.pendingId, code);
}

export async function cancelAuthorization(pendingId: string): Promise<void> {
  const item = pending.get(pendingId);
  if (!item) return;
  pending.delete(pendingId);
  await item.server.close();
}

async function fetchAccountLabel(
  req: AuthRequirement,
  accessToken: string,
  allowInsecureTls: boolean,
): Promise<string> {
  if (!req.userinfoEndpoint) return '';
  try {
    // 账号名是尽力而为的附加信息；端点必须先过准入，绝不明文携带 Bearer 发往非回环
    assertEndpointAllowed(req.userinfoEndpoint);
    const fetchFn = resolveFetch(allowInsecureTls);
    const response = await fetchFn(req.userinfoEndpoint, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return '';
    const body = (await response.json()) as Record<string, unknown>;
    for (const key of ['login', 'preferred_username', 'email', 'name', 'sub']) {
      const value = body[key];
      if (typeof value === 'string' && value !== '') return value;
    }
    return '';
  } catch {
    return '';
  }
}

async function finishAuthorization(pendingId: string, code: string): Promise<ConnectionView> {
  const item = pending.get(pendingId);
  if (!item) throw new OAuthFailure('authorization_cancelled', '授权流程已失效，请重新发起');
  pending.delete(pendingId);
  // 手动回调路径下回环服务器仍在监听：先关掉，避免遗留端口与 10 分钟超时定时器。
  // 浏览器回调路径此时 close() 已在进行/完成（幂等，重复调用无副作用）。
  await item.server.close();
  const req = item.requirement;

  const tokens = await exchangeCode({
    tokenEndpoint: req.tokenEndpoint,
    clientId: req.clientId ?? '',
    clientAuthMethod: req.clientAuthMethod,
    clientSecret: req.clientSecret,
    code,
    codeVerifier: item.verifier,
    redirectUri: item.redirectUri,
    resource: req.resource,
    extraParams: req.extraTokenParams,
    allowInsecureTls: req.allowInsecureTls,
  });

  const accountLabel = await fetchAccountLabel(req, tokens.accessToken, req.allowInsecureTls);

  const stored = insertConnection({
    providerKey: req.providerKey,
    displayName: req.displayName,
    authorizationEndpoint: req.authorizationEndpoint,
    tokenEndpoint: req.tokenEndpoint,
    clientId: req.clientId ?? '',
    accountLabel,
    issuer: req.issuer,
    registrationEndpoint: req.registrationEndpoint,
    revocationEndpoint: req.revocationEndpoint,
    userinfoEndpoint: req.userinfoEndpoint,
    clientAuthMethod: req.clientAuthMethod,
    scopes: req.scopes,
    resource: req.resource,
    extraAuthorizeParams: req.extraAuthorizeParams,
    extraTokenParams: req.extraTokenParams,
    redirectHost: req.redirectHost,
    redirectPort: req.redirectPort,
    allowInsecureTls: req.allowInsecureTls,
    status: 'connected',
    expiresAt: tokens.expiresAt,
    source: req.source,
    // 客户端来源（仅 mcp 落值）：预注册记 'preregistered'；动态 / 复用记 'dynamic'
    // （复用级只复用自动获得的客户端）；「清空 Client ID」= 用户想回到自动注册，
    // 预注册来源的连接不参与复用
    clientOrigin: req.source === 'mcp' ? (item.clientMode === 'preregistered' ? 'preregistered' : 'dynamic') : null,
    // 服务端登记的回调地址（预注册 / 复用 / 动态注册都按这个 redirect_uri 登记；manual 为 null）
    registeredRedirectUri: req.source === 'mcp' ? item.redirectUri : null,
  });

  try {
    await saveTokenSet(stored.id, tokens);
    if (req.clientSecret) {
      await setSecret(clientSecretKey(stored.id), req.clientSecret);
    }
  } catch (err) {
    // 密钥环不可用（Linux 无 Secret Service 等）——回滚已写入的部分密文并删行，
    // 避免留下无凭据的孤儿连接。
    await clearTokenSet(stored.id).catch(() => undefined);
    deleteConnection(stored.id);
    throw new OAuthFailure(
      'keychain_unavailable',
      '系统密钥环不可用，无法保存授权凭据',
      stored.id,
      (err as Error).message,
    );
  }

  const view = toConnectionView(stored);
  try {
    authorizationCompleteListener?.(pendingId, view);
  } catch (err) {
    // 与 emitOAuthChange 同语义：监听方异常不得影响主流程——此处连接已落库，
    // 抛穿会让浏览器回调路径误记「授权未完成」、手动回调路径向 renderer 误报失败
    logger.warn('OAuth 授权完成监听异常', { error: (err as Error).message });
  }
  return view;
}

/**
 * 消费方取连接元数据 + 密文（MCP 适配器 / 生命周期共用）。
 * 连接不存在、已撤销或密文缺失一律返回 null——调用方据此走「需重新授权」。
 * 只导出给主进程内部消费者；令牌不得跨进程/跨模块外漏。
 */
export interface ConsumerConnection {
  connection: OAuthConnection;
  tokenSet: OAuthTokenSet;
}

export async function loadConnectionForConsumer(
  connectionId: string,
): Promise<ConsumerConnection | null> {
  const connection = getConnection(connectionId);
  if (!connection) return null;
  const tokenSet = await loadTokenSet(connectionId);
  if (!tokenSet) return null;
  return { connection, tokenSet };
}

/** 查询引用某连接的 MCP 名（断开/删除前展示影响面） */
export function listMcpNamesByConnection(connectionId: string): string[] {
  const rows = getDb()
    .prepare('SELECT name FROM mcp_definitions WHERE oauth_connection_id = ? ORDER BY name')
    .all(connectionId) as Array<{ name: string }>;
  return rows.map((r) => r.name);
}

async function revokeBestEffort(conn: OAuthConnection): Promise<void> {
  if (!conn.revocationEndpoint) return;
  // 撤销是尽力而为：密钥环不可用等异常不得阻断断开主流程，也绝不记录 token 值
  try {
    const tokenSet = await loadTokenSet(conn.id);
    if (!tokenSet) return;
    const clientSecret = await getSecret(clientSecretKey(conn.id));
    await revokeToken({
      revocationEndpoint: conn.revocationEndpoint,
      token: tokenSet.accessToken,
      tokenTypeHint: 'access_token',
      clientId: conn.clientId,
      clientAuthMethod: conn.clientAuthMethod,
      clientSecret,
      allowInsecureTls: conn.allowInsecureTls,
    });
  } catch (err) {
    logger.warn('OAuth 撤销授权失败或密钥环不可用，继续断开流程', {
      connectionId: conn.id,
      error: (err as Error).message,
    });
  }
}

/** 断开：撤销 + 清密钥 + 置 revoked；绑定保留（用户可一键重授权） */
export async function disconnect(id: string): Promise<{ affectedMcpNames: string[] }> {
  const conn = getConnection(id);
  if (!conn) throw new OAuthFailure('no_connection', '连接不存在');
  const affectedMcpNames = listMcpNamesByConnection(id);
  await revokeBestEffort(conn);
  // 先落 revoked 状态并通知消费方，再清密钥——清密钥失败时状态仍是一致的
  updateConnection(id, { status: 'revoked', expiresAt: null, lastRefreshedAt: null });
  emitOAuthChange(id, 'revoked');
  try {
    await clearTokenSet(id);
  } catch (err) {
    throw new OAuthFailure(
      'keychain_unavailable',
      '系统密钥环不可用，无法清理授权凭据',
      id,
      (err as Error).message,
    );
  }
  return { affectedMcpNames };
}

/** 物理删除：有引用则拒绝（对齐 deleteProvider 的引用阻断语义） */
export async function removeConnection(id: string): Promise<{ affectedMcpNames: string[] }> {
  const conn = getConnection(id);
  if (!conn) throw new OAuthFailure('no_connection', '连接不存在');
  const affectedMcpNames = listMcpNamesByConnection(id);
  if (affectedMcpNames.length > 0) {
    throw new OAuthFailure(
      'no_connection',
      `该连接仍被 ${affectedMcpNames.length} 个 MCP 服务器使用，请先解除绑定`,
      id,
      affectedMcpNames.join(', '),
    );
  }
  // 显式等待清密钥（store.deleteConnection 的清理由是 fire-and-forget，不保证此处已完成）
  await clearTokenSet(id);
  deleteConnection(id);
  emitOAuthChange(id, 'revoked');
  return { affectedMcpNames: [] };
}
