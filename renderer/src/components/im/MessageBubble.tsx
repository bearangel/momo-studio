// renderer/src/components/im/MessageBubble.tsx
//
// 单条消息渲染入口。根据 eventType 分发：
//   - io.momo-studio.dispatch   → DispatchCard（紫色，走 MessageFrame）
//   - io.momo-studio.task_reply → TaskReplyCard（状态色，走 MessageFrame）
//   - io.momo-studio.compact    → CompactNotice（居中系统通知，不归属对话角色）
//   - m.room.message（含活跃 stream 或已完成带富信息） → AgentStreamBubble
//   - 其余 → 普通气泡（走 MessageFrame，自己蓝/他人灰）
//
// v2.0 A 子系统重写：
//   - 按 message.id 查 stream.store.get()，streaming 时渲染 AgentStreamBubble
//   - 已完成（done/failed/aborted）但带富信息（thinking/工具调用/dispatches）时
//     也走 AgentStreamBubble——从 message_events 聚合重建，重启后一致
//
// v2.1 渲染收敛：
//   - 消息体经 MarkdownBody 统一渲染（v2.1 收敛），SafeAnchor/CodeBlock/表格滚动容器全调用点一致
//
// v2.1 会话渲染优化：
//   - 删除本地 SafeAnchor 副本，正文经 MarkdownBody 统一入口（S2 链接拦截一致）
//   - 静态气泡补时间戳；agent 回复（非自己）hover 气泡显示复制按钮
//
// v2.11 Task 11：
//   - owner 消息 body 上方渲染输入上下文 chip 行：技能 chip 纯展示、文件 chip
//     点击经统一打开入口 openFileAtPath 打开（文本源码 / md·html·svg 预览 /
//     图片预览 tab）；读取失败或跨空间占位降级 disabled（2026-12-25 §5.12）
//
// 2026-09-26 多模态 Task 10（spec §10/§11）：
//   - context_json.images 缩略图行：经 ipc.asset.readDataUrl 读 data URL，
//     纯展示无点击；读取失败 / img 解码失败 → ImageOff「图片不可用」占位
import { useEffect, useState } from 'react';
import { Zap, FileText, Folder, ImageOff, MessagesSquare } from 'lucide-react';
import type {
  ImMessage,
  SkillContextItem,
  FileContextItem,
  FolderContextItem,
  ImageContextItem,
  SessionContextItem,
} from '../../ipc/types';
import { useStreamStore } from '../../stores/stream.store';
import { useEditorStore } from '../../stores/editor.store';
import { useFileStore } from '../../stores/file.store';
import { useUiStore } from '../../stores/ui.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { parseMessageContext } from '../../lib/message-context';
import { openFileAtPath } from '../../lib/open-file-at-path';
import { loadAssetDataUrl } from '../../lib/asset-data-url';
import { isSystemSender } from '../../lib/sender';
import { cn } from '../../lib/cn';
import { DispatchCard } from './DispatchCard';
import { TaskReplyCard } from './TaskReplyCard';
import { CompactNotice } from './CompactNotice';
import { SystemEventCard } from './SystemEventCard';
// P3 S3：delegation_milestone kind='steered' → 蓝调卡（其余 system 行不变）
import { SteeredMilestoneCard, parseSteeredSummary } from './SteeredMilestoneCard';
import { MessageFrame } from './MessageFrame';
import { AgentStreamBubble } from './AgentStreamBubble';
import { MarkdownBody } from './MarkdownBody';
import { CopyButton } from '../ui/CopyButton';

// 信任边界：parseMessageContext 只校验 skills/files 是数组，不校验项内字段
// （Task 1 已知 Minor）。chip 渲染处过滤缺字段项——s.name 直接渲染、
// f.path.split('/') 对 undefined 都会抛 TypeError，损坏 contextJson 不能崩气泡。
function isRenderableSkill(s: SkillContextItem): boolean {
  return typeof s?.slug === 'string' && typeof s?.name === 'string';
}

function isRenderableFile(f: FileContextItem): boolean {
  return typeof f?.path === 'string' && f.path.length > 0;
}

// 2026-12-13 文件夹引用 Task 10：文件夹芯片渲染守卫（信任边界守恒）
function isRenderableFolder(f: FolderContextItem): boolean {
  if (typeof f?.path !== 'string') return false;
  const normalized = f.path.trim().replace(/\/+$/, '');
  return normalized !== '' && normalized !== '.';
}

