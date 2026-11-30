// electron/src/main/oauth/mcp-settings.ts
//
// MCP OAuth 设置块的「库 JSON + 密钥环 secret」编排读写。
// 非密四项落 mcp_definitions.oauth_client_json（Task 2 的读写函数）；secret 走
// keychain 门面（键族见 oauth/keys.ts）——secret 绝不落 SQLite。
import { getSecret, setSecret, deleteSecret } from '../storage/keychain';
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
 * （undefined = 保留现值；null 或空串 = 清除；非空字符串 = 写入）。
 */
export async function saveMcpOAuthClientConfig(
  mcpName: string,
  input: McpOAuthClientConfigInput,
): Promise<McpOAuthClientConfigView> {
  const config = validateMcpOAuthClientConfig(input);
  setMcpOAuthClientConfigJson(mcpName, JSON.stringify(config));
  const key = mcpClientSecretKey(mcpName);
  let hasClientSecret: boolean;
  if (input.clientSecret === undefined) {
    hasClientSecret = (await getSecret(key)) !== null; // 保留现值：读一次密钥环报真实状态
  } else if (input.clientSecret === null || input.clientSecret === '') {
    await deleteSecret(key); // null / 空串 = 清除
    hasClientSecret = false;
  } else {
    await setSecret(key, input.clientSecret); // 非空字符串 = 写入
    hasClientSecret = true;
  }
  return { ...config, hasClientSecret };
}

/** 读 client secret（授权发起用；不存在返回 null）。 */
export async function getMcpOAuthClientSecret(mcpName: string): Promise<string | null> {
  return await getSecret(mcpClientSecretKey(mcpName));
}

/** 清除 client secret（幂等：键不存在时无事发生；不校验 MCP 是否注册）。 */
export async function clearMcpOAuthClientSecret(mcpName: string): Promise<void> {
  await deleteSecret(mcpClientSecretKey(mcpName));
}
