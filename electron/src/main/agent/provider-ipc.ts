// electron/src/main/agent/provider-ipc.ts
//
// provider:* IPC handler 注册。testConnection 发最小 OpenAI 兼容 chat completion
// 验证 baseUrl+apiKey+model 连通（沿用 v1.0 baseUrl 不拼 /v1 的策略）。

import { ipcMain } from 'electron';
import { logger } from '../logger';
import {
  listProviders, getProvider, createProvider, updateProvider,
  deleteProvider, setDefaultProvider, getProviderApiKey,
  fetchRemoteModels, listProviderModels, upsertProviderModel,
  setProviderModelEnabled, removeProviderModel, setProviderModelWindow,
  setProviderModelThinking, setProviderModelVision, setProviderModelKind,
  markProviderVerified,
  probeModels,
} from './provider-crud';
import { listProviderPresets, type ModelKind } from '../llm/provider-presets';
// 本机回环域名（允许 http，如本地 Ollama）；非本机必须 https 防 MITM/凭据外泄
import { isLoopbackHost } from '../util/url-guard';

interface TestConnectionInput {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 存量供应商验证（配置卡「检查连接」）：成功时回写 last_verified_at */
  providerId?: string;
}
interface TestConnectionResult { ok: boolean; error?: string; warning?: string; }

