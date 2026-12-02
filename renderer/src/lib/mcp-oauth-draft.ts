// renderer/src/lib/mcp-oauth-draft.ts
//
// MCP OAuth 预注册设置块的草稿库：View/Input 转换 + §7 规则的渲染端镜像校验 +
// 错误消息拆分。校验规则的权威在主进程（electron/src/main/oauth/mcp-client-config.ts
// 的 validateMcpOAuthClientConfig / parseLoopbackRedirectUri，以及
// electron/src/main/util/url-guard.ts 的 isHttpsOrLoopbackHttp，renderer 镜像
// 见 ./url-guard）——本文件逐条镜像它们的判定，目的只是把错误落到具体字段下方，
// 不做第二套规则；镜像放过而主进程拒绝时，主进程文案照常显示在表单错误区。
import type { McpOAuthClientConfigInput, McpOAuthClientConfigView } from '../ipc/types';
import { isHttpsOrLoopbackHttp } from './url-guard';

/** 新建表单「认证方式」选择器的取值：无 / OAuth */
export type McpOAuthAuthMode = 'none' | 'oauth';

/** 表单草稿。secretInput = 本次输入的 Client Secret（只写不读）；
 *  hasClientSecret = 持久化状态（密钥环里是否已存）；
 *  clearSecret = 点了「清除」且未再输入（draftToInput 时落 null） */
export interface McpOAuthDraft {
  clientId: string;
  scope: string;
  redirectUri: string;
  authServerMetadataUrl: string;
  secretInput: string;
  hasClientSecret: boolean;
  clearSecret: boolean;
}

/** 草稿的字段名（含 clientSecret——Secret 无校验规则，错误键不会出现它，但字段组组件按字段名取错误） */
export type McpOAuthField = 'clientId' | 'clientSecret' | 'scope' | 'redirectUri' | 'authServerMetadataUrl';

/** 逐字段错误落点（字段下方 12px 错误行） */
export type McpOAuthDraftErrors = Partial<Record<McpOAuthField, string>>;

/** 全空草稿（规范形态） */
export const EMPTY_MCP_OAUTH_DRAFT: McpOAuthDraft = {
  clientId: '',
  scope: '',
  redirectUri: '',
  authServerMetadataUrl: '',
  secretInput: '',
  hasClientSecret: false,
  clearSecret: false,
};

/** 视图 → 草稿：四项照抄，本次输入清空、清除标记复位 */
export function draftFromView(view: McpOAuthClientConfigView): McpOAuthDraft {
  return {
    clientId: view.clientId,
    scope: view.scope,
    redirectUri: view.redirectUri,
    authServerMetadataUrl: view.authServerMetadataUrl,
    secretInput: '',
    hasClientSecret: view.hasClientSecret,
    clearSecret: false,
  };
}

/** 草稿是否全空：四项 trim 后全空、本次 Secret 输入为空串、未存过 Secret、未点清除 */
export function draftIsBlank(draft: McpOAuthDraft): boolean {
  return (
    draft.clientId.trim() === '' &&
    draft.scope.trim() === '' &&
    draft.redirectUri.trim() === '' &&
    draft.authServerMetadataUrl.trim() === '' &&
    draft.secretInput === '' &&
    !draft.hasClientSecret &&
    !draft.clearSecret
  );
}

/** 草稿 → IPC 入参。clientSecret 三态（与主进程 saveMcpOAuthClientConfig 的三态注释一致）：
 *  输入 trim 后非空 → 写入 trim 后的值；点了清除且未再输入 → null（清除）；
 *  否则 → undefined（保留现值）。四项原样透传，trim 与归一是主进程的职责。 */
export function draftToInput(draft: McpOAuthDraft): McpOAuthClientConfigInput {
  const four = {
    clientId: draft.clientId,
    scope: draft.scope,
    redirectUri: draft.redirectUri,
    authServerMetadataUrl: draft.authServerMetadataUrl,
  };
  const trimmedSecret = draft.secretInput.trim();
  if (trimmedSecret !== '') return { ...four, clientSecret: trimmedSecret };
  if (draft.clearSecret) return { ...four, clientSecret: null };
  return { ...four, clientSecret: undefined };
}