/** 文件夹芯片短标签：展示相对路径末段名 + '/'，完整路径保留在 title / aria-label */
function folderChipLabel(rawPath: string): string {
  const normalized = rawPath.trim().replace(/\/+$/, '');
  const last = normalized.split('/').pop() ?? normalized;
  return `${last}/`;
}

function isRenderableImage(i: ImageContextItem): boolean {
  return typeof i?.path === 'string' && i.path.length > 0;
}

// 2026-09-30 跨会话引用 Task 10：会话引用 chip 渲染守卫。
// shapeValidSessions 已校验 sessionId/title 均为 string，但本组件独立 filter
// 一遍——防御未来 message-context.ts 放宽形状而本组件先假设（信任边界守恒）。
function isRenderableSession(s: SessionContextItem): boolean {
  return typeof s?.sessionId === 'string' && s.sessionId !== '' && typeof s?.title === 'string';
}

/**
 * 单张 context 图片缩略图（spec §10：max-w-60 圆角、纯展示无点击）。
 * data URL 经 loadAssetDataUrl 取（模块级缓存防 stream 重渲染请求风暴）；
 * workspaceId 缺失（异常数据）/ IPC 失败 / img onerror → ImageOff「图片不可用」。
 */
function ContextImageThumb({ workspaceId, image }: { workspaceId: string | null; image: ImageContextItem }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (workspaceId === null) {
      setFailed(true);
      return;
    }
    let alive = true;
    loadAssetDataUrl(workspaceId, image.path)
      .then((url) => {
        if (alive) setSrc(url);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [workspaceId, image.path]);

  if (failed || src === null) {
    if (failed) {
      return (
        <span
          className="inline-flex items-center gap-1 rounded bg-surface-active px-2 py-0.5 text-xs text-secondary"
          data-testid="image-fallback"
        >
          <ImageOff size={11} strokeWidth={1.75} aria-hidden />
          图片不可用
        </span>
      );
    }
    // 载入中占位（避免 img 弹出时布局跳动）：按 context 自带 w/h 撑出同比例骨架
    return (
      <div
        className="w-24 animate-pulse rounded-lg border border-subtle bg-surface-active"
        style={{ aspectRatio: `${image.w} / ${image.h}` }}
      />
    );
  }

  return (
    <img
      src={src}
      alt={image.path}
      title={image.path}
      onError={() => setFailed(true)}
      className="max-w-60 rounded-lg border border-subtle"
    />
  );
}

interface Props {
  message: ImMessage;
  isSelf: boolean;
  /** bot 的配置名称（如有），优先于 shortName 展示 */
  senderName?: string;
  /** open 周期内发出的用户消息（C3 T3）——气泡内带「已送达队长 · 周期进行中」小标记 */
  cycleDelivered?: boolean;
  /** 紧凑形态（运行面板链卡展开体）：无头像/身份行、12px、无气泡底色——见 MessageFrame */
  compact?: boolean;
}

// v2.1 dispatch 回执（spec §5.3，2026-10-13 P0-A）：
//   - sender='system' 行经 MessageBubble 首行分支渲染 SystemEventCard（居中窄卡）
//   - 分支置于 stream 查询之前——系统行不进流式路径；因早于 useStreamStore/
//     useState 返回，路由体拆入 MessageBubbleBody（react-hooks/rules-of-hooks
//     禁止 early return 后调 hook；拆分后 system 行连 stream store 订阅都不发生）
export function MessageBubble({ message, isSelf, senderName, cycleDelivered, compact }: Props) {
  if (isSystemSender(message.sender)) {
    // P3 S3：steered 里程碑先于通用系统卡（蓝调专属形态，CONTRACT #17）
    if (parseSteeredSummary(message) !== null) return <SteeredMilestoneCard message={message} />;
    return <SystemEventCard message={message} />; // spec §5.3
  }
  return (
    <MessageBubbleBody
      message={message}
      isSelf={isSelf}
      senderName={senderName}
      cycleDelivered={cycleDelivered}
      compact={compact}
    />
  );
}

function MessageBubbleBody({ message, isSelf, senderName, cycleDelivered, compact }: Props) {
  // A 子系统：按 message.id 查 stream。streaming 或已完成带富信息时用 AgentStreamBubble
  // 渲染（thinking/工具调用/dispatches 从 message_events 聚合），否则渲染静态消息。
  const stream = useStreamStore((s) => s.streams.get(message.id));
  // 文件夹芯片需核对是否属于当前激活工作空间（跨空间直接置禁用，防止跳转污染当前文件树）
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  // v2.11 Task 11：文件 chip 读取失败降级记录（失败一次即置 disabled，不崩不弹窗）
  const [failedPaths, setFailedPaths] = useState<string[]>([]);
  // 2026-12-13 Task 10：文件夹 chip 定位失败降级记录（目录已删 / 不可访问 → 置 disabled 不切视图）
  const [failedFolderPaths, setFailedFolderPaths] = useState<string[]>([]);

  /** 文件 chip 点击：经统一打开入口打开（图片 / md / html / svg 预览、普通文本源码）；
   *  失败或跨空间占位（helper 未写当前分片）记入 failedPaths 置 disabled */
  async function openInEditor(filePath: string): Promise<void> {
    // owner 消息落库必带 workspaceId（sendUserMessage 写入 session.workspaceId）；
    // 缺失属异常数据——直接走失败降级，不发必然失败的 IPC
    if (message.workspaceId === null) {
      markFailed(filePath);
      return;
    }
    // workspaceId 取自消息：消息可能属于非活跃空间，tab 落入该空间分片，
    // 不污染当前空间的 tabs（保存时按当前空间解析相对路径 → 写错文件）
    const r = await openFileAtPath({ workspaceId: message.workspaceId, filePath });
    if (r.kind === 'failed') {
      markFailed(filePath);
      return;
    }
    if (
      (r.kind === 'binary' || r.kind === 'tooLarge') &&
      useEditorStore.getState().currentWorkspaceId !== message.workspaceId
    ) {
      // 跨工作空间：helper 未写当前分片（占位卡不会出现），置灰降级
      markFailed(filePath);
    }
  }

  function markFailed(filePath: string): void {
    setFailedPaths((prev) => (prev.includes(filePath) ? prev : [...prev, filePath]));
  }

  function markFolderFailed(folderPath: string): void {
    setFailedFolderPaths((prev) => (prev.includes(folderPath) ? prev : [...prev, folderPath]));
  }

  /** 文件夹 chip 点击：校验同工作空间后调 revealDir 展开定位，成功再切 files 视图；失败置 disabled 不切视图 */
  async function openFolderInTree(folderPath: string): Promise<void> {
    const wsId = message.workspaceId;
    if (wsId === null) {
      markFolderFailed(folderPath);
      return;
    }
    // 跨工作空间瞬时竞态直接返回，不记入 failedFolderPaths——切回原空间后芯片保持可点
    if (useWorkspaceStore.getState().activeWorkspaceId !== wsId) {
      return;
    }
    try {
      await useFileStore.getState().revealDir(wsId, folderPath);
      // 异步返回后再次核对激活工作空间未切走，避免切到别的空间的文件树
      if (useWorkspaceStore.getState().activeWorkspaceId === wsId) {
        useUiStore.getState().setActiveView('files');
      }
    } catch {
      markFolderFailed(folderPath);
    }
  }

  // v2.11 Task 11：owner 消息的输入上下文 chips。agent 消息不渲染（上下文只随
  // 用户输入产生）；解析失败 / 项全非法 / 均空数组 → 无 chip 行。
  const ctx = message.sender === 'owner' ? parseMessageContext(message.contextJson) : null;
  const ctxSkills = ctx?.skills.filter(isRenderableSkill) ?? [];
  const ctxFolders = ctx?.folders?.filter(isRenderableFolder) ?? [];
  const ctxFiles = ctx?.files.filter(isRenderableFile) ?? [];
  // images 已由 parseMessageContext 做过整体形状校验（元素均含 path/w/h），此处只滤 path
  const ctxImages = ctx?.images?.filter(isRenderableImage) ?? [];
  // 2026-09-30 Task 10：会话引用 chip（指针级；agent 端用 read_session 按需读取完整内容）
  const ctxSessions = ctx?.sessions?.filter(isRenderableSession) ?? [];
  const isFolderCrossWorkspace =
    message.workspaceId === null || activeWorkspaceId !== message.workspaceId;
  const hasContextChips =
    ctxSkills.length > 0 || ctxFolders.length > 0 || ctxFiles.length > 0 || ctxSessions.length > 0;

  if (message.eventType === 'io.momo-studio.dispatch') {
    return <DispatchCard message={message} isSelf={isSelf} senderName={senderName} />;
  }
  if (message.eventType === 'io.momo-studio.task_reply') {
    return <TaskReplyCard message={message} isSelf={isSelf} senderName={senderName} />;
  }
  if (message.eventType === 'io.momo-studio.compact') {
    return <CompactNotice message={message} />;
  }

  // 流式中 OR 已完成但带富信息 OR 失败带错误文本：用 AgentStreamBubble 渲染——
  // 否则错误（含失败的具体原因）会被静态气泡吞掉不可见（2.0.0 主机验收 P0-3）。
  // hasThinkingPlaceholder：远端镜像思考占位段不写 thinking 平铺字段——done 后靠
  // 它认出占位回合，仍走流渲染（占位段不因终态被静态正文吞掉，修复波）
  // owner 行恒走静态气泡（2026-12-27 验收缺陷 D3 的第二道）：用户输入的正文在 message.body
  // 上，从不产生思考 / 工具 / 派发——即使 stream store 里有流（本不该有：主进程出口已不推
  // direct_body），也不能让一个聚合器无分支的事件把这些行渲染成空气泡 +「处理中」
  if (
    stream &&
    message.sender !== 'owner' &&
    (stream.status === 'streaming' ||
      stream.status === 'failed' ||
      stream.error !== undefined ||
      stream.thinking.length > 0 ||
      stream.toolCalls.length > 0 ||
      stream.dispatches.length > 0 ||
      stream.hasThinkingPlaceholder === true)
  ) {
    return <AgentStreamBubble stream={stream} message={message} senderName={senderName} compact={compact} />;
  }

  // 静态气泡（普通文本消息，或已完成但无富信息的 agent 回复）
  return (
    <MessageFrame
      sender={message.sender}
      isSelf={isSelf}
      senderName={senderName}
      bubbleClassName={cn(
        'relative group',
        isSelf ? 'bg-accent-500 text-inverse' : 'bg-surface-2 text-primary',
      )}
      timestamp={message.createdAt}
      compact={compact}
    >
      {ctxImages.length > 0 && (
        <div className="mb-1.5 flex flex-wrap gap-1.5" data-testid="message-context-images">
          {ctxImages.map((image) => (
            <ContextImageThumb key={`img-${image.path}`} workspaceId={message.workspaceId} image={image} />
          ))}
        </div>
      )}
      {hasContextChips && (
        <div className="mb-1.5 flex flex-wrap gap-1" data-testid="message-context-chips">
          {ctxSkills.map((s) => (
            <span
              key={`skill-${s.slug}`}
              className="inline-flex items-center gap-1 rounded bg-surface-active px-2 py-0.5 text-xs text-accent-600 dark:text-accent-300"
            >
              <Zap size={11} strokeWidth={1.75} aria-hidden />
              {s.name}
            </span>
          ))}
          {ctxFolders.map((f) => (
            <button
              key={`folder-${f.path}`}
              type="button"
              aria-label={f.path}
              title={f.path}
              disabled={isFolderCrossWorkspace || failedFolderPaths.includes(f.path)}
              onClick={() => void openFolderInTree(f.path)}
              className="inline-flex items-center gap-1 rounded bg-surface-active px-2 py-0.5 text-xs text-secondary hover:bg-surface-3 disabled:cursor-not-allowed disabled:opacity-50 max-w-[240px]"
            >
              <Folder size={11} strokeWidth={1.75} aria-hidden className="shrink-0 text-icon-folder" />
              <span className="truncate">{folderChipLabel(f.path)}</span>
            </button>
          ))}
          {ctxFiles.map((f) => (
            <button
              key={`file-${f.path}`}
              type="button"
              aria-label={f.path}
              title={f.path}
              disabled={failedPaths.includes(f.path)}
              onClick={() => void openInEditor(f.path)}
              className="inline-flex items-center gap-1 rounded bg-surface-active px-2 py-0.5 text-xs text-secondary hover:bg-surface-3 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <FileText size={11} strokeWidth={1.75} aria-hidden />
              {f.path.split('/').pop()}
            </button>
          ))}
          {ctxSessions.map((s) => (
            <span
              key={`session-${s.sessionId}`}
              className="inline-flex items-center gap-1 rounded bg-surface-active px-2 py-0.5 text-xs text-secondary"
            >
              <MessagesSquare size={11} strokeWidth={1.75} aria-hidden />
              {s.title}
            </span>
          ))}
        </div>
      )}
      <MarkdownBody>{message.body}</MarkdownBody>
      {/* 周期内送达标记（C3 T3，样式参照 P2 steer「送达」小行先例）：仅 open
          周期内的用户消息——闭合后随锚点 status 翻转自动消失 */}
      {isSelf && cycleDelivered && (
        <span
          data-testid="cycle-delivered-marker"
          className="mt-[3px] block text-right text-[10px] text-inverse opacity-70"
        >
          已送达队长 · 周期进行中
        </span>
      )}
      {!isSelf && (
        <CopyButton
          text={message.body}
          className="absolute right-2 top-2 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
        />
      )}
    </MessageFrame>
  );
}
