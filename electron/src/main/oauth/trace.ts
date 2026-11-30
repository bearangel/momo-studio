// electron/src/main/oauth/trace.ts
//
// OAuth 授权发现的诊断轨迹（spec 2026-11-30 §8.7）：每一步追加一条 OAuthTraceEntry，
// 失败时经 failWithTrace 把轨迹拼进 OAuthFailure 的 message（多行）与 detail（单行），
// 供界面诊断文案与用户回报给管理员使用。纯函数层，只依赖 types。
import { OAuthFailure } from './types';
import type { OAuthErrorCode, OAuthTrace } from './types';

/**
 * 把轨迹拼成可读文本：每条 `「<step>：<url> → <result>」`，没有 url 时省略中段。
 * separator 用于拼接多条（默认换行；诊断单行用 ' | '）。
 */
export function formatTrace(trace: OAuthTrace, separator = '\n'): string {
  return trace
    .map((entry) =>
      entry.url !== undefined && entry.url !== ''
        ? `「${entry.step}：${entry.url} → ${entry.result}」`
        : `「${entry.step} → ${entry.result}」`,
    )
    .join(separator);
}

/**
 * 带轨迹的失败：message = 首行 + 换行 + 轨迹（trace 为空时只有首行）；
 * detail = 轨迹单行版（空 trace 时 undefined）。
 */
export function failWithTrace(
  code: OAuthErrorCode,
  headline: string,
  trace: OAuthTrace,
): OAuthFailure {
  const singleLine = formatTrace(trace, ' | ');
  return new OAuthFailure(
    code,
    trace.length > 0 ? `${headline}\n${formatTrace(trace)}` : headline,
    undefined,
    singleLine === '' ? undefined : singleLine,
  );
}

/**
 * 端点地址可能带查询串令牌（如 `?token=…`）：进轨迹前剥掉 `search` 与 `hash`，
 * 本仓约定日志不打带令牌的 url。解析失败原样返回（轨迹不因脱敏丢条目）。
 */
export function stripQuery(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return url;
  }
}
