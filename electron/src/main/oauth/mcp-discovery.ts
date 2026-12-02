// electron/src/main/oauth/mcp-discovery.ts
//
// MCP 授权发现（spec 2026-11-30 §8.1）：给定一个远程 MCP 端点与用户的 OAuth
// 设置，产出授权服务器元数据、资源地址、scope 与一份给用户看的诊断轨迹。
// 顺序：直连模式（填了元数据地址，不探测）→ 主动探测 401 质询 → 资源元数据
// 候选（401 头优先、基路径候选）→ 逐 issuer 发现授权服务器 → scope / resource
// 取值。注册策略与失败推送由后续环节（mcp-registration）消费本产出。
// 约束：只 import protocol/ 与 types / trace / mcp-client-config（仅类型）；
// 不 import DB / keychain / electron。
import {
  discoverAuthorizationServer,
  fetchAuthorizationServerMetadata,
  fetchResourceMetadata,
  parseChallengeScope,
  parseResourceMetadataUrl,
} from './protocol/discovery';
import type { AuthServerMetadata, ResourceMetadataDocument } from './protocol/discovery';
import { resolveFetch } from './protocol/http';
import type { FetchLike } from './protocol/http';
import { failWithTrace, stripQuery } from './trace';
import { OAuthFailure } from './types';
import type { OAuthErrorCode, OAuthTrace } from './types';
import type { McpOAuthClientConfig } from './mcp-client-config';

/** MCP 授权发现的目标：端点地址 + 该 MCP 已配置的请求头（可能含过期的 Authorization） */
export interface McpAuthorizationTarget {
  url: string;
  headers?: Record<string, string>;
}

/** scope 的来源（诊断文案按此区分）：设置 > 401 头 > 资源元数据 > 授权服务器元数据 > 无 */
export type McpScopeSource =
  | 'settings'
  | 'challenge'
  | 'resource-metadata'
  | 'authorization-server'
  | 'none';

/** MCP 授权发现产出：后续注册策略与 buildRequirement 的 MCP 分支只消费它 */
export interface McpAuthorizationInfo {
  authServer: AuthServerMetadata;
  resource: string;
  scopes: string;
  scopeSource: McpScopeSource;
  trace: OAuthTrace;
}

/** 探测超时：10s（spec §8.1 步骤 1；探测只为拿质询头，比发现的 30s 短） */
const PROBE_TIMEOUT_MS = 10_000;

/** 探测请求体：与 HttpMcpClient.connect 的 initialize 同形（id 固定 1） */
const INITIALIZE_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'momo-studio', version: '2.1.0' },
  },
});

/** RFC 9728 的受保护资源元数据 well-known 路径段 */
const PROTECTED_RESOURCE_WELL_KNOWN = '/.well-known/oauth-protected-resource';

/** 基路径段：端点路径以此结尾时剥掉一段作为基路径（MCP 常见形态 /mcp、/sse） */
const BASE_PATH_SUFFIXES = ['/mcp', '/sse'];

/** scope 来源的中文标签（诊断轨迹用） */
const SCOPE_SOURCE_LABELS: Record<McpScopeSource, string> = {
  settings: '设置',
  challenge: '401 质询头',
  'resource-metadata': '资源元数据',
  'authorization-server': '授权服务器元数据',
  none: '无',
};

function trimTrailingSlash(url: string): string {
  return url.replace(/\/$/, '');
}

/** 错误的可读消息：Error 取 message，其余 String()（OAuthFailure 的 message 同样适用） */
function errorMessage(err: unknown): string {
  return err instanceof Error && err.message !== '' ? err.message : String(err);
}

/**
 * 资源地址规范化（spec §8.1 步骤 4）：new URL → 清空 hash → 路径去全部尾部
 * 斜杠 → toString()；解析失败原样返回。WHATWG 解析顺带把主机转小写、归一掉
 * 默认端口（HTTPS://Example.com:443/mcp/#f → https://example.com/mcp）。
 */
export function canonicalResourceUri(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  parsed.hash = '';
  parsed.pathname = parsed.pathname.replace(/\/+$/, '');
  return parsed.toString();
}

/**
 * 资源元数据候选地址（spec §8.1 步骤 2，去重保序）：
 * ① 401 头给的地址（有则放首位——MCP 规范：有则必须用）
 * ② 完整路径插入式  ③ 根  ④ 基路径插入式  ⑤ 基路径追加式  ⑥ 完整路径追加式
 * 「基路径」= 端点路径去掉结尾的 /mcp 或 /sse 一段；去掉后为空串则 ④⑤ 不产生。
 * resourceUrl 解析失败时退化为追加式一条（与 wellKnownCandidates 的退化口径一致）。
 */