/** scope 归一——镜像主进程 normalizeScope：trim 后按空白切分、以单个空格拼回（折叠任意连续空白） */
function normalizeScope(scope: string): string {
  const trimmed = scope.trim();
  if (trimmed === '') return '';
  return trimmed.split(/\s+/).join(' ');
}

/** 回调地址覆盖解析——逐行照抄主进程 parseLoopbackRedirectUri（mcp-client-config.ts）：
 *  仅接受 http://127.0.0.1:端口/路径 或 http://localhost:端口/路径
 *  （主机只认这两个字面量、转小写，含 IPv6 回环 [::1] 也不行；端口必填且为 1–65535 的整数；
 *  无查询、无片段、无用户名密码；路径为空补 `/`）。解析失败（含非法串）返回 null。 */
function parseLoopbackRedirectUri(redirectUri: string): { host: '127.0.0.1' | 'localhost'; port: number; path: string } | null {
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

/** 逐字段镜像校验。空串即「未设置」不报错；长度与形态规则照抄主进程
 *  validateMcpOAuthClientConfig（该函数会先 trim / 归一，这里对 trim / 归一后的值判定，
 *  保证「渲染端放过 ⇒ 主进程必过」）。 */
export function validateMcpOAuthDraft(draft: McpOAuthDraft): McpOAuthDraftErrors {
  const errors: McpOAuthDraftErrors = {};
  if (draft.clientId.trim().length > 512) {
    errors.clientId = 'Client ID 不能超过 512 个字符';
  }
  // 主进程折叠连续空白后只查长度、从不因空白形态报错——镜像同一口径：
  // 连续空格 / 首尾空白不算错，只有归一后超长才报错
  if (normalizeScope(draft.scope).length > 1024) {
    errors.scope = 'Scope 不能超过 1024 个字符';
  }
  const redirectUri = draft.redirectUri.trim();
  if (redirectUri !== '' && parseLoopbackRedirectUri(redirectUri) === null) {
    errors.redirectUri = '回调地址覆盖必须是 http://127.0.0.1:端口/路径 或 http://localhost:端口/路径';
  }
  const metadataUrl = draft.authServerMetadataUrl.trim();
  if (metadataUrl !== '' && !isHttpsOrLoopbackHttp(metadataUrl)) {
    errors.authServerMetadataUrl = '授权服务器元数据地址必须是 https:// 地址，或 http://127.0.0.1 / http://localhost';
  }
  return errors;
}

/** 生效回调地址——镜像主进程 effectiveCallbackUri（mcp-registration.ts）的口径：
 *  覆盖值可解析（回环 http 且带端口）则用归一形式 `http://主机:端口/路径`
 *  （主机小写、前导零端口归一、无路径补 `/`），解析不了（含非法串）退回默认值。
 *  默认值的单一来源是主进程 oauth:getMcpOAuthDefaults 的 defaultCallbackUri。 */
export function effectiveCallbackUri(draft: McpOAuthDraft, defaultCallbackUri: string): string {
  const parsed = parseLoopbackRedirectUri(draft.redirectUri.trim());
  if (parsed === null) return defaultCallbackUri;
  return `http://${parsed.host}:${parsed.port}${parsed.path}`;
}

/** 多行错误消息拆分：按 `\r?\n` 切行、跳过空行与纯空白行——首个非空行为首行结论，
 *  其余非空行为轨迹（CRLF 与首行前的空行都兼容；全是空行时首行为空串）。 */
export function splitOAuthMessage(message: string): { headline: string; trace: string[] } {
  const nonBlankLines = message.split(/\r?\n/).filter((line) => line.trim() !== '');
  const [headline = '', ...trace] = nonBlankLines;
  return { headline, trace };
}

/** OAuthErrorBlock 轨迹块默认露出的行数（超出时给「展开全部」按钮） */
export const TRACE_COLLAPSED_LINES = 4;
