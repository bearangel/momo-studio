// electron/src/main/mcp/http-client.ts
//
// 远程 MCP 客户端（streamable_http 传输，spec 2026-09-22 §4.2 决策 D6）。
// JSON-RPC 2.0 over HTTP POST——与 client.ts 的手写 stdio 客户端同风格、零新依赖。
// 表面对齐 McpClient：connect / isConnected / listTools / callTool / disconnect，
// host-manager.getOrStartMcp 按 transport 分流，进程池逻辑无需感知传输差异。
// SSE 流式响应解析（2026-09-23 context7 官方端点实测修，streamable-HTTP 合规）：
//   - Accept 双声明 application/json, text/event-stream——spec 允许服务器以两种
//     媒体类型回应，只声明 json 会被严格服务器 406 拒绝（context7 实测）
//   - 响应按 content-type 分流：application/json 走整体 json()（现行路径）；
//     text/event-stream 流式逐帧解析，取 id 匹配当前请求的 JSON-RPC 消息
//     （同一 SSE 流上可能夹杂服务器推送的通知与其他请求的响应，均跳过）
//   - initialize 响应 MAY 带 Mcp-Session-Id，客户端须在后续请求回显；
//     无状态服务器（context7）不发此头，则不带
//   - 会话失效就地重建（规范 Session Management §4，2026-12-09）：
//     带会话 id 的请求收到 404 → 重新 initialize → 同一请求体重发一次
//
// 与 McpClient 的返回值差异（P2 修复）：callTool 改为返回原始 McpToolResult
// （含 content+isError），由 host-manager.callMcpTool 统一提取 isError + 拼接文本。
// 旧实现直接返回拼接文本导致 typeof string 分支与 isError 静默丢失（缺陷 #3）
// ——两端 client 现统一返回 McpToolResult，提取层只在 host-manager 一处。

import { logger } from '../logger';
import type { McpServerConfig, McpToolInfo, McpToolResult } from './types';

/** 单请求超时——对齐 stdio 客户端 REQUEST_TIMEOUT_MS */
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * 远程 MCP 结构化 HTTP 失败（spec §9.3）。
 * 401/403 需要驱动 OAuth 重授权，字符串错误无法判别——status 与
 * WWW-Authenticate 原样带出，由 host-manager 翻译成 OAuthFailure。
 */
export class McpHttpError extends Error {
  constructor(
    readonly method: string,
    readonly status: number,
    readonly wwwAuthenticate: string | null,
  ) {
    super(`远程 MCP ${method} 失败：HTTP ${status}`);
    this.name = 'McpHttpError';
  }
}

/** JSON-RPC 响应消息的最小消费面（result / error 二选一） */
interface JsonRpcResponseShape {
  result?: unknown;
  error?: { message: string };
}

export class HttpMcpClient {
  private nextId = 1;
  private connected = false;
  /**
   * initialize 握手返回的服务器会话 id；无状态服务器不发（null = 后续请求不回显）。
   * null 的另一来源：会话重建握手前 reestablishSession 先行置空（R2）——恢复窗口里
   * 同样是 null，不代表服务器无状态。
   */
  private sessionId: string | null = null;
  /** 在途的会话重建握手（单飞登记）；null = 当前没有重建在进行 */
  private reestablishing: Promise<void> | null = null;

  constructor(private readonly config: McpServerConfig) {
    if (!config.url) throw new Error('远程 MCP 缺少 url');
  }

  get isConnected(): boolean {
    return this.connected;
  }

  /** 首次连接：完成握手并置 connected。对外行为与日志逐字不变。 */
  async connect(): Promise<void> {
    await this.handshake();
    this.connected = true;
    logger.info('远程 MCP 已连接', { name: this.config.name }); // 不打 url/headers（含 token）
  }

