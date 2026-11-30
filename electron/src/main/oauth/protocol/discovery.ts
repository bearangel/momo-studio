// electron/src/main/oauth/protocol/discovery.ts
//
// OAuth 发现（spec §7.2）：
//   1. 401 WWW-Authenticate 的 resource_metadata（RFC 9728）
//   2. 资源元数据的 authorization_servers[]
//   3. 每个 issuer：/.well-known/oauth-authorization-server（RFC 8414）
//      回退 /.well-known/openid-configuration（OIDC）
//   4. issuer 字段必须与来源一致（RFC 8414 §3.3，尾斜杠容差）
// 所有端点（含发现结果）过 assertEndpointAllowed。
//
// 另提供三类可复用导出（MCP 授权发现用）：parseChallengeScope（401 头里的 scope）、
// fetchResourceMetadata（逐候选读资源元数据，命中即停）、
// fetchAuthorizationServerMetadata（直连一个元数据地址读 AS 元数据）。
//
// 重定向（R2 裁定）：发现 GET 不盲跟——`redirect: 'manual'` 手动处理
// 301/302/303/307/308，Location 先按当前 URL 解析再逐跳 assertEndpointAllowed，
// 最多 5 跳；超限抛 discovery_failed。这样远程 MCP 无法用 302 把发现请求引向
// 未经准入的目标（明文 AS / 内网地址）。
import { assertEndpointAllowed } from './endpoint-guard';
import { resolveFetch, type FetchLike } from './http';
import { OAuthFailure } from '../types';

/** 发现请求超时：30s（与令牌端点同口径），防止挂死阻塞连接建立流程 */
const TIMEOUT_MS = 30_000;

/** 手动跟随重定向的最大跳数（超过即放弃） */
const MAX_REDIRECTS = 5;

/** 手动处理的重定向状态码集合 */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface AuthServerMetadata {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string | null;
  revocationEndpoint: string | null;
  userinfoEndpoint: string | null;
  scopesSupported: string[];
}

/**
 * 资源元数据文档（RFC 9728）中本模块消费的字段——刻意宽松（unknown），命中
 * 判定只看 authorization_servers 是否为数组。
 */
export interface ResourceMetadataDocument {
  resource?: unknown;
  authorization_servers?: unknown;
  scopes_supported?: unknown;
}

interface AsMetadataShape {
  issuer?: unknown;
  authorization_endpoint?: unknown;
  token_endpoint?: unknown;
  registration_endpoint?: unknown;
  revocation_endpoint?: unknown;
  userinfo_endpoint?: unknown;
  scopes_supported?: unknown;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/$/, '');
}

/** WWW-Authenticate 里取 resource_metadata="…"（容忍无引号） */
export function parseResourceMetadataUrl(wwwAuthenticate: string): string | null {
  // 左边界防 `x_resource_metadata=` 之类前缀误匹配（RFC 7235 参数以空格/逗号分隔）
  const match = /(?:^|[\s,])resource_metadata\s*=\s*"?([^"\s,]+)"?/i.exec(wwwAuthenticate);
  return match?.[1] ?? null;
}

/**
 * WWW-Authenticate 里取 scope="…"（容忍无引号），供 MCP 授权发现直接从质询头
 * 拿到资源侧要求的 scope。与 parseResourceMetadataUrl 同式（同样的左边界），
 * 但带引号的取值必须整段取（`[^"]+`）——scope 按 RFC 6750 §3 是空格分隔的
 * 列表（Keycloak 形态 scope="openid profile email"）；不能照抄
 * parseResourceMetadataUrl 的正则：那边取的是 URL、不含空格，`"?([^"\s,]+)"?`
 * 用在这里会在第一个空格截断、丢掉其余 scope 词。空引号（scope=""）与缺失
 * 同样返回 null。
 */