export function resourceMetadataCandidates(resourceUrl: string, hintUrl: string | null): string[] {
  let parsed: URL;
  try {
    parsed = new URL(resourceUrl);
  } catch {
    return [`${trimTrailingSlash(resourceUrl)}${PROTECTED_RESOURCE_WELL_KNOWN}`];
  }
  const candidates: string[] = [];
  if (hintUrl !== null && hintUrl !== '') candidates.push(hintUrl);
  const origin = parsed.origin;
  const path = parsed.pathname.replace(/\/+$/, '');
  const wk = PROTECTED_RESOURCE_WELL_KNOWN;
  candidates.push(`${origin}${wk}${path}`); // 完整路径插入式
  candidates.push(`${origin}${wk}`); // 根
  let basePath = '';
  for (const suffix of BASE_PATH_SUFFIXES) {
    if (path.endsWith(suffix)) {
      basePath = path.slice(0, path.length - suffix.length);
      break;
    }
  }
  if (basePath !== '') {
    candidates.push(`${origin}${wk}${basePath}`); // 基路径插入式
    candidates.push(`${origin}${basePath}${wk}`); // 基路径追加式
  }
  candidates.push(`${origin}${path}${wk}`); // 完整路径追加式
  // 去重保序（401 头与候选形态重合时不重复请求）
  return candidates.filter((value, index, all) => all.indexOf(value) === index);
}

/**
 * 主动探测 401 质询（spec §8.1 步骤 1）：POST 端点，请求头与请求体同
 * HttpMcpClient 的 initialize，但去掉 Authorization（大小写不敏感）——过期
 * 令牌不该影响发现。任何失败（网络 / 超时）都不抛：经 onAttempt 回报错误
 * 类别（「超时」/「网络错误」）后返回 null；成功回报「HTTP <状态>」（无
 * WWW-Authenticate 头时加注「（无 WWW-Authenticate）」）并返回状态与质询头。
 */
export async function probeMcpChallenge(
  target: McpAuthorizationTarget,
  fetchImpl: FetchLike,
  onAttempt?: (result: string) => void,
): Promise<{ status: number; wwwAuthenticate: string | null } | null> {
  const extraHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(target.headers ?? {})) {
    if (key.toLowerCase() === 'authorization') continue;
    extraHeaders[key] = value;
  }
  try {
    const response = await fetchImpl(target.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // streamable HTTP：服务器 MAY 以 json 或 SSE 回应，Accept 必须双声明
        Accept: 'application/json, text/event-stream',
        ...extraHeaders,
      },
      body: INITIALIZE_BODY,
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      // redirect 用 fetch 默认（跟随）——探测只关心最终落点的应答
    });
    const wwwAuthenticate = response.headers.get('www-authenticate');
    // 探测只关心 headers：即时释放响应体，避免 keep-alive 连接被悬挂响应占住（同 http-client 的 drain）
    void response.body?.cancel().catch(() => undefined);
    onAttempt?.(
      wwwAuthenticate === null
        ? `HTTP ${response.status}（无 WWW-Authenticate）`
        : `HTTP ${response.status}`,
    );
    return { status: response.status, wwwAuthenticate };
  } catch (err) {
    // 本函数唯一的 abort 来源是上面的超时信号（TimeoutError / AbortError 归「超时」）
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    onAttempt?.(timedOut ? '超时' : '网络错误');
    return null;
  }
}

/**
 * MCP 授权发现主流程（spec §8.1）。trace 每一步追加一条（中文步骤名），调用方
 * 可传入自己的数组拿去拼诊断文案；不传则在返回值里带出本次的轨迹。
 */
export async function resolveMcpAuthorization(
  target: McpAuthorizationTarget,
  settings: Pick<McpOAuthClientConfig, 'scope' | 'authServerMetadataUrl'>,
  fetchImpl?: FetchLike,
  trace: OAuthTrace = [],
): Promise<McpAuthorizationInfo> {
  // insecure 口径与 discoverAuthorizationServer / fetchAuthorizationServerMetadata
  // 同源（protocol/discovery 同款）：目标为 http:// 时允许回环自签 https
  const fetchFn = fetchImpl ?? resolveFetch(target.url.startsWith('http://'));
  const metadataUrl = settings.authServerMetadataUrl.trim();
  if (metadataUrl !== '') {
    return resolveViaDirectMetadata(target, settings, metadataUrl, fetchFn, trace);
  }
  return resolveViaDiscovery(target, settings, fetchFn, trace);
}

