// electron/src/main/oauth/mcp-client-config.ts
//
// MCP 预注册客户端设置块：纯类型 + 校验 + 容错解析。
// 约束：本文件不得 import DB / keychain / electron——纯函数层；
// 库 JSON 与密钥环 secret 的编排在 mcp-settings.ts。
import { isHttpsOrLoopbackHttp } from '../util/url-guard';
import { logger } from '../logger';
import { OAuthFailure } from './types';

/** MCP OAuth 预注册客户端设置块（mcp_definitions.oauth_client_json 列的 JSON 形状，四项皆可空 = 未设置） */
export interface McpOAuthClientConfig {
  clientId: string;
  scope: string;
  redirectUri: string;
  authServerMetadataUrl: string;
}

export interface McpOAuthClientConfigView extends McpOAuthClientConfig {
  hasClientSecret: boolean;
}

/** clientSecret 三态：undefined = 保留现值；null 或空串 = 清除；非空字符串 = 写入 */
export interface McpOAuthClientConfigInput extends McpOAuthClientConfig {
  clientSecret?: string | null;
}

/** 全空设置块（未设置任何项的规范形态） */
export const EMPTY_MCP_OAUTH_CLIENT_CONFIG: Readonly<McpOAuthClientConfig> = {
  clientId: '',
  scope: '',
  redirectUri: '',
  authServerMetadataUrl: '',
};

/** 入参形状守卫：四个字符串字段必须都在且都是字符串；clientSecret 可缺省、null 或字符串，
 *  其余类型一律 false；非对象（含数组）一律 false。只判形状，不校验取值。 */
export function isMcpOAuthClientConfigInput(value: unknown): value is McpOAuthClientConfigInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  const fourStrings =
    typeof rec.clientId === 'string' &&
    typeof rec.scope === 'string' &&
    typeof rec.redirectUri === 'string' &&
    typeof rec.authServerMetadataUrl === 'string';
  if (!fourStrings) return false;
  const secret = rec.clientSecret;
  return secret === undefined || secret === null || typeof secret === 'string';
}

/** scope 归一：trim 后按空白切分、滤空、以单个空格拼回（折叠任意连续空白）；全空白视为未设置 */
function normalizeScope(scope: string): string {
  const trimmed = scope.trim();
  if (trimmed === '') return '';
  return trimmed.split(/\s+/).join(' ');
}

/**
 * 只接受 http://127.0.0.1:端口/路径 或 http://localhost:端口/路径
 * （无查询、无片段、无用户名密码）；否则 null。
 */
export function parseLoopbackRedirectUri(
  redirectUri: string,
): { host: '127.0.0.1' | 'localhost'; port: number; path: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:') return null;
  const host = parsed.hostname.toLowerCase(); // WHATWG URL 已把主机转小写，这里再兜一道
  if (host !== '127.0.0.1' && host !== 'localhost') return null;
  if (parsed.port === '') return null; // 缺端口（如 http://127.0.0.1/callback）不接受
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (parsed.search !== '' || parsed.hash !== '') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  const path = parsed.pathname === '' ? '/' : parsed.pathname;
  if (!path.startsWith('/')) return null;
  return { host, port, path };
}

/**
 * trim 并校验（scope 按空白切分后以单个空格拼回）；不合法抛
 * OAuthFailure('invalid_oauth_config', <指明字段>)。空串即未设置：
 * clientId 非空时 ≤512；scope 归一后 ≤1024；redirectUri 为空或回环 http；
 * authServerMetadataUrl 为空或 https / 回环 http。
 */
export function validateMcpOAuthClientConfig(raw: McpOAuthClientConfig): McpOAuthClientConfig {
  const clientId = raw.clientId.trim();
  if (clientId.length > 512) {
    throw new OAuthFailure('invalid_oauth_config', 'clientId 过长（上限 512 字符）');
  }
  const scope = normalizeScope(raw.scope);
  if (scope.length > 1024) {
    throw new OAuthFailure('invalid_oauth_config', 'Scope 过长（上限 1024 个字符）');
  }
  const redirectUri = raw.redirectUri.trim();
  if (redirectUri !== '' && parseLoopbackRedirectUri(redirectUri) === null) {
    throw new OAuthFailure(
      'invalid_oauth_config',
      '回调地址覆盖只接受 http://127.0.0.1:端口/路径 或 http://localhost:端口/路径（无查询、无片段、无用户名密码）',
    );
  }
  const authServerMetadataUrl = raw.authServerMetadataUrl.trim();
  if (authServerMetadataUrl !== '' && !isHttpsOrLoopbackHttp(authServerMetadataUrl)) {
    throw new OAuthFailure(
      'invalid_oauth_config',
      '元数据地址必须是 https 或回环 http（127.0.0.1 / localhost）',
    );
  }
  return { clientId, scope, redirectUri, authServerMetadataUrl };
}

/**
 * 容错读取 oauth_client_json：NULL / 空串 / 坏 JSON / 非普通对象 → EMPTY（坏值 warn 一条，
 * 带原文前 32 字符）；合法对象则四个字段各取字符串值，缺键或非字符串按空串。
 * 不做取值校验——库里的值按原样读出，授权发起时再用。
 */
export function parseMcpOAuthClientConfigJson(
  json: string | null | undefined,
): McpOAuthClientConfig {
  if (!json) return { ...EMPTY_MCP_OAUTH_CLIENT_CONFIG };
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    logger.warn('mcp_definitions.oauth_client_json 非法 JSON，已按未设置处理', {
      prefix: json.slice(0, 32),
    });
    return { ...EMPTY_MCP_OAUTH_CLIENT_CONFIG };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    logger.warn('mcp_definitions.oauth_client_json 非 JSON object，已按未设置处理', {
      prefix: json.slice(0, 32),
    });
    return { ...EMPTY_MCP_OAUTH_CLIENT_CONFIG };
  }
  const rec = parsed as Record<string, unknown>;
  const pick = (v: unknown): string => (typeof v === 'string' ? v : '');
  return {
    clientId: pick(rec.clientId),
    scope: pick(rec.scope),
    redirectUri: pick(rec.redirectUri),
    authServerMetadataUrl: pick(rec.authServerMetadataUrl),
  };
}