export function parseChallengeScope(wwwAuthenticate: string): string | null {
  const match = /(?:^|[\s,])scope\s*=\s*(?:"([^"]+)"|([^"\s,]+))/i.exec(wwwAuthenticate);
  return match?.[1] ?? match?.[2] ?? null;
}

/** 丢弃未消费的 3xx 响应体，避免 keep-alive 连接被悬挂响应占住 */
async function drain(response: Response): Promise<void> {
  if (!response.body) return;
  try {
    await response.body.cancel();
  } catch {
    // 取消失败不影响流程（连接最终由 keepAliveTimeout 或调用方关闭）
  }
}

/**
 * 发现用 GET：手动跟随重定向，每跳目标先过端点准入。
 *
 * 语义与既有 getJson 对齐——网络失败 / 非 2xx / 非 JSON 一律返回 null（不可用，
 * 调用方继续试下一个候选）；但**准入失败与跳数超限是硬错误**，必须上抛：
 * 被拒绝的目标不能靠「再试下一个」静默降级为 discovery_failed。
 */
/** 单次 GET 的结果：拿到响应，或两次尝试均网络级失败（带最后一次的错误消息） */
type FetchOnceResult = Response | { networkError: string };

/** 一次发现读取的最终口径：拿到响应的状态（多跳重定向时为最后一跳），或网络级失败的错误消息 */
type FetchOutcome = { status: number } | { networkError: string };

/** 网络级瞬断（连接重置/超时拒绝）立即原样重试一次；HTTP 状态码不是异常，
 *  走正常分支不进 catch。防一次抖动被误判为「端点不存在」（tinyfish/Clerk 实测：
 *  8414 文档瞬断滑落 OIDC 变体会误报「不支持动态注册」）。两次都失败时不再
 *  静默返回 null，而是把最后一次的错误消息以 { networkError } 带出去，供调用方
 *  区分「网络错误」与「拿到响应但不可用」并上报诊断。 */
async function fetchOnceWithRetry(url: string, fetchImpl: FetchLike): Promise<FetchOnceResult> {
  let lastMessage = '未知';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        // 手动处理重定向：目标必须先过 assertEndpointAllowed 才能继续
        redirect: 'manual',
      });
    } catch (error) {
      // 首次网络级失败 → 重试一次；两次都失败保留最后一次的错误消息
      lastMessage = error instanceof Error && error.message !== '' ? error.message : '未知';
    }
  }
  return { networkError: lastMessage };
}

async function getJsonFollowingValidatedRedirects(
  url: string,
  fetchImpl: FetchLike,
  onOutcome?: (outcome: FetchOutcome) => void,
): Promise<unknown | null> {
  let current = url;
  let redirects = 0;
  // 无限循环：所有分支都 return/throw，第 MAX_REDIRECTS+1 跳由上方分支抛错退出
  for (;;) {
    const attempt = await fetchOnceWithRetry(current, fetchImpl);
    if ('networkError' in attempt) {
      // 两次重试后仍网络级失败：带上最后一次的错误消息供调用方上报
      onOutcome?.({ networkError: attempt.networkError });
      return null;
    }
    const response: Response = attempt;
    // 拿到响应先回报状态，再判断是不是重定向 / Location 合不合法：「3xx 无
    // Location」「非法 Location」两条落空路径由此如实按服务端返回的状态上报
    // （而非被当成网络错误）。同一次请求只回调这一处；多跳时每跳都回调、最终
    // 口径即最后一跳。重定向被拒与超跳数是上抛不是落空——异常直接传出。
    onOutcome?.({ status: response.status });

    if (REDIRECT_STATUSES.has(response.status)) {
      await drain(response);
      const location = response.headers.get('location');
      // 无 Location 的 3xx 无法继续，按不可用处理
      if (!location) return null;
      if (redirects === MAX_REDIRECTS) {
        throw new OAuthFailure(
          'discovery_failed',
          `发现请求重定向超过 ${MAX_REDIRECTS} 跳`,
          undefined,
          current,
        );
      }
      redirects += 1;
      let next: string;
      try {
        // Location 允许相对形式，按当前 URL 解析
        next = new URL(location, current).toString();
      } catch {
        return null;
      }
      // 逐跳准入：302 目标同样受 https/回环约束
      assertEndpointAllowed(next);
      current = next;
      continue;
    }

    if (!response.ok) {
      await drain(response);
      return null;
    }
    try {
      return JSON.parse(await response.text()) as unknown;
    } catch {
      return null;
    }
  }
}