/**
 * 直连模式（spec §8.1 步骤 0）：填了授权服务器元数据地址——不探测 MCP 端点、
 * 不取资源元数据；resource 用规范化端点地址；scope 只看设置与授权服务器元数据。
 * 失败口径：端点准入拒绝保留 insecure_endpoint 原码并在 headline 附原消息；
 * 取不到文档 / 缺必需字段才包成 discovery_failed——两者都经 failWithTrace 带上轨迹。
 * 轨迹与失败标题会进失败消息与 main.log：用户填写的地址可能带查询串令牌（?token=…），
 * 进轨迹 / 标题前剥掉查询串（与「resource 取值」轨迹同样处理）；实际请求仍用原地址。
 */
async function resolveViaDirectMetadata(
  target: McpAuthorizationTarget,
  settings: Pick<McpOAuthClientConfig, 'scope' | 'authServerMetadataUrl'>,
  metadataUrl: string,
  fetchFn: FetchLike,
  trace: OAuthTrace,
): Promise<McpAuthorizationInfo> {
  let authServer: AuthServerMetadata;
  try {
    authServer = await fetchAuthorizationServerMetadata(metadataUrl, fetchFn);
  } catch (err) {
    // 原错误消息记进轨迹，带上诊断；准入拒绝保留 insecure_endpoint 原码（fail-closed 不改码），
    // 其余（取不到 / 缺字段）按 brief 包成 discovery_failed
    trace.push({ step: '授权服务器发现', url: stripQuery(metadataUrl), result: errorMessage(err) });
    if (err instanceof OAuthFailure && err.code === 'insecure_endpoint') {
      throw failWithTrace(
        err.code,
        `无法读取填写的授权服务器元数据地址：${stripQuery(metadataUrl)}（${err.message}）`,
        trace,
      );
    }
    throw failWithTrace(
      'discovery_failed',
      `无法读取填写的授权服务器元数据地址：${stripQuery(metadataUrl)}`,
      trace,
    );
  }
  trace.push({ step: '授权服务器发现', url: stripQuery(metadataUrl), result: '读取成功' });
  return finishMcpAuthorization(target, settings, authServer, null, null, trace);
}

/** 发现模式（spec §8.1 步骤 1–3）：探测质询 → 资源元数据候选 → 逐 issuer 发现 */
async function resolveViaDiscovery(
  target: McpAuthorizationTarget,
  settings: Pick<McpOAuthClientConfig, 'scope' | 'authServerMetadataUrl'>,
  fetchFn: FetchLike,
  trace: OAuthTrace,
): Promise<McpAuthorizationInfo> {
  // 步骤 1：主动探测 401 质询（失败不抛，只记轨迹，按「无质询」继续候选猜测）。
  // 轨迹 url 先剥查询串：MCP 端点地址可能带查询串令牌（?token=…），日志不打带令牌的 url
  const probe = await probeMcpChallenge(target, fetchFn, (result) => {
    trace.push({ step: '探测 MCP 端点', url: stripQuery(target.url), result });
  });
  const wwwAuthenticate = probe === null ? null : probe.wwwAuthenticate;
  const hintUrl = wwwAuthenticate === null ? null : parseResourceMetadataUrl(wwwAuthenticate);
  const challengeScope = wwwAuthenticate === null ? null : parseChallengeScope(wwwAuthenticate);
  // 步骤 2：按候选取资源元数据（首个 authorization_servers 是数组的文档胜出）
  let hit: { url: string; doc: ResourceMetadataDocument } | null;
  try {
    hit = await fetchResourceMetadata(
      resourceMetadataCandidates(target.url, hintUrl),
      fetchFn,
      (url, result) => trace.push({ step: '资源元数据候选', url, result }),
    );
  } catch (err) {
    // 任何 OAuthFailure 都带轨迹重抛并保留原码（准入拒绝 insecure_endpoint / 重定向超跳
    // discovery_failed 同理）。准入在 onAttempt 之前抛，被拒 / 出错的候选只存在于
    // err.detail 里——不补记进轨迹的话，重抛会用 trace 单行覆盖 detail，用户看不出
    // 是哪个候选被拒。
    if (err instanceof OAuthFailure) {
      if (typeof err.detail === 'string') {
        trace.push({ step: '资源元数据候选', url: err.detail, result: err.message });
      }
      throw failWithTrace(err.code, err.message, trace);
    }
    throw err;
  }
  if (hit === null) {
    throw failWithTrace(
      'discovery_failed',
      '无法找到这个服务器的 OAuth 配置信息。若管理员给过授权服务器元数据地址，填到 OAuth 设置的「授权服务器元数据地址」；也可以把下面的结果发给管理员',
      trace,
    );
  }
  // 步骤 3：对每个 issuer 调 discoverAuthorizationServer（每个 issuer 的成败都记轨迹）
  const servers = Array.isArray(hit.doc.authorization_servers)
    ? hit.doc.authorization_servers.filter((s): s is string => typeof s === 'string' && s !== '')
    : [];
  if (servers.length === 0) {
    throw failWithTrace('discovery_failed', '资源元数据没有给出可用的授权服务器地址', trace);
  }
  let authServer: AuthServerMetadata | null = null;
  let lastError: { code: OAuthErrorCode; message: string } | null = null;
  for (const issuer of servers) {
    try {
      const meta = await discoverAuthorizationServer(issuer, fetchFn);
      trace.push({
        step: '授权服务器发现',
        url: issuer,
        result: meta.registrationEndpoint === null ? '发现成功（无动态注册）' : '发现成功（支持动态注册）',
      });
      authServer = meta;
      break;
    } catch (err) {
      lastError = {
        code: err instanceof OAuthFailure ? err.code : 'discovery_failed',
        message: errorMessage(err),
      };
      trace.push({ step: '授权服务器发现', url: issuer, result: lastError.message });
    }
  }
  if (authServer === null) {
    // 全部 issuer 都发现失败：把最后一个错误的 code 与 message 原样带上
    throw failWithTrace(
      lastError?.code ?? 'discovery_failed',
      lastError?.message ?? '授权服务器发现失败',
      trace,
    );
  }
  return finishMcpAuthorization(target, settings, authServer, hit.doc, challengeScope, trace);
}

