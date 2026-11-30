// electron/src/main/oauth/mcp-settings.ts
//
// MCP OAuth 设置块的「库 JSON + 密钥环 secret」编排读写。
// 非密四项落 mcp_definitions.oauth_client_json（Task 2 的读写函数）；secret 走
// keychain 门面（键族见 oauth/keys.ts）——secret 绝不落 SQLite。
import { getSecret, setSecret, deleteSecret } from '../storage/keychain';
import { logger } from '../logger';
import { OAuthFailure } from './types';
import {
  getMcpConfig,
  getMcpOAuthClientConfigJson,
  setMcpOAuthClientConfigJson,
} from '../mcp/host-manager';
import { mcpClientSecretKey } from './keys';
import {
  parseMcpOAuthClientConfigJson,
  validateMcpOAuthClientConfig,
} from './mcp-client-config';
import type {
  McpOAuthClientConfig,
  McpOAuthClientConfigInput,
  McpOAuthClientConfigView,
} from './mcp-client-config';

/** 同步读非密四项（库 JSON 容错解析；未注册或未设置的 MCP 同样得全空——读取链路零额外分支） */
export function readMcpOAuthClientConfig(mcpName: string): McpOAuthClientConfig {
  return parseMcpOAuthClientConfigJson(getMcpOAuthClientConfigJson(mcpName));
}

/** 读视图：非密四项 + 密钥环里是否存有 client secret。列值 NULL 且 MCP 未注册时抛错。 */
export async function loadMcpOAuthClientConfigView(
  mcpName: string,
): Promise<McpOAuthClientConfigView> {
  const json = getMcpOAuthClientConfigJson(mcpName);
  if (json === null && getMcpConfig(mcpName) === null) {
    throw new Error(`MCP ${mcpName} 未注册`);
  }
  const secret = await getSecret(mcpClientSecretKey(mcpName));
  return { ...parseMcpOAuthClientConfigJson(json), hasClientSecret: secret !== null };
}

/**
 * 整体替换设置块：先校验（不合法抛 OAuthFailure('invalid_oauth_config', …)，
 * 此时既不写库也不碰密钥环），再写库 JSON，最后按 clientSecret 三态处理密钥环
 * （undefined = 保留现值；null 或 trim 后空串 = 清除；trim 后非空 = 写入 trim 后的值）。
 * 写库与密钥环不是一个事务：保留现值时先读密钥环（失败抛 keychain_unavailable，
 * 库未动）；写 / 删密钥环失败则把库值回滚到保存前，再以 keychain_unavailable 上报。
 */
export async function saveMcpOAuthClientConfig(
  mcpName: string,
  input: McpOAuthClientConfigInput,
): Promise<McpOAuthClientConfigView> {
  const config = validateMcpOAuthClientConfig(input);
  const key = mcpClientSecretKey(mcpName);
  // clientSecret 三态（字符串先 trim）：undefined 保留现值；null 或 trim 后空串 = 清除；
  // trim 后非空 = 写入 trim 后的值。从网页复制带尾随换行的 secret 是真实场景，
  // 原样写入会导致令牌端点回 invalid_client。
  const secret = typeof input.clientSecret === 'string' ? input.clientSecret.trim() : input.clientSecret;
  let hasClientSecret: boolean;
  if (input.clientSecret === undefined) {
    // 保留现值：先读密钥环定视图状态——读失败直接抛出，此时库未动
    try {
      hasClientSecret = (await getSecret(key)) !== null;
    } catch (err) {
      throw new OAuthFailure(
        'keychain_unavailable',
        '系统密钥环不可用，无法保存 OAuth 客户端设置',
        undefined,
        err instanceof Error ? err.message : String(err),
      );
    }
  } else {
    hasClientSecret = false; // 下面按三态写 / 删后覆盖
  }
  const previous = getMcpOAuthClientConfigJson(mcpName);
  setMcpOAuthClientConfigJson(mcpName, JSON.stringify(config));
  try {
    if (secret === null || secret === '') {
      await deleteSecret(key); // null / trim 后空串 = 清除
      hasClientSecret = false;
    } else if (secret !== undefined) {
      await setSecret(key, secret); // trim 后非空字符串 = 写入
      hasClientSecret = true;
    }
  } catch (err) {
    // 库已写新值而密钥环失败：回滚到保存前的库值（回滚失败只 warn，不掩盖原错误）
    try {
      setMcpOAuthClientConfigJson(mcpName, previous);
    } catch {
      logger.warn('MCP OAuth 设置回滚失败，库值可能停留在新值', { name: mcpName });
    }
    throw new OAuthFailure(
      'keychain_unavailable',
      '系统密钥环不可用，无法保存 OAuth 客户端设置',
      undefined,
      err instanceof Error ? err.message : String(err),
    );
  }
  return { ...config, hasClientSecret };
}

/** 读 client secret（授权发起用；不存在返回 null）。密钥环读取失败包成 keychain_unavailable（与 save 同口径）。 */
export async function getMcpOAuthClientSecret(mcpName: string): Promise<string | null> {
  try {
    return await getSecret(mcpClientSecretKey(mcpName));
  } catch (err) {
    throw new OAuthFailure(
      'keychain_unavailable',
      '系统密钥环不可用，无法读取 OAuth 客户端设置',
      undefined,
      err instanceof Error ? err.message : String(err),
    );
  }
}

/** 清除 client secret（幂等：键不存在时无事发生；不校验 MCP 是否注册）。 */
export async function clearMcpOAuthClientSecret(mcpName: string): Promise<void> {
  await deleteSecret(mcpClientSecretKey(mcpName));
}
