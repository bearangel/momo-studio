// renderer/src/lib/mcp-oauth-draft.test.ts
//
// MCP OAuth 设置草稿库的行为测试：转换、镜像校验、消息拆分。
// 校验规则与主进程逐条对齐（双端契约）：主进程权威实现见
// electron/src/main/oauth/mcp-client-config.ts（validateMcpOAuthClientConfig /
// parseLoopbackRedirectUri）、electron/src/main/oauth/mcp-registration.ts
// （effectiveCallbackUri 的解析归一口径）与 electron/src/main/util/url-guard.ts
// （isHttpsOrLoopbackHttp）。
// 四个类型导出（McpOAuthAuthMode / McpOAuthDraft / McpOAuthField /
// McpOAuthDraftErrors）无运行时行为，`import type` 在运行时被擦除，由根目录
// typecheck 覆盖其存在性，不设运行时用例。
import { describe, it, expect } from 'vitest';
import type { McpOAuthClientConfigView } from '../ipc/types';
import {
  EMPTY_MCP_OAUTH_DRAFT,
  TRACE_COLLAPSED_LINES,
  draftFromView,
  draftIsBlank,
  draftToInput,
  effectiveCallbackUri,
  splitOAuthMessage,
  validateMcpOAuthDraft,
} from './mcp-oauth-draft';

/** 构造指定字段的草稿（未给的字段取空草稿值） */
function draftWith(overrides: Partial<typeof EMPTY_MCP_OAUTH_DRAFT>): typeof EMPTY_MCP_OAUTH_DRAFT {
  return { ...EMPTY_MCP_OAUTH_DRAFT, ...overrides };
}

describe('EMPTY_MCP_OAUTH_DRAFT 与 draftFromView', () => {
  it('空草稿：四项 + secretInput 全空串，hasClientSecret / clearSecret 均 false', () => {
    expect(EMPTY_MCP_OAUTH_DRAFT).toEqual({
      clientId: '',
      scope: '',
      redirectUri: '',
      authServerMetadataUrl: '',
      secretInput: '',
      hasClientSecret: false,
      clearSecret: false,
    });
  });

  it('draftFromView：四项照抄视图，secretInput 空、clearSecret false、hasClientSecret 取视图', () => {
    const view: McpOAuthClientConfigView = {
      clientId: 'cid-1',
      scope: 'read write',
      redirectUri: '',
      authServerMetadataUrl: 'https://as.example.com',
      hasClientSecret: true,
    };
    expect(draftFromView(view)).toEqual({
      clientId: 'cid-1',
      scope: 'read write',
      redirectUri: '',
      authServerMetadataUrl: 'https://as.example.com',
      secretInput: '',
      hasClientSecret: true,
      clearSecret: false,
    });
  });

  it('draftFromView：全空视图得到空草稿（与 EMPTY_MCP_OAUTH_DRAFT 相同）', () => {
    const view: McpOAuthClientConfigView = {
      clientId: '',
      scope: '',
      redirectUri: '',
      authServerMetadataUrl: '',
      hasClientSecret: false,
    };
    expect(draftFromView(view)).toEqual({ ...EMPTY_MCP_OAUTH_DRAFT });
  });
});

describe('draftIsBlank', () => {
  it('空草稿 → true；四项 trim 后全空仍算空', () => {
    expect(draftIsBlank({ ...EMPTY_MCP_OAUTH_DRAFT })).toBe(true);
    expect(draftIsBlank(draftWith({ clientId: '  ', scope: ' ' }))).toBe(true);
  });

  it('任一四项非空 / secretInput 非空 / hasClientSecret / clearSecret → false', () => {
    expect(draftIsBlank(draftWith({ clientId: 'cid' }))).toBe(false);
    expect(draftIsBlank(draftWith({ scope: 'read' }))).toBe(false);
    expect(draftIsBlank(draftWith({ redirectUri: 'http://127.0.0.1:48484/callback' }))).toBe(false);
    expect(draftIsBlank(draftWith({ authServerMetadataUrl: 'https://as.example.com' }))).toBe(false);
    expect(draftIsBlank(draftWith({ secretInput: 's3' }))).toBe(false);
    expect(draftIsBlank(draftWith({ hasClientSecret: true }))).toBe(false);
    expect(draftIsBlank(draftWith({ clearSecret: true }))).toBe(false);
  });
});