/**
 * well-known 候选构造：RFC 9728 §4.1 / RFC 8414 §3.1 的路径插入式优先。
 * 规范把 well-known 插在 origin 与 path 之间；对带路径的 resource/issuer
 * （https://mcp.notion.com/mcp、本地 Keycloak /realms/momo），追加式会打到
 * 受保护端点（401）或 404（2026-11-10 Notion 实测回归）。
 * 顺序：插入式 → 根形式 → 追加式（历史兼容），去重（无路径时三者合一）。
 */
function wellKnownCandidates(base: string, wellKnownPath: string): string[] {
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    return [`${trimTrailingSlash(base)}/.well-known/${wellKnownPath}`];
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  const trimmedBase = trimTrailingSlash(base);
  return [
    `${parsed.origin}/.well-known/${wellKnownPath}${path}`,
    `${parsed.origin}/.well-known/${wellKnownPath}`,
    `${trimmedBase}/.well-known/${wellKnownPath}`,
  ].filter((value, index, all) => all.indexOf(value) === index);
}

/**
 * 校验一份 AS 元数据文档并组装为 AuthServerMetadata：必需字段（issuer /
 * authorization_endpoint / token_endpoint）齐全 + 端点逐个过准入（防被恶意
 * 资源元数据引向明文 AS）；缺必需字段返回 null。
 * issuer 与发现来源的一致性比对**不在这里**——由 discoverAuthorizationServer
 * 按「必需字段齐全 → 比对 → 准入」的原有顺序把关。
 */
function parseAuthorizationServerDocument(data: AsMetadataShape): AuthServerMetadata | null {
  const declaredIssuer = asString(data.issuer);
  const authorizationEndpoint = asString(data.authorization_endpoint);
  const tokenEndpoint = asString(data.token_endpoint);
  if (!declaredIssuer || !authorizationEndpoint || !tokenEndpoint) return null;
  assertEndpointAllowed(authorizationEndpoint);
  assertEndpointAllowed(tokenEndpoint);
  const registrationEndpoint = asString(data.registration_endpoint);
  const revocationEndpoint = asString(data.revocation_endpoint);
  const userinfoEndpoint = asString(data.userinfo_endpoint);
  if (registrationEndpoint) assertEndpointAllowed(registrationEndpoint);
  if (revocationEndpoint) assertEndpointAllowed(revocationEndpoint);
  if (userinfoEndpoint) assertEndpointAllowed(userinfoEndpoint);
  return {
    issuer: declaredIssuer,
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint,
    revocationEndpoint,
    userinfoEndpoint,
    scopesSupported: Array.isArray(data.scopes_supported)
      ? data.scopes_supported.filter((s): s is string => typeof s === 'string')
      : [],
  };
}