  /**
   * initialize 握手 + initialized 通知（两次 POST）——首次连接与会话重建共用。
   * 失败一律原样抛出；connected 的翻转只发生在 HTTP 层错误路径上（rpc / notify 的
   * !response.ok 分支置 disconnected）——fetch 拒绝 / 超时 / JSON-RPC error 不经过
   * 那里：首次连接时 connected 本就未置真，重建路径由 reestablishSession 的失败
   * 兜底置 false（R6）。重建场景下旧会话 id 已先行置空（见 reestablishSession），
   * initialize 不携带旧会话头（规范要求新 initialize 不带会话 id，也保证握手自己
   * 失败时不会递归恢复）。
   */
  private async handshake(): Promise<void> {
    // 走 rpc 而非 post：initialize 还要读响应头里的 Mcp-Session-Id。
    // 第三参 true：R4——握手自己的请求不等在途握手（initialize 本就先同步进入 rpc、
    // reestablishing 在其后才登记，等不到自己；true 防登记顺序调整）
    const { response, message } = await this.rpc(
      'initialize',
      {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'momo-studio', version: '2.1.0' },
      },
      true,
    );
    const session = response.headers.get('mcp-session-id');
    if (session) this.sessionId = session;
    if (message.error) throw new Error(`远程 MCP initialize 错误：${message.error.message}`);
    await this.notify('notifications/initialized', {});
  }

  /**
   * 会话失效就地重建（单飞）：先把旧会话 id 置空，并在同一段同步代码里登记
   * 在途握手——其它请求看不到「已置空、未登记」的中间态；并发调用共用同一
   * 次握手，完成（含失败）后清登记。
   */
  private reestablishSession(): Promise<void> {
    if (this.reestablishing !== null) return this.reestablishing;
    this.sessionId = null;
    this.reestablishing = this.handshake()
      .then(() => {
        // R8：恢复成功记一条 info——不带 url / headers（token 不进日志）
        logger.info('远程 MCP 会话已失效，已重建会话', { name: this.config.name });
      })
      .catch((err: unknown) => {
        // R6：握手失败的兜底——rpc 在 await this.send 处抛出（fetch 拒绝 / 超时）
        // 时不经过它自己的 connected = false；这里无论握手以哪种方式失败
        // （HTTP 非 2xx / fetch 拒绝或超时 / JSON-RPC error）都先置断开，再把
        // 同一个错误原样抛给等在这次握手上的所有请求
        this.connected = false;
        throw err;
      })
      .finally(() => {
        this.reestablishing = null;
      });
    return this.reestablishing;
  }

  async listTools(): Promise<McpToolInfo[]> {
    const res = (await this.post('tools/list', {})) as { tools?: McpToolInfo[] };
    return res.tools ?? [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    const res = (await this.post('tools/call', { name, arguments: args })) as McpToolResult;
    return {
      content: res.content ?? [],
      isError: res.isError === true,
    };
  }

  /** 无进程可杀——仅翻状态（进程池语义：下次调用重建） */
  async disconnect(): Promise<void> {
    this.connected = false;
  }

  /** 单次 JSON-RPC 请求（带 id）；error 响应抛错 */
  private async post(method: string, params: Record<string, unknown>): Promise<unknown> {
    const { message } = await this.rpc(method, params);
    if (message.error) throw new Error(`远程 MCP ${method} 错误：${message.error.message}`);
    return message.result;
  }

  /**
   * 发送带 id 的请求并读回响应消息；同时返回原始 Response（initialize 读会话头用）。
   * insideHandshake：握手自己的调用传 true，跳过开头的在途握手等待（见下方 R4 注释）。
   */
  private async rpc(
    method: string,
    params: Record<string, unknown>,
    insideHandshake = false,
  ): Promise<{ response: Response; message: JsonRpcResponseShape }> {
    // R4：握手进行期间到达的请求先等它完成再发——此时会话 id 已被置空，不带
    // 会话 id 发出去会被要求会话的服务器回 400，造成假失败
    if (!insideHandshake && this.reestablishing !== null) await this.reestablishing;
    const id = this.nextId++;
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    // 请求发出时携带的会话 id——区分「本请求的会话失效」与「并发恢复已换过会话」
    const sentWith = this.sessionId;
    let response = await this.send(body);
    // 会话失效就地重建（规范 Session Management 第 4 款）：带会话 id 的请求收到
    // 404，用同一个请求体重发一次——按规范语义，第一次被 404 拒在会话校验、未被处理。
    // 三种情形（R3）：会话 id 没被并发恢复换过 → 自己发起握手（单飞）；别人正在
    // 握手 → 等它换完（握手失败则在这里抛出同一个错误，R6）；已经换好 → 直接重发。
    // 不带会话 id 的请求（无状态服务器 / initialize 握手）收到 404 是真实的资源
    // 错误，走下方现行错误路径，不重试。
    if (response.status === 404 && sentWith !== null) {
      // R7：404 响应体用不上（第一次被拒在会话校验）——做出重试决定后立即取消、释放连接
      void response.body?.cancel().catch(() => undefined);
      let sessionRestored: boolean;
      if (this.sessionId === sentWith) {
        await this.reestablishSession(); // 没人换过会话 id——我来握手（单飞）
        sessionRestored = true;
      } else if (this.reestablishing !== null) {
        await this.reestablishing; // 别人正在握手——等它换完（失败则抛同一个错误）
        sessionRestored = true;
      } else {
        // 已经换好（握手成功后可能变为无状态、会话 id 为空）；若上一次握手失败，
        // connected 已被置 false——此时不能重发，让这个请求以它自己的 404 走下方错误路径
        sessionRestored = this.connected;
      }
      if (sessionRestored) response = await this.send(body);
    }
    if (!response.ok) {
      this.connected = false;
      throw new McpHttpError(method, response.status, response.headers.get('www-authenticate'));
    }
    const message = await this.readMessage(response, id, method);
    return { response, message };
  }

  /**
   * JSON-RPC notification（无 id，服务器禁止回应）。MCP streamable HTTP 规范：
   * 纯通知 POST 的合规响应是 202 无 body——只检查 response.ok（202/200 均可），
   * 绝不调用 response.json()（严格服务器回空 body 会让 json() 抛 SyntaxError）。
   */
  private async notify(method: string, params: Record<string, unknown>): Promise<void> {
    const response = await this.send(JSON.stringify({ jsonrpc: '2.0', method, params }));
    if (!response.ok) {
      this.connected = false;
      throw new McpHttpError(method, response.status, response.headers.get('www-authenticate'));
    }
  }

  /**
   * 响应体分流：按 content-type 决定解析方式（近似匹配——服务器常带 charset 后缀）。
   * text/event-stream → SSE 流式逐帧取 id 匹配消息；其余 → 现行整体 json() 路径。
   */
  private async readMessage(
    response: Response,
    id: number,
    method: string,
  ): Promise<JsonRpcResponseShape> {
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('text/event-stream')) {
      return (await response.json()) as JsonRpcResponseShape;
    }
    return this.readSseMessage(response, id, method);
  }

  /**
   * SSE 流解析（context7 实测形态：`event: message\ndata: {...}\n\n`）：
   * 逐行读 body，data: 行累积进当前帧，空行即帧结束；帧 data 解析为 JSON-RPC
   * 消息后与当前请求 id 对比——命中即为响应（result/error），读到后 cancel
   * 释放连接。event:/id:/retry:/`:` 注释行、非 JSON data 行、id 不匹配的消息
   * （服务器推送的通知 / 其他请求的响应）一律跳过；流结束仍无匹配 → 抛错。
   */
  private async readSseMessage(
    response: Response,
    id: number,
    method: string,
  ): Promise<JsonRpcResponseShape> {
    if (!response.body) {
      throw new Error(`远程 MCP ${method} 响应流提前结束`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = ''; // 尾部未读完的半行（跨 chunk 拼接）
    let dataLines: string[] = []; // 当前帧累积的 data 行（帧内多行以 \n 连接）

    /** 帧结束：把累积 data 解析为 JSON-RPC 消息并对 id；不匹配 / 非 JSON 回 null */
    const takeFrame = (): JsonRpcResponseShape | null => {
      const data = dataLines.join('\n');
      dataLines = [];
      if (!data) return null;
      try {
        const msg = JSON.parse(data) as JsonRpcResponseShape & { id?: unknown };
        return msg.id === id ? msg : null;
      } catch {
        return null;
      }
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }); // stream:true 处理跨 chunk 多字节 UTF-8
        let newlineAt = buffer.indexOf('\n');
        while (newlineAt !== -1) {
          const line = buffer.slice(0, newlineAt).replace(/\r$/, ''); // 兼容 CRLF
          buffer = buffer.slice(newlineAt + 1);
          if (line === '') {
            const hit = takeFrame();
            if (hit) return hit;
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).replace(/^ /, '')); // SSE 规范：冒号后至多去一个前导空格
          }
          newlineAt = buffer.indexOf('\n');
        }
      }
      // 流关闭：冲刷残留（服务端可能未以空行收尾）+ 解码器尾部字节
      buffer += decoder.decode();
      if (buffer.startsWith('data:')) {
        dataLines.push(buffer.slice(5).replace(/^ /, '').replace(/\r$/, ''));
      }
      const hit = takeFrame();
      if (hit) return hit;
      throw new Error(`远程 MCP ${method} 响应流提前结束`);
    } finally {
      // 命中提前 return / 抛错路径都要释放连接（流已自然结束时 cancel 为 no-op）
      void reader.cancel().catch(() => undefined);
    }
  }

  /** 共用 POST 管道：统一 headers + 30s 超时，返回原始响应 */
  private async send(body: string): Promise<Response> {
    return fetch(this.config.url!, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // streamable HTTP：服务器 MAY 以 json 或 SSE 回应，Accept 必须双声明
        Accept: 'application/json, text/event-stream',
        ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
        ...this.config.headers,
      },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }
}