describe('draftToInput 三态', () => {
  it('未动 → undefined；清除 → null；输入 → trim 后的值；清除后再输入以输入为准', () => {
    expect(draftToInput({ ...EMPTY_MCP_OAUTH_DRAFT }).clientSecret).toBeUndefined();
    expect(draftToInput({ ...EMPTY_MCP_OAUTH_DRAFT, hasClientSecret: true, clearSecret: true }).clientSecret).toBeNull();
    expect(draftToInput({ ...EMPTY_MCP_OAUTH_DRAFT, secretInput: '  s3  ' }).clientSecret).toBe('s3');
    expect(draftToInput({ ...EMPTY_MCP_OAUTH_DRAFT, hasClientSecret: true, clearSecret: true, secretInput: 'new' }).clientSecret).toBe('new');
  });

  it('纯空白输入视为未输入：随 clearSecret 走清除 / 保留；四项照草稿原样透传', () => {
    expect(draftToInput(draftWith({ clearSecret: true, secretInput: '   ' })).clientSecret).toBeNull();
    expect(draftToInput(draftWith({ secretInput: '   ' })).clientSecret).toBeUndefined();
    const input = draftToInput(draftWith({ clientId: ' c ', scope: 'read' }));
    expect(input.clientId).toBe(' c ');
    expect(input.scope).toBe('read');
  });
});

describe('validateMcpOAuthDraft：回调地址覆盖', () => {
  it('放行 http://localhost:8484/oauth/callback 与 http://127.0.0.1:48484/callback', () => {
    expect(validateMcpOAuthDraft(draftWith({ redirectUri: 'http://localhost:8484/oauth/callback' })).redirectUri).toBeUndefined();
    expect(validateMcpOAuthDraft(draftWith({ redirectUri: 'http://127.0.0.1:48484/callback' })).redirectUri).toBeUndefined();
  });

  it('大小写与省略路径放行：LOCALHOST 主机、结尾斜杠、无路径（主进程解析归一前先放行）', () => {
    expect(validateMcpOAuthDraft(draftWith({ redirectUri: 'http://LOCALHOST:48484/cb' })).redirectUri).toBeUndefined();
    expect(validateMcpOAuthDraft(draftWith({ redirectUri: 'http://127.0.0.1:48484/' })).redirectUri).toBeUndefined();
    expect(validateMcpOAuthDraft(draftWith({ redirectUri: 'http://127.0.0.1:48484' })).redirectUri).toBeUndefined();
  });

  it('逐条拒绝：https / 无端口 / 端口 0 / 端口 70000 / 查询串 / 片段 / 用户名密码 / 非回环主机 / IPv6 回环', () => {
    const msg = '回调地址覆盖必须是 http://127.0.0.1:端口/路径 或 http://localhost:端口/路径';
    expect(validateMcpOAuthDraft(draftWith({ redirectUri: 'https://127.0.0.1:48484/callback' })).redirectUri).toBe(msg);
    expect(validateMcpOAuthDraft(draftWith({ redirectUri: 'http://127.0.0.1/callback' })).redirectUri).toBe(msg);
    expect(validateMcpOAuthDraft(draftWith({ redirectUri: 'http://127.0.0.1:0/callback' })).redirectUri).toBe(msg);
    expect(validateMcpOAuthDraft(draftWith({ redirectUri: 'http://127.0.0.1:70000/callback' })).redirectUri).toBe(msg);
    expect(validateMcpOAuthDraft(draftWith({ redirectUri: 'http://127.0.0.1:48484/callback?x=1' })).redirectUri).toBe(msg);
    expect(validateMcpOAuthDraft(draftWith({ redirectUri: 'http://127.0.0.1:48484/callback#frag' })).redirectUri).toBe(msg);
    expect(validateMcpOAuthDraft(draftWith({ redirectUri: 'http://user:pw@127.0.0.1:48484/callback' })).redirectUri).toBe(msg);
    expect(validateMcpOAuthDraft(draftWith({ redirectUri: 'http://example.com:48484/callback' })).redirectUri).toBe(msg);
    // 回环但不在回环覆盖白名单（主进程 parseLoopbackRedirectUri 只认 127.0.0.1 / localhost 两个主机）
    expect(validateMcpOAuthDraft(draftWith({ redirectUri: 'http://[::1]:48484/callback' })).redirectUri).toBe(msg);
  });

  it('空串即未设置，不报错', () => {
    expect(validateMcpOAuthDraft(draftWith({ redirectUri: '' })).redirectUri).toBeUndefined();
  });
});

