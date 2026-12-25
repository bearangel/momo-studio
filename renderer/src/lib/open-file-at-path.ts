// renderer/src/lib/open-file-at-path.ts
//
// 统一打开入口（设计 2026-12-25 文件模块优化 §5.5）。
// 文件树、搜索、消息气泡文件 chip 都经这里打开文件：
//   1. ipc.file.readForEditor(workspaceId, filePath) 读（主进程判 text / binary / tooLarge / image）
//   2. text + markdown / html / svg → 预览 tab（默认预览，可切源码）；
//      text + 其它 → 源码 tab（现状）；image → 图片预览 tab（content 空串）
//   3. binary / tooLarge → 仅当目标空间是当前分片时写占位卡（showFileNotice），
//      否则不写当前分片，只把结果返回给调用方自行降级
//   4. readForEditor 抛错 → { kind: 'failed', message }（不向上抛）
// 消费者：ViewSidebar.handleSelectFile（failed → alert）、MessageBubble.openInEditor
// （failed / 跨空间 binary、tooLarge → markFailed 置灰）。
import { ipc } from '../ipc/client';
import type { EditorFileContent } from '../ipc/types';
import { useEditorStore } from '../stores/editor.store';
import { previewKindOf } from './preview-kind';

/** 打开结果：打开成功 / 占位（未建 tab）/ 失败（含原文消息） */
export type OpenFileResult =
  | { kind: 'opened' }
  | { kind: 'binary'; filePath: string }
  | { kind: 'tooLarge'; filePath: string; size: number }
  | { kind: 'failed'; message: string };

/** 统一打开入口：按 readForEditor 返回分派到编辑器 store */
export async function openFileAtPath(input: {
  workspaceId: string;
  filePath: string;
}): Promise<OpenFileResult> {
  const { workspaceId, filePath } = input;
  let result: EditorFileContent;
  try {
    result = await ipc.file.readForEditor(workspaceId, filePath);
  } catch (err) {
    return { kind: 'failed', message: err instanceof Error ? err.message : String(err) };
  }

  const editor = useEditorStore.getState();
  if (result.kind === 'text') {
    const previewKind = previewKindOf(filePath);
    if (previewKind === 'markdown' || previewKind === 'html' || previewKind === 'svg') {
      // store 不补默认 view（控制器裁定）：可预览文本显式传 view: 'preview'
      editor.openFile(filePath, result.content, workspaceId, { previewKind, view: 'preview' });
    } else {
      editor.openFile(filePath, result.content, workspaceId);
    }
    return { kind: 'opened' };
  }
  if (result.kind === 'image') {
    editor.openFile(filePath, '', workspaceId, { previewKind: 'image' });
    return { kind: 'opened' };
  }
  if (result.kind === 'binary') {
    if (editor.currentWorkspaceId === workspaceId) {
      editor.showFileNotice({ kind: 'binary', filePath });
    }
    return { kind: 'binary', filePath };
  }
  // tooLarge：跨空间不写当前分片，只返回结果（带 size）
  if (editor.currentWorkspaceId === workspaceId) {
    editor.showFileNotice({ kind: 'tooLarge', filePath, size: result.size });
  }
  return { kind: 'tooLarge', filePath, size: result.size };
}
