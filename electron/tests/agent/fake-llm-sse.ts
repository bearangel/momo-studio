// electron/tests/agent/fake-llm-sse.ts
//
// 真实 fork 用例的本地 LLM 夹具共用件：回一帧合法补全（OpenAI 兼容 SSE：纯文本
// + finish_reason=stop + [DONE]），帧形状同 runtime-history-toolcalls.test.ts。
import type { ServerResponse } from 'node:http';

/** 以一帧合法补全应答模型请求（回合正常收尾，子进程不打错误日志） */
export function writeOkCompletion(res: ServerResponse, content = 'ok'): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}