describe('validateMcpOAuthDraft：元数据地址 / clientId / scope', () => {
  it('元数据地址：https 与回环 http 放行；非回环 http 与解析不了的串拒绝', () => {
    const msg = '授权服务器元数据地址必须是 https:// 地址，或 http://127.0.0.1 / http://localhost';
    expect(validateMcpOAuthDraft(draftWith({ authServerMetadataUrl: 'https://as.example.com/.well-known/oauth-protected-resource' })).authServerMetadataUrl).toBeUndefined();
    expect(validateMcpOAuthDraft(draftWith({ authServerMetadataUrl: 'http://127.0.0.1:8080/meta' })).authServerMetadataUrl).toBeUndefined();
    expect(validateMcpOAuthDraft(draftWith({ authServerMetadataUrl: 'http://localhost:3000/mcp' })).authServerMetadataUrl).toBeUndefined();
    expect(validateMcpOAuthDraft(draftWith({ authServerMetadataUrl: 'http://192.168.1.5/mcp' })).authServerMetadataUrl).toBe(msg);
    expect(validateMcpOAuthDraft(draftWith({ authServerMetadataUrl: 'not a url' })).authServerMetadataUrl).toBe(msg);
    expect(validateMcpOAuthDraft(draftWith({ authServerMetadataUrl: '' })).authServerMetadataUrl).toBeUndefined();
  });

  it('元数据地址与回调地址的分叉点（防把两套助手「统一」）：IPv6 回环放行、无端口放行', () => {
    // isHttpsOrLoopbackHttp 的回环含 [::1]——回调地址覆盖的解析只认 127.0.0.1 / localhost，两者有意不同
    expect(validateMcpOAuthDraft(draftWith({ authServerMetadataUrl: 'http://[::1]:8080/meta' })).authServerMetadataUrl).toBeUndefined();
    // 元数据地址不要求端口——回调地址覆盖必填端口，两者有意不同
    expect(validateMcpOAuthDraft(draftWith({ authServerMetadataUrl: 'http://127.0.0.1/meta' })).authServerMetadataUrl).toBeUndefined();
  });

  it('clientId：trim 后 513 字符报错（输入带首尾空白同样报错），512 放行', () => {
    expect(validateMcpOAuthDraft(draftWith({ clientId: 'x'.repeat(513) })).clientId).toBe('Client ID 不能超过 512 个字符');
    expect(validateMcpOAuthDraft(draftWith({ clientId: `  ${'x'.repeat(513)} ` })).clientId).toBe('Client ID 不能超过 512 个字符');
    expect(validateMcpOAuthDraft(draftWith({ clientId: 'x'.repeat(512) })).clientId).toBeUndefined();
  });

  // 任务书测试标题写「scope 含连续空格各报错」，但主进程权威实现（normalizeScope）
  // 是折叠连续空白后只查 1024 上限、从不因空白形态报错；计划 Global Constraints 也
  // 钉明「以主进程实际实现为准」。因此镜像口径：连续空格 / 首尾空白不报错，
  // 只有归一后超长才报错——本用例的超长输入本身就含连续空格。
  it('scope：归一（折叠空白）后超 1024 报错；连续空格与首尾空白本身不报错；1024 边界放行', () => {
    const msg = 'Scope 不能超过 1024 个字符';
    // 四个 300 字符 token 用双空格连接：含连续空格，归一后 4×300+3 = 1203 > 1024 → 报错
    const token = 'a'.repeat(300);
    const tooLong = `${token}  ${token}  ${token}  ${token}`;
    expect(validateMcpOAuthDraft(draftWith({ scope: tooLong })).scope).toBe(msg);
    // 连续空格 / 首尾空白单独出现（主进程会折叠 / trim）→ 不报错
    expect(validateMcpOAuthDraft(draftWith({ scope: 'read  write' })).scope).toBeUndefined();
    expect(validateMcpOAuthDraft(draftWith({ scope: '  read write ' })).scope).toBeUndefined();
    // 边界：归一后恰 1024 放行、1025 报错
    expect(validateMcpOAuthDraft(draftWith({ scope: 'a'.repeat(1024) })).scope).toBeUndefined();
    expect(validateMcpOAuthDraft(draftWith({ scope: 'a'.repeat(1025) })).scope).toBe(msg);
  });

  it('scope：原始超 1024、归一后 ≤ 1024 不报错（先折叠再量长，锁死镜像口径）', () => {
    // 原始 500 + 30 + 500 = 1030 > 1024；归一后 500 + 1 + 500 = 1001 ≤ 1024 → 不报错
    const raw = 'a'.repeat(500) + ' '.repeat(30) + 'a'.repeat(500);
    expect(raw.length).toBe(1030);
    expect(validateMcpOAuthDraft(draftWith({ scope: raw })).scope).toBeUndefined();
  });

  it('全空草稿零错误', () => {
    expect(validateMcpOAuthDraft({ ...EMPTY_MCP_OAUTH_DRAFT })).toEqual({});
  });
});

