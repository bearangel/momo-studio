// renderer/src/lib/ipc-error.ts
//
// IPC rejection 文案归一：Electron 会把 ipcMain.handle 的 throw 包成
// `Error invoking remote method '<channel>': <err.name>: <原始消息>` 再 reject 到
// renderer——直接拼进 alert 会形成多层前缀（真机 D1）。
// 2026-10-12 D11：归一收敛到 ipc client 代理层（调用方拿到的 rejection 已剥
// 前缀）；ipcErrorMessage 保留给存量消费点与显式取文案场景。
//
// 分层职责（2026-12-02 校准，对应 electron/src/main/util/user-facing-error.ts）：
//   - 主进程：剥自定义错误类的 `…Error: ` / `…Exception: ` 前缀，抛 name='Error' 的
//     普通 Error——Electron 序列化时不再生成 `<Name>: ` 段；其对包装前缀的剥离只是
//     字符串化复用场景的兜底。
//   - renderer（本文件）：剥 Electron 在 invoke 侧追加的包装前缀（主进程不可见），
//     再剥 `…Error: ` / `…Failure: ` 系类名前缀——主进程兜底漏网的路径、以及第三方
//     直接 throw 自定义错误类的场景（2026-12-02 验收 D1：`OAuthFailure: `）。
// 两侧各剥自身可见的形态，是两条独立正则，不是同一份实现。
/** 通道名允许字母数字与 : - _ .（惰性匹配，不吞正文） */
const IPC_WRAPPER_RE = /^Error invoking remote method '[\w:.-]+': (?:Error: )?/;

/**
 * 自定义错误类的类名前缀（2026-12-02 验收 D1）：主进程抛 `OAuthFailure` 这类
 * 自定义 Error 子类时，Electron 的包装层只认 `Error:`，文案会残留
 * `OAuthFailure: <正文>`。这里连同裸 `Error: ` 一并剥掉——只认以 Error /
 * Failure 结尾的标识符，`Timeout: 5000ms` 这类非类名前缀不剥。
 */
const CLASS_PREFIX_RE = /^(?:[A-Za-z_$][\w$]*(?:Error|Failure)|Error): /;

/** 双层剥离：先 IPC 包装，再类名前缀（顺序固定——包装里的类名前缀在剥完包装后露头） */
function stripErrorPrefixes(raw: string): string {
  return raw.replace(IPC_WRAPPER_RE, '').replace(CLASS_PREFIX_RE, '');
}

/** 剥完为空时回退原文：只由前缀组成的消息（如 `Error: `）剥净后是空串，
 *  显示成空白比留着前缀更糟——宁可让用户看到原始形态 */
function stripOrKeepRaw(raw: string): string {
  const stripped = stripErrorPrefixes(raw);
  return stripped === '' ? raw : stripped;
}

/** unknown rejection → 干净 message：剥 Electron IPC 包装，非 Error 走 String() */
export function ipcErrorMessage(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  return stripOrKeepRaw(raw);
}

/**
 * 归一 Error（D11）：ipc client 代理层在每个方法 rejection / 同步 throw 上调用。
 * 命中 IPC 包装前缀时原地改写 message（保留原始 Error 身份与调用栈）后原样
 * 返回；非 Error 的 rejection 值原样返回（不吞不包——消费方语义不变）。
 */
export function normalizeIpcError(e: unknown): unknown {
  if (e instanceof Error) {
    const cleaned = stripOrKeepRaw(e.message);
    if (cleaned !== e.message) e.message = cleaned;
  }
  return e;
}