export async function discoverAuthorizationServer(
  issuerUrl: string,
  fetchImpl?: FetchLike,
): Promise<AuthServerMetadata> {
  const issuer = trimTrailingSlash(issuerUrl);
  // R2：issuer 本身同样受准入约束——直接调用也不能向未批准目标发明文发现 GET
  assertEndpointAllowed(issuer);
  const fetchFn = fetchImpl ?? resolveFetch(issuer.startsWith('http://'));
  const candidates = [
    ...wellKnownCandidates(issuer, 'oauth-authorization-server'),
    ...wellKnownCandidates(issuer, 'openid-configuration'),
  ];
  // 带 registration_endpoint 的文档立即定案；首个合法文档兜底。OIDC 变体
  // 常缺 DCR 字段——tinyfish/Clerk 形态下 8414 文档若瞬断被跳过，直接返回
  // OIDC 文档会误报「不支持动态注册」，故缺 DCR 时继续尝试剩余候选。
  let fallbackMeta: AuthServerMetadata | null = null;
  for (const candidate of candidates) {
    const raw = await getJsonFollowingValidatedRedirects(candidate, fetchFn);
    if (raw === null) continue;
    const data = raw as AsMetadataShape;
    // 必需字段预检与 issuer 一致性比对保留在本函数（不进 parseAuthorizationServerDocument），
    // 且必须先于端点准入——保持抽出前的判定顺序：缺字段的文档静默跳过，
    // issuer 不一致在准入之前报 discovery_failed。
    const declaredIssuer = asString(data.issuer);
    if (!declaredIssuer || !asString(data.authorization_endpoint) || !asString(data.token_endpoint)) {
      continue;
    }
    if (trimTrailingSlash(declaredIssuer) !== issuer) {
      throw new OAuthFailure(
        'discovery_failed', '授权服务器元数据 issuer 与来源不一致', undefined, declaredIssuer,
      );
    }
    const meta = parseAuthorizationServerDocument(data);
    if (meta === null) continue; // 上方已预检必需字段，防御式收窄（不可达）
    if (meta.registrationEndpoint) return meta;
    if (fallbackMeta === null) fallbackMeta = meta;
  }
  if (fallbackMeta !== null) return fallbackMeta;
  throw new OAuthFailure('discovery_failed', `无法发现授权服务器：${issuer}`);
}

/**
 * 直连读取一个授权服务器元数据地址（MCP 授权发现用）：地址本身过准入，GET
 * 跟随经校验的重定向；取不到文档报「无法读取授权服务器元数据」，必需字段
 * 不全报「授权服务器元数据缺少必需字段」——两者都是 discovery_failed。
 * 不做 issuer 与来源的一致性比对（调用方拿到的就是它指定要读的地址）。
 */
export async function fetchAuthorizationServerMetadata(
  url: string,
  fetchImpl?: FetchLike,
): Promise<AuthServerMetadata> {
  assertEndpointAllowed(url);
  const fetchFn = fetchImpl ?? resolveFetch(url.startsWith('http://'));
  const raw = await getJsonFollowingValidatedRedirects(url, fetchFn);
  if (raw === null) {
    throw new OAuthFailure('discovery_failed', '无法读取授权服务器元数据', undefined, url);
  }
  const meta = parseAuthorizationServerDocument(raw as AsMetadataShape);
  if (meta === null) {
    throw new OAuthFailure('discovery_failed', '授权服务器元数据缺少必需字段', undefined, url);
  }
  return meta;
}

/**
 * 逐个候选读取资源元数据（RFC 9728），命中即停：authorization_servers 是数组
 * 才算命中。每个候选都经 onAttempt 上报一次结果——'HTTP <status>'（拿到响应
 * 就按真实状态报，不论是否可用：非 2xx、200 但非 JSON、3xx 无 Location /
 * 非法 Location 等落空都按状态口径）、'网络错误'（重试后仍网络级失败）、
 * '缺少 authorization_servers'、'授权服务器均不可用'（accept 拒绝）、命中报
 * 真实状态码。准入不合规的候选直接抛（与 discoverForResource 原状一致）。
 * 全部落空返回 null。
 *
 * accept 把「这份文档能不能用」交回调用方：传了 accept 时，数组命中后还要
 * `await accept(doc)` 为 true 才算命中——返回 false 则上报
 * '授权服务器均不可用' 并继续下一候选（discoverForResource 用它保留
 * 「授权服务器全都发现失败时回退下一候选」的原行为）；不传时数组即命中。
 */