describe('effectiveCallbackUri', () => {
  const defaultUri = 'http://127.0.0.1:48484/callback';
  it('有覆盖用主进程口径的归一形式（主机小写、端口归一、无路径补 /），否则默认值', () => {
    expect(effectiveCallbackUri(draftWith({ redirectUri: 'http://localhost:8484/cb' }), defaultUri)).toBe('http://localhost:8484/cb');
    expect(effectiveCallbackUri(draftWith({ redirectUri: '  http://localhost:8484/cb  ' }), defaultUri)).toBe('http://localhost:8484/cb');
    expect(effectiveCallbackUri(draftWith({ redirectUri: '' }), defaultUri)).toBe(defaultUri);
    expect(effectiveCallbackUri(draftWith({ redirectUri: '   ' }), defaultUri)).toBe(defaultUri);
  });

  it('覆盖值非法（不会生效）退回默认值；合法但非规范形式按主进程归一', () => {
    // 解析失败 → 主进程 effectiveCallbackUri 同样退回默认地址，不展示永不生效的串
    expect(effectiveCallbackUri(draftWith({ redirectUri: 'https://example.com/cb' }), defaultUri)).toBe(defaultUri);
    expect(effectiveCallbackUri(draftWith({ redirectUri: 'http://example.com:48484/cb' }), defaultUri)).toBe(defaultUri);
    // 大写主机 + 前导零端口 + 无路径 → 归一为 http://localhost:8080/
    expect(effectiveCallbackUri(draftWith({ redirectUri: 'http://LOCALHOST:08080' }), defaultUri)).toBe('http://localhost:8080/');
  });
});

describe('splitOAuthMessage 与 TRACE_COLLAPSED_LINES', () => {
  it('无换行只有首行；有换行分首行与轨迹；空行剔除；空串给出空首行', () => {
    expect(splitOAuthMessage('单行错误')).toEqual({ headline: '单行错误', trace: [] });
    expect(splitOAuthMessage('结论\n轨迹一\n轨迹二')).toEqual({ headline: '结论', trace: ['轨迹一', '轨迹二'] });
    expect(splitOAuthMessage('结论\n\n轨迹一\n\n轨迹二\n')).toEqual({ headline: '结论', trace: ['轨迹一', '轨迹二'] });
    expect(splitOAuthMessage('')).toEqual({ headline: '', trace: [] });
  });

  it('CRLF：\\r\\n 换行与行尾 \\r 都剥掉，不产生空白「轨迹」', () => {
    expect(splitOAuthMessage('结论\r\n\r\n轨迹一\r\n')).toEqual({ headline: '结论', trace: ['轨迹一'] });
    expect(splitOAuthMessage('结论\r\n轨迹一\r\n轨迹二')).toEqual({ headline: '结论', trace: ['轨迹一', '轨迹二'] });
  });

  it('首行前有空行 / 纯空白行：headline 取第一个非空行，空行不进 trace', () => {
    expect(splitOAuthMessage('\n结论\n轨迹一')).toEqual({ headline: '结论', trace: ['轨迹一'] });
    expect(splitOAuthMessage('   \n\n结论\n轨迹一')).toEqual({ headline: '结论', trace: ['轨迹一'] });
  });

  it('只有换行 / 纯空白：headline 为空串、trace 为空数组', () => {
    expect(splitOAuthMessage('\r\n')).toEqual({ headline: '', trace: [] });
    expect(splitOAuthMessage('\n\n\n')).toEqual({ headline: '', trace: [] });
    expect(splitOAuthMessage('   \n  \n')).toEqual({ headline: '', trace: [] });
  });

  it('TRACE_COLLAPSED_LINES = 4（OAuthErrorBlock 默认露出的轨迹行数）', () => {
    expect(TRACE_COLLAPSED_LINES).toBe(4);
  });
});