/** 资源元数据的 scopes_supported：必须是数组才算（过滤非字符串项） */
function resourceScopesOf(doc: ResourceMetadataDocument): string[] {
  return Array.isArray(doc.scopes_supported)
    ? doc.scopes_supported.filter((s): s is string => typeof s === 'string')
    : [];
}

/**
 * 产出收尾（spec §8.1 步骤 4 / §8.5）：scope 五级——设置 → 401 头 → 资源元数据
 * scopes_supported → 授权服务器元数据 scopesSupported → ''（省略）；resource =
 * 资源元数据声明（非空字符串）否则规范化端点地址。scope / resource 取值各记一条
 * 轨迹（给用户的诊断文案说明取值与来源）。
 */
function finishMcpAuthorization(
  target: McpAuthorizationTarget,
  settings: Pick<McpOAuthClientConfig, 'scope' | 'authServerMetadataUrl'>,
  authServer: AuthServerMetadata,
  doc: ResourceMetadataDocument | null,
  challengeScope: string | null,
  trace: OAuthTrace,
): McpAuthorizationInfo {
  const settingsScope = settings.scope.trim();
  let scopes = '';
  let scopeSource: McpScopeSource;
  const resourceScopes = doc === null ? [] : resourceScopesOf(doc);
  if (settingsScope !== '') {
    scopes = settingsScope;
    scopeSource = 'settings';
  } else if (challengeScope !== null) {
    scopes = challengeScope;
    scopeSource = 'challenge';
  } else if (resourceScopes.length > 0) {
    scopes = resourceScopes.join(' ');
    scopeSource = 'resource-metadata';
  } else if (authServer.scopesSupported.length > 0) {
    scopes = authServer.scopesSupported.join(' ');
    scopeSource = 'authorization-server';
  } else {
    scopeSource = 'none';
  }
  trace.push({
    step: 'scope 取值',
    result:
      scopes === ''
        ? '未取得，省略 scope 参数（来源：无）'
        : `${scopes}（来源：${SCOPE_SOURCE_LABELS[scopeSource]}）`,
  });
  const declaredResource =
    doc !== null && typeof doc.resource === 'string' && doc.resource !== '' ? doc.resource : null;
  const resource = declaredResource ?? canonicalResourceUri(target.url);
  // 轨迹会进 message 与 main.log：端点地址可能带查询串令牌（?token=…），进轨迹前剥掉查询串；
  // resource 本身原样保留（RFC 8707 允许带查询串，须原样发给授权服务器）
  const tracedResource = stripQuery(resource);
  trace.push({
    step: 'resource 取值',
    result:
      declaredResource !== null
        ? `${tracedResource}（资源元数据声明）`
        : `${tracedResource}（按端点地址规范化）`,
  });
  return { authServer, resource, scopes, scopeSource, trace };
}