/** 发最小 chat completion 请求验证连通性（不落库） */
export async function testProviderConnection(input: TestConnectionInput): Promise<TestConnectionResult> {
  // P3 Task 2：model 缺省（空/纯空白）→ 立即返回结构化错误，避免向远端发 model='' 的探测请求
  // 拿到 400/422 也只能让对端报错文案穿透；此处直接在源头拦掉，与 Renderer 端 ProviderDialog
  // 删「'gpt-3.5-turbo' 硬编码兜底」配套——配置卡 model='' 也能拿到友好提示。
  if (!input.model?.trim()) {
    return { ok: false, error: '请先填写模型名或在模型服务页拉取模型列表' };
  }
  // scheme 校验：仅 http(s)；协议白名单外（ftp/file 等）仍拒绝。
  // 2026-11-10 放宽：非回环 http 不再强制 https（内网 oneapi/本地中转常见纯 http），
  // 安全面改为返回非阻断 warning，由用户自行判断网络环境可信度。
  let parsed: URL;
  try {
    parsed = new URL(input.baseUrl);
  } catch {
    return { ok: false, error: 'baseUrl 格式无效' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: '仅支持 http/https 协议' };
  }
  const insecureHttp = parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname);
  const warning = insecureHttp ? '非加密 http 连接：API 密钥与数据将明文传输，请确认网络环境可信' : undefined;
  try {
    const base = input.baseUrl.replace(/\/$/, '');
    const resp = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${input.apiKey}` },
      body: JSON.stringify({ model: input.model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }),
    });
    // 不回传远端响应体（消除 SSRF 读出通道），仅回状态码
    if (!resp.ok) {
      return { ok: false, error: `HTTP ${resp.status}`, warning };
    }
    // D7（走查 2026-10-12）：存量供应商验证成功 → 记录时刻（UI「未验证」徽标消除）
    if (input.providerId) {
      try {
        markProviderVerified(input.providerId);
      } catch (err) {
        logger.warn('验证时刻回写失败（不影响验证结果）', {
          providerId: input.providerId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { ok: true, warning };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), warning };
  }
}

/** 注册 provider:* handlers。重复注册被 Electron 拒绝，仅调用一次。 */
export function registerProviderHandlers(): void {
  ipcMain.handle('provider:list', () => listProviders());

  ipcMain.handle('provider:get', (_e, id: string) => getProvider(id));

  ipcMain.handle('provider:create', (_e, input: Parameters<typeof createProvider>[0]) =>
    createProvider(input),
  );

  ipcMain.handle('provider:update', async (_e, input: Parameters<typeof updateProvider>[0]) => {
    const updated = await updateProvider(input);
    // 写成功才重配置（供应商已写入）；全部在线成员池内重配置后台进行，不阻塞 IPC
    //（触发源补全，2026-12-02 设计附录 A——供应商 key / baseUrl 编辑此前只靠冷启动
    // 生效）。动态 import：本模块的求值期模块图不牵 agent 运行时全链
    //（testConnection 单测不 mock electron 也能安全 import 本模块）
    void import('./runtime-registry')
      .then(({ reconfigureAllRunningMembers }) => reconfigureAllRunningMembers())
      .then((failed) => {
        if (failed.length === 0) return;
        logger.warn('供应商更新后的重配置部分失败（供应商已写入，下一轮可能仍是旧配置）', {
          id: input.id,
          failedScopeCount: failed.length,
          failedScopes: failed.slice(0, 3),
        });
      })
      .catch((err) =>
        logger.warn('供应商更新后的重配置失败（供应商已写入）', {
          id: input.id,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    return updated;
  });

  ipcMain.handle('provider:delete', async (_e, id: string) => {
    await deleteProvider(id);
    return { ok: true };
  });

  ipcMain.handle('provider:setDefault', (_e, id: string) => {
    setDefaultProvider(id);
    return { ok: true };
  });

  // 测试连通：用指定 baseUrl+apiKey+model 发最小请求（不读 DB，供"添加供应商"对话框实时验证）
  ipcMain.handle('provider:testConnection', (_e, input: TestConnectionInput) =>
    testProviderConnection(input),
  );

  // 供 agent 创建表单填充用：按 id 取 apiKey（不随 list 返回）
  ipcMain.handle('provider:getApiKey', async (_e, id: string) => getProviderApiKey(id));

  // ─── 模型列表管理（Task 6）────────────────────────────────────────────────
  // fetchModels 失败（网络/401/形状不符/ghost）直接抛错 → IPC error 传给 renderer

  ipcMain.handle('provider:fetchModels', (_e, id: string) => fetchRemoteModels(id));

  // 未落库先拉模型列表（引导表单帮填，spec 2026-11-13 §3.2）——零副作用，key 不落 keychain
  ipcMain.handle(
    'provider:probeModels',
    (_e, input: { baseUrl: string; apiKey: string; platform: 'openai' | 'anthropic' }) =>
      probeModels(input),
  );

  ipcMain.handle('provider:listModels', (_e, id: string) => listProviderModels(id));

  // 拉取标注 hint（kind 能力位 spec §5.3 / §6.2）：无 hint 保持既有两参调用形态；
  // 带 hint 时 kind 透传第五参、vision 透传第四参（三态）——新行落值、既有行零写的
  // 判定在 crud 层。vision=null / 缺省视同「未决定」（undefined → INSERT 落 NULL 走预设）。
  ipcMain.handle(
    'provider:addModel',
    (_e, id: string, modelId: string, hint?: { kind?: ModelKind | null; vision?: boolean | null }) => {
      if (hint === undefined) {
        upsertProviderModel(id, modelId);
        return;
      }
      const vision = hint.vision === true ? true : hint.vision === false ? false : undefined;
      upsertProviderModel(id, modelId, undefined, vision, hint);
    },
  );

  ipcMain.handle('provider:setModelEnabled', (_e, id: string, modelId: string, enabled: boolean) => {
    setProviderModelEnabled(id, modelId, enabled);
  });

  // 上下文窗口手动覆盖（压缩重构 Task 1）：非法值由 setProviderModelWindow 源头拒绝 → IPC error
  ipcMain.handle('provider:setModelWindow', (_e, id: string, modelId: string, contextWindow: number | null) => {
    setProviderModelWindow(id, modelId, contextWindow);
  });

  ipcMain.handle('provider:removeModel', (_e, id: string, modelId: string) => {
    removeProviderModel(id, modelId);
  });

  // ─── 供应商预设（spec 2026-09-09-provider-presets §6）───────────────────────

  // 预设目录（只读静态数据，无密钥）
  ipcMain.handle('provider:listPresets', () => listProviderPresets());

  // 模型级思维配置默认；非法形状由 setProviderModelThinking 源头拒绝 → IPC error
  ipcMain.handle(
    'provider:setModelThinking',
    (_e, id: string, modelId: string, config: Parameters<typeof setProviderModelThinking>[2]) => {
      setProviderModelThinking(id, modelId, config);
    },
  );

  // 视觉输入能力位（用户覆盖，spec 2026-09-26-image-input-multimodal §3.3）
  ipcMain.handle(
    'provider:setModelVision',
    (_e, id: string, modelId: string, vision: boolean) => {
      setProviderModelVision(id, modelId, vision);
    },
  );

  // 用途类别三态覆盖（kind 能力位 spec §5.3）：坏值由 setProviderModelKind 源头拒绝 → IPC error
  ipcMain.handle(
    'provider:setModelKind',
    (_e, id: string, modelId: string, kind: Parameters<typeof setProviderModelKind>[2]) => {
      setProviderModelKind(id, modelId, kind);
    },
  );

  logger.info('Provider IPC handlers 已注册');
}