export async function fetchResourceMetadata(
  candidates: string[],
  fetchImpl: FetchLike,
  onAttempt?: (url: string, result: string) => void,
  accept?: (doc: ResourceMetadataDocument) => Promise<boolean>,
): Promise<{ url: string; doc: ResourceMetadataDocument } | null> {
  for (const candidate of candidates) {
    assertEndpointAllowed(candidate);
    // outcome 由回调在 await 期间赋值；用持有者对象承载，绕开 TS 对
    // 「闭包赋值的 let 局部变量仍按初始化值收窄」的控制流限制
    const outcomeRef: { value: FetchOutcome | null } = { value: null };
    const raw = await getJsonFollowingValidatedRedirects(candidate, fetchImpl, (value) => {
      outcomeRef.value = value;
    });
    if (raw === null) {
      // 按最终一次尝试的口径上报：拿到响应就报真实状态（含落空的畸形重定向
      // 3xx），只有网络级失败报「网络错误」；outcome 缺失时防御式归入网络错误
      const observed = outcomeRef.value;
      const result =
        observed !== null && 'status' in observed ? `HTTP ${observed.status}` : '网络错误';
      onAttempt?.(candidate, result);
      continue;
    }
    const doc = raw as ResourceMetadataDocument;
    if (!Array.isArray(doc.authorization_servers)) {
      onAttempt?.(candidate, '缺少 authorization_servers');
      continue;
    }
    // 数组命中后交 accept 终审；false 视为「这份文档里没有可用的授权服务器」，
    // 回退下一候选（保持抽出前 discoverForResource 原循环的回退行为）
    if (accept && !(await accept(doc))) {
      onAttempt?.(candidate, '授权服务器均不可用');
      continue;
    }
    // 命中上报真实状态码（2xx 非 200 也如实；outcome 缺失时防御式退回 200）
    const observed = outcomeRef.value;
    onAttempt?.(
      candidate,
      observed !== null && 'status' in observed ? `HTTP ${observed.status}` : 'HTTP 200',
    );
    return { url: candidate, doc };
  }
  return null;
}

export async function discoverForResource(
  resourceUrl: string,
  wwwAuthenticate: string | null,
  fetchImpl?: FetchLike,
): Promise<AuthServerMetadata> {
  const fetchFn = fetchImpl ?? resolveFetch(resourceUrl.startsWith('http://'));
  const metadataUrl = wwwAuthenticate ? parseResourceMetadataUrl(wwwAuthenticate) : null;
  const candidates = metadataUrl
    ? [metadataUrl]
    : wellKnownCandidates(resourceUrl, 'oauth-protected-resource');
  // accept 里逐个 issuer 试发现：全不可用（数组为空或都发现失败）返回 false，
  // 让 fetchResourceMetadata 回退下一候选——与抽出前的原循环逐步等价。
  // 对不合规 issuer 的 assertEndpointAllowed 仍直接抛，不吞。
  // found 由 accept 在 await 期间赋值；用持有者对象承载，绕开 TS 对闭包赋值
  // 局部变量的初始化收窄（同 outcomeRef）。
  const foundRef: { value: AuthServerMetadata | null } = { value: null };
  const hit = await fetchResourceMetadata(candidates, fetchFn, undefined, async (doc) => {
    const servers = doc.authorization_servers;
    if (!Array.isArray(servers)) return false;
    for (const server of servers) {
      if (typeof server !== 'string' || server === '') continue;
      assertEndpointAllowed(server);
      try {
        foundRef.value = await discoverAuthorizationServer(server, fetchFn);
        return true;
      } catch {
        // 该 issuer 不可用，继续下一个
      }
    }
    return false;
  });
  if (hit !== null && foundRef.value !== null) return foundRef.value;
  throw new OAuthFailure('discovery_failed', '无法从资源元数据发现授权服务器');
}
