// renderer/src/lib/timeline-height-estimate.ts
//
// 时间线行高估算（给 react-virtuoso 的 `heightEstimates` 喂逐行初始高度）。
//
// 问题（2026-12-25 真机反馈 + 隔离夹具复现）：会话在底部、从最新消息往上滚时
// 出现反复「底部弹跳」的果冻效果。根因是 Virtuoso 对未测量行的高度估算：它把
// 已测行的尺寸当作整段未测行的尺寸，而本应用的行高差异极大（用户气泡约 100px、
// 带思考 + 工具 + 正文的 agent 行约 740px、折叠后的巨型行数千 px）。底部初始
// 只测到最后一行（约 106px），2498 条未测行全按它估算（scrollHeight 266k，真实
// 1.06M）；向上滚动时每批新行被测量，总高跳涨数千 px，Virtuoso 的「向上滚动
// 补偿」（upwardScrollFix）把这笔总高变化当成「视口上方长高了」，用
// scrollBy(+delta) 把滚动位置拉回底部——于是每滚一段就被拽回去一次。
//
// 修法：用 Virtuoso 4.16.0 起提供的 `heightEstimates`（官方说明：用于「行高差异
// 很大」的列表，给每行一个初始高度估算，减少首次滚动时的布局位移）。估算来自
// 消息数据与渲染分段（与 AgentStreamSegments 同一份 groupToolSegments / foldPlan），
// 行高常量与各组件类名同源——组件样式改动时需同步本文件的常量（偏差只会降低
// 估算精度，不影响正确性：被渲染的行随即由 Virtuoso 实测覆盖）。
//
// 边界：纯函数层，不 import React / store（只 import type 与纯 lib 模块）；宽度
// 由调用方传入滚动容器 clientWidth；估算值只是为了「初始总高足够接近」，
// 不要求像素级精确（实测误差 10% 以内即可消除弹跳）。
import type { ImMessage } from '../ipc/types';
import type { StreamState } from '../stores/stream.store';
import type { StreamSegment } from './stream-aggregator';
import { groupToolSegments } from './group-tool-segments';
import { foldPlan, foldTailFrom, isSegmentFoldExpanded } from './segment-fold';
import { isReceiptRow } from './receipt-meta';
import { parseMessageContext } from './message-context';
import { isSystemSender } from './sender';
import type { FlatRow } from './timeline-items';

/** 估算只需要 stream 的这些字段（结构类型——测试可用 aggregateEvents 的真实产物直接喂） */
export interface HeightEstimateStream {
  status: StreamState['status'];
  error?: string;
  thinking: string;
  toolCalls: StreamState['toolCalls'];
  dispatches: StreamState['dispatches'];
  todos: StreamState['todos'];
  segments: StreamSegment[];
  /** 远端镜像思考占位段在场（Task 10 步 1；占位段不写 thinking 平铺字段，单列一项） */
  hasThinkingPlaceholder?: boolean;
}

export interface HeightEstimateOptions {
  /** messageId → 已聚合流（stream.store 的 streams；调用方非响应式读取当前快照） */
  streams: ReadonlyMap<string, HeightEstimateStream>;
  /** 滚动容器 clientWidth（px）——决定 markdown 折行的可用宽度 */
  viewportWidth: number;
}

// ── 垂直度量常量（px；与各组件 Tailwind 类 / globals.css 同源）──────────────
const ROW_PX = 32; // px-4 × 2
const BUBBLE_PX = 24; // px-3 × 2
const BUBBLE_PY = 16; // py-2 × 2
const TEXT_SM_LINE = 20; // text-sm (14px / 20px)
const TEXT_XS_LINE = 16; // text-xs (12px / 16px)
const MD_LIST_LINE = 24; // .md-body ul/ol line-height: 1.7 → 23.8 ≈ 24
const MD_LIST_INDENT = 20; // .md-body ul/ol padding-left: 20px
const MD_LIST_MARGIN_TOP = 4; // .md-body ul/ol margin: 4px 0 8px
const MD_LIST_MARGIN_BOTTOM = 8;
const MD_CODE_LINE = 20; // .md-codeblock pre 行高（12.5px × 1.6）
const MD_CODE_PRE_PAD = 22; // .md-codeblock pre padding 10px×2 + 余量（实测 42px / 1 行）
const MD_CODE_HEADER = 29; // .md-codeblock 语言标签行（py-1 + 20px 行高 + border-b 1）
const MD_CODE_BORDER = 2; // .md-codeblock 外框 border 1px×2
const MD_CODE_MARGIN = 8; // .md-codeblock my-2
const FOLD_BAR_H = 34; // SegmentFoldBar 按钮（py-1.5 + 16px 图标 + 边框）实测 34
const LAZY_PLACEHOLDER_H = 30; // LazySegment 占位（lib/lazy-observe 注释：约 30px）
const TODO_HEADER_H = 34; // TodoSection 折叠头（py-1.5 + 20px 行 + 边框）
const SEG_THINKING_H = 24; // ThinkingSection 折叠按钮（py-1 + text-xs 行 16）
const SEG_CHIP_H = 24; // ToolCallChip / ContextGroupChip / SubAgentEntry 折叠行
const GROUP_STATUS_H = 27; // GroupStatusRow（pt-1.5 + border 1 + 20px 行）
const GROUP_HEADER_H = 16; // RowFrame 首行名字行（text-xs）
const COL_GAP = 2; // flex-col gap-0.5
const OWNER_TIME_H = 17; // MessageFrame 自己消息时间戳（text-[11px]）
const CONTEXT_CHIP_H = 20; // 上下文 chip（py-0.5 + text-xs）
const SYSTEM_CARD_H = 30; // SystemEventCard（py-1.5 + border + 16px 行；my-1 外边距折叠出行为 0，实测行高 30）
const RECEIPT_ROW_H = 24; // ReceiptRow 按钮（py-1 + text-xs）
const MILESTONE_CHIP_H = 18; // 里程碑 TaskChip 行（text-xs + mb-0.5）

/** 折叠元组累加时的块（mt / mb 按 CSS 相邻外边距折叠取 max） */
interface Block {
  h: number;
  mt?: number;
  mb?: number;
}

/** 垂直堆叠一组块（相邻块外边距折叠 = max(prevMb, mt)；首块上边距与末块下边距保留） */
function stackBlocks(blocks: readonly Block[]): number {
  let total = 0;
  let prevMb = 0;
  let first = true;
  for (const b of blocks) {
    const mt = b.mt ?? 0;
    const mb = b.mb ?? 0;
    if (first) {
      total += mt + b.h;
      first = false;
    } else {
      total += Math.max(prevMb, mt) + b.h;
    }
    prevMb = mb;
  }
  if (!first) total += prevMb;
  return total;
}

/**
 * 单个字符的估算宽度（px）。字体为 Inter / 系统中文字体 14px（text-sm）或 12px
 * （text-xs）：CJK / 全角 = 1em；ASCII 按窄 / 宽 / 常规分档（实测行宽粗估，
 * 只用于折行数）。
 */
function charWidth(code: number, fontSize: number): number {
  // CJK 汉字 / 假名 / 全角标点（含中文标点 ：，。（）【】等）
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6)
  ) {
    return fontSize;
  }
  if (code === 32) return fontSize * 0.286; // 空格
  if (code >= 0x30 && code <= 0x39) return fontSize * 0.55; // 数字
  if (code === 109 || code === 119 || code === 77 || code === 87) return fontSize * 0.83; // m w M W
  if ((code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a)) {
    // 窄字母 iljtfr I
    if (
      code === 105 ||
      code === 108 ||
      code === 106 ||
      code === 116 ||
      code === 102 ||
      code === 114 ||
      code === 73
    ) {
      return fontSize * 0.31;
    }
    return fontSize * 0.515;
  }
  if (code < 0x80) return fontSize * 0.4; // ASCII 标点
  return fontSize * 0.55; // 其它（拉丁扩展等）
}

/** 文本估算宽度（px）；fontSize 缺省 14（text-sm） */
export function estimateTextWidth(text: string, fontSize = 14): number {
  let width = 0;
  for (let i = 0; i < text.length; i += 1) {
    width += charWidth(text.charCodeAt(i), fontSize);
  }
  return width;
}

/** 去掉 markdown 行内语法，只留可见文字的宽度估算（**粗体** / `code` / [链接](url) / 行内标签） */
function stripInlineMarkdown(line: string): string {
  // 图片与链接按可见文案计宽（真实渲染尺寸无法从文本推断，按占位估算）
  return line
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/<[^>]+>/g, '');
}

function wrappedLineCount(line: string, availableWidth: number, fontSize = 14): number {
  const width = Math.max(40, availableWidth);
  const textWidth = estimateTextWidth(stripInlineMarkdown(line), fontSize);
  return Math.max(1, Math.ceil((textWidth - 0.5) / width));
}

/**
 * Markdown 正文渲染高度估算（px）。
 *
 * 建模对象 = MarkdownBody 的 `.md-body`（globals.css）：
 *   - 普通段落：text-sm 行高 20px，段落上下外边距为 0（[&_p]:my-0）
 *   - 列表：行高 24px（1.7em），块上下外边距 4 / 8px，缩进 20px
 *   - 标题：字号 13–15px，上下外边距 8–10 / 4px
 *   - 围栏代码块：12.5px 行高 19px，上下 padding 10 + 边框 1
 *   - 水平线：1px + 上下 8px
 * 空文本 → 0。估算偏差只会影响初始总高逼近程度（被渲染的行随即实测覆盖）。
 */
export function estimateMarkdownHeight(text: string, availableWidth: number): number {
  if (text.trim() === '') return 0;
  const width = Math.max(80, availableWidth);
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let inCode = false;
  let codeLines = 0;
  let codeLang = '';
  let list: Block | null = null;
  const flushList = (): void => {
    if (list !== null) {
      blocks.push(list);
      list = null;
    }
  };
  const flushCode = (): void => {
    blocks.push({
      h:
        MD_CODE_BORDER +
        (codeLang !== '' ? MD_CODE_HEADER : 0) +
        MD_CODE_PRE_PAD +
        Math.max(1, codeLines) * MD_CODE_LINE,
      mt: MD_CODE_MARGIN,
      mb: MD_CODE_MARGIN,
    });
    codeLines = 0;
    codeLang = '';
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (inCode) {
      if (/^\s*```/.test(line)) {
        inCode = false;
        flushCode();
      } else {
        codeLines += 1;
      }
      continue;
    }
    const fence = /^\s*```\s*([^\s`]*)/.exec(line);
    if (fence !== null) {
      flushList();
      inCode = true;
      codeLines = 0;
      codeLang = fence[1] ?? '';
      continue;
    }
    if (line.trim() === '') {
      flushList();
      continue;
    }
    // 列表项（无序 / 有序）
    const listItem = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (listItem !== null) {
      const body = listItem[1] ?? '';
      const h = wrappedLineCount(body, width - MD_LIST_INDENT) * MD_LIST_LINE;
      if (list !== null) {
        list.h += h;
      } else {
        list = { h, mt: MD_LIST_MARGIN_TOP, mb: MD_LIST_MARGIN_BOTTOM };
      }
      continue;
    }
    flushList();
    // 标题
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading !== null) {
      const level = (heading[1] ?? '#').length;
      const fontPx = level === 1 ? 15 : level <= 3 ? 14.5 : 13;
      blocks.push({ h: Math.round(fontPx * 1.45), mt: level <= 2 ? 10 : 8, mb: 4 });
      continue;
    }
    // 水平线
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      blocks.push({ h: 1, mt: 8, mb: 8 });
      continue;
    }
    // 表格行：按单行加单元格内边距粗估（不精确，但比按段落计合理）
    if (line.includes('|') && /^\s*\|?.+\|/.test(line)) {
      blocks.push({ h: 31, mt: 0, mb: 0 });
      continue;
    }
    // 引用 / 普通段落
    const body = line.replace(/^\s*>\s?/, '');
    blocks.push({ h: wrappedLineCount(body, width) * TEXT_SM_LINE, mt: 0, mb: 0 });
  }
  if (inCode) {
    flushCode();
  }
  flushList();
  if (blocks.length === 0) return 0;
  return stackBlocks(blocks);
}

// ── 估算缓存（flatRows 每次变化（追加消息 / 翻页前置）都重算全表，估算成本按引用缓存）──
/** 静态消息正文高度缓存（同一消息对象 + 同宽复用——消息内容变更会换新对象） */
const bodyHeightCache = new WeakMap<ImMessage, { width: number; height: number }>();

function estimateMessageBodyHeight(message: ImMessage, width: number): number {
  const hit = bodyHeightCache.get(message);
  if (hit !== undefined && hit.width === width) return hit.height;
  const height = estimateMarkdownHeight(message.body, width);
  bodyHeightCache.set(message, { width, height });
  return height;
}

/** 流内容块缓存（StreamState 对象 + 宽度 + 折叠展开态；流更新会换新 StreamState 对象） */
const streamBlocksCache = new WeakMap<
  HeightEstimateStream,
  { width: number; expanded: boolean; blocks: readonly Block[] }
>();

function estimateStreamContentBlocksCached(
  stream: HeightEstimateStream,
  messageId: string,
  textWidth: number,
): readonly Block[] {
  const expanded = isSegmentFoldExpanded(messageId);
  const hit = streamBlocksCache.get(stream);
  if (hit !== undefined && hit.width === textWidth && hit.expanded === expanded) return hit.blocks;
  const blocks = estimateStreamContentBlocks(stream, messageId, textWidth);
  streamBlocksCache.set(stream, { width: textWidth, expanded, blocks });
  return blocks;
}

/** 与 AgentReplyGroup/MessageBubble 的 AgentStreamBubble 分流口径一致（hasStreamContent）：
 * 远端思考占位段（hasThinkingPlaceholder，任务 11 前置小项 D 跟上）也算流内容——
 * 占位段不写 thinking 平铺字段，只有占位、正文为空的行仍走流渲染（ThinkingSection 占位行） */
function hasStreamContent(stream: HeightEstimateStream | undefined): stream is HeightEstimateStream {
  return (
    stream !== undefined &&
    (stream.status === 'streaming' ||
      stream.status === 'failed' ||
      stream.error !== undefined ||
      stream.thinking.length > 0 ||
      stream.toolCalls.length > 0 ||
      stream.dispatches.length > 0 ||
      stream.hasThinkingPlaceholder === true)
  );
}

function isBlankAgentRow(message: ImMessage, stream: HeightEstimateStream | undefined): boolean {
  return !hasStreamContent(stream) && message.body.trim() === '';
}

/** 流错误框高度估算（StreamErrorBox：px-2.5 py-1.5 + border + text-xs 行高 16） */
function estimateErrorBoxHeight(error: string, width: number): number {
  const sep = error.indexOf('\n||details||\n');
  const main = sep > 0 ? error.slice(0, sep) : error;
  const lines = main
    .split('\n')
    .reduce((sum, ln) => sum + wrappedLineCount(ln, Math.max(80, width - 22), 12), 0);
  return 14 + Math.max(1, lines) * TEXT_XS_LINE;
}

/**
 * AgentStreamSegments 的垂直内容块（不含盒子的 padding / border）。
 * 与 AgentStreamSegments 渲染同一套分段决策：groupToolSegments（合并只读工具 /
 * 过滤 todowrite）→ foldPlan（巨型回复折叠）→ 段级类型高度（text 走 markdown 估算）。
 */
function estimateStreamContentBlocks(
  stream: HeightEstimateStream,
  messageId: string,
  textWidth: number,
): Block[] {
  const blocks: Block[] = [];
  if (stream.todos.length > 0) {
    blocks.push({ h: TODO_HEADER_H, mt: 8, mb: 8 });
  }
  const renderSegments = groupToolSegments(stream.segments);
  const isStreaming = stream.status === 'streaming';
  const plan = foldPlan(renderSegments.length, isStreaming, messageId);
  if (plan.folded) {
    blocks.push({ h: FOLD_BAR_H, mt: 8, mb: 8 });
  }
  const visible = plan.folded ? renderSegments.slice(plan.renderFrom) : renderSegments;
  const lazyWrap = !plan.folded && isSegmentFoldExpanded(messageId);
  const lazyBoundary = lazyWrap ? foldTailFrom(renderSegments.length) : 0;
  for (let i = 0; i < visible.length; i += 1) {
    const seg = visible[i];
    if (seg === undefined) continue;
    // 展开态揭出的头部段落：占位行高 30（未水合）——按占位高估算（水合后由实测覆盖）
    if (i < lazyBoundary) {
      blocks.push({ h: LAZY_PLACEHOLDER_H, mt: 0, mb: 0 });
      continue;
    }
    switch (seg.kind) {
      case 'thinking':
        blocks.push({ h: SEG_THINKING_H, mb: 8 }); // mb-2
        break;
      case 'tool_call':
      case 'context-group':
        blocks.push({ h: SEG_CHIP_H, mb: 4 }); // mb-1
        break;
      case 'dispatch':
        blocks.push({ h: SEG_CHIP_H, mb: 8 }); // DispatchSegment marginBottom 8
        break;
      case 'text':
        blocks.push({
          h: estimateMarkdownHeight(seg.text, textWidth),
          mb: 8, // text 段容器 marginBottom: 8
        });
        break;
    }
  }
  return blocks;
}

/** 回复组行（AgentReplyRow：首 / 中 / 末行，含组框 / 头部 / 状态行） */
function estimateGroupRowHeight(row: FlatRow, opts: HeightEstimateOptions): number {
  const g = row.group;
  if (g === null) return 0;
  const m = row.message;
  const width = opts.viewportWidth;
  const isFirst = g.index === 0;
  const isLast = g.index === g.total - 1;
  const single = isFirst && isLast;
  // RowFrame：单行组 py-1(8)；首行 pt-1(4)；末行 pb-1(4)；中间行无
  const outerPad = single ? 8 : isFirst || isLast ? 4 : 0;
  // 首行名字行 16 + gap-0.5 2
  const header = isFirst ? GROUP_HEADER_H + COL_GAP : 0;
  // 组框（box）：border 单行组 2 / 首末行各 1（仅一端）/ 中间行 0；py 单行 16 / 首行 8 / 末行 8 / 中间 0
  const boxVert = (single ? 2 : isFirst || isLast ? 1 : 0) + (single ? BUBBLE_PY : isFirst || isLast ? 8 : 0);
  // 内容列 width: 90%；盒子 px-3 24 + 水平边框 2
  const innerWidth = 0.9 * (width - ROW_PX) - BUBBLE_PX - 2;
  const stream = opts.streams.get(m.id);
  const blocks: Block[] = [];

  if (isReceiptRow(m)) {
    // GroupMiddleReceiptRow / GroupLastRow 回执行分支：<div className="mt-3 mb-2"><ReceiptRow/></div>
    blocks.push({ h: RECEIPT_ROW_H, mt: 12, mb: 8 });
  } else if (isBlankAgentRow(m, stream)) {
    // 空 agent 行零 DOM；整组全空时整组不渲染（§7.7）——只保留组有内容时的 chrome
    const groupHasContent = g.messages.some((gm) => !isBlankAgentRow(gm, opts.streams.get(gm.id)));
    if (!groupHasContent) return 0;
  } else if (stream !== undefined && hasStreamContent(stream)) {
    blocks.push(...estimateStreamContentBlocksCached(stream, m.id, innerWidth));
    if (
      !isLast &&
      stream.error !== undefined &&
      stream.status !== 'streaming' &&
      stream.status !== 'awaiting_renewal'
    ) {
      // 非末行的行内错误框（showInlineError）
      blocks.push({ h: estimateErrorBoxHeight(stream.error, innerWidth), mt: 4, mb: 0 });
    }
  } else {
    const h = estimateMessageBodyHeight(m, innerWidth);
    if (h > 0) blocks.push({ h, mt: 0, mb: 0 });
  }

  if (isLast) {
    // GroupStatusRow 恒随末行：mt-2 + pt-1.5 + border + 行 20 → 27（边距 8）
    blocks.push({ h: GROUP_STATUS_H, mt: 8, mb: 0 });
    if (
      !isReceiptRow(m) &&
      stream !== undefined &&
      stream.error !== undefined &&
      stream.status !== 'streaming' &&
      stream.status !== 'awaiting_renewal'
    ) {
      blocks.push({ h: estimateErrorBoxHeight(stream.error, innerWidth), mt: 4, mb: 0 });
    }
  }

  return outerPad + header + boxVert + stackBlocks(blocks);
}

/** 里程碑行前缀（与 lib/locate-message 的 isLaneMilestoneRow 同源；后者拉 store，估算层只读前缀） */
const LANE_MILESTONE_PREFIXES = ['【需裁决】', '【待验收】', '【任务链中断】'] as const;

function isLaneMilestoneRowForEstimate(msg: ImMessage): boolean {
  return msg.sender === 'system' && LANE_MILESTONE_PREFIXES.some((p) => msg.body.startsWith(p));
}

/** SteeredMilestoneCard 判定（与 SteeredMilestoneCard.tsx 的 parseSteeredSummary 同源） */
function isSteeredMilestone(msg: ImMessage): boolean {
  if (msg.eventType !== 'delegation_milestone' || msg.contextJson === null) return false;
  try {
    const parsed: unknown = JSON.parse(msg.contextJson);
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as { kind?: unknown }).kind === 'steered'
    );
  } catch {
    return false;
  }
}

/** 一组 flex-wrap 子项的宽度打包行数估算（上下文 chips / 图片缩略图） */
function packRows(itemWidths: readonly number[], availableWidth: number, gap: number): number {
  if (itemWidths.length === 0) return 0;
  const width = Math.max(40, availableWidth);
  let rows = 1;
  let used = 0;
  for (const w of itemWidths) {
    const add = used === 0 ? w : gap + w;
    if (used > 0 && used + add > width) {
      rows += 1;
      used = w;
    } else {
      used += add;
    }
  }
  return rows;
}

/** 独立行（owner / system / 回执行 / 里程碑 / 独立气泡） */
function estimateIndependentRowHeight(row: FlatRow, opts: HeightEstimateOptions): number {
  const m = row.message;
  const width = opts.viewportWidth;
  let extra = 0;
  // 里程碑行（taskId 命中时行内上方有 TaskChip 行 mb-0.5）
  if (m.taskId !== null && isLaneMilestoneRowForEstimate(m)) {
    extra += MILESTONE_CHIP_H;
  }
  // 独立回执行：<div className="px-4 py-1"><ReceiptRow/></div>
  if (isReceiptRow(m)) {
    return extra + 8 + RECEIPT_ROW_H;
  }
  if (isSystemSender(m.sender)) {
    if (isSteeredMilestone(m)) {
      // my-1 8 + 卡片 border 2 + py-1.5 12 + 行 16 + p(2+16) + blockquote(4 + 行高 18×行数)
      const textW = 0.8 * (width - ROW_PX) - 20 - 8; // max-w 80% − px-2.5×2 − pl-2
      const lines = wrappedLineCount(m.body, textW, 11);
      return extra + 8 + 2 + 12 + 16 + 2 + 16 + 4 + lines * 18;
    }
    // SystemEventCard：my-1 8 + py-1.5 12 + border 2 + 单行截断 16
    return extra + SYSTEM_CARD_H;
  }
  if (m.eventType === 'io.momo-studio.compact') {
    // CompactNotice：my-2 16 + py-2 16 + border 2 + 行 16
    return extra + 50;
  }
  if (m.eventType === 'io.momo-studio.dispatch' || m.eventType === 'io.momo-studio.task_reply') {
    // DispatchCard / TaskReplyCard（顶层口径下通常已被 isTopLevelMessage 过滤，防御性估算）
    const innerW = 0.7 * (width - ROW_PX) - BUBBLE_PX - 2;
    const bodyH = m.body.trim() === '' ? 0 : estimateMessageBodyHeight(m, innerW) + 6;
    return extra + 8 + GROUP_HEADER_H + COL_GAP + BUBBLE_PY + 2 + 20 + bodyH;
  }

  const stream = opts.streams.get(m.id);
  const isSelf = m.sender === 'owner';
  if (stream !== undefined && hasStreamContent(stream)) {
    // AgentStreamBubble（MessageFrame fillWidth 90% + 状态行）——块数组拷贝一份再追加
    const innerW = 0.9 * (width - ROW_PX) - BUBBLE_PX - 2;
    const blocks: Block[] = [...estimateStreamContentBlocksCached(stream, m.id, innerW)];
    blocks.push({ h: GROUP_STATUS_H, mt: 8, mb: 0 });
    if (stream.error !== undefined && stream.status !== 'streaming' && stream.status !== 'awaiting_renewal') {
      blocks.push({ h: estimateErrorBoxHeight(stream.error, innerW), mt: 4, mb: 0 });
    }
    const bubbleH = BUBBLE_PY + 2 + stackBlocks(blocks);
    const colH = (isSelf ? 0 : GROUP_HEADER_H + COL_GAP) + bubbleH;
    return extra + 8 + Math.max(32, colH);
  }

  // 静态普通气泡（MessageFrame：maxWidth 70%，短内容随内容收缩——按最大可用宽折行）
  const innerW = 0.7 * (width - ROW_PX) - BUBBLE_PX;
  const ctx = m.sender === 'owner' ? parseMessageContext(m.contextJson) : null;
  let contentH = 0;
  // 上下文图片（ContextImageThumb：w-24 = 96px，按 aspectRatio 撑高；不可用时是单行 chip）
  const images = ctx?.images ?? [];
  const ctxSkills = ctx?.skills ?? [];
  const ctxFolders = ctx?.folders ?? [];
  const ctxFiles = ctx?.files ?? [];
  const ctxSessions = ctx?.sessions ?? [];
  if (images.length > 0) {
    const widths: number[] = [];
    let maxH = 0;
    for (const img of images) {
      if (img.w > 0 && img.h > 0) {
        const w = 96;
        const h = Math.round((96 * img.h) / img.w) + 2;
        widths.push(w);
        if (h > maxH) maxH = h;
      } else {
        widths.push(0); // 载入前 skeleton（宽 96、按默认比例）——按 1 行计
        if (maxH < 96) maxH = 96;
      }
    }
    const rows = packRows(widths, innerW, 6);
    contentH += 6 + rows * Math.max(20, maxH) + (rows - 1) * 6; // mb-1.5 + 行高 + 行间距
  }
  // 上下文 chips（skills / folders / files / sessions）：text-xs py-0.5 = 20 高，gap-1
  {
    const chipWidths: number[] = [];
    for (const s of ctxSkills) {
      chipWidths.push(16 + 11 + 4 + estimateTextWidth(s.name, 12));
    }
    for (const f of ctxFolders) {
      const label = f.path.trim().replace(/\/+$/, '').split('/').pop() ?? '';
      chipWidths.push(Math.min(240, 16 + 11 + 4 + estimateTextWidth(`${label}/`, 12)));
    }
    for (const f of ctxFiles) {
      const label = f.path.split('/').pop() ?? '';
      chipWidths.push(16 + 11 + 4 + estimateTextWidth(label, 12));
    }
    for (const s of ctxSessions) {
      chipWidths.push(16 + 11 + 4 + estimateTextWidth(s.title, 12));
    }
    if (chipWidths.length > 0) {
      const rows = packRows(chipWidths, innerW, 4);
      contentH += 6 + rows * CONTEXT_CHIP_H + (rows - 1) * 4; // mb-1.5 + 行高 + gap-1
    }
  }
  contentH += estimateMessageBodyHeight(m, innerW);
  const bubbleH = BUBBLE_PY + contentH;
  const colH = isSelf
    ? bubbleH + COL_GAP + OWNER_TIME_H // 气泡 + 时间戳
    : GROUP_HEADER_H + COL_GAP + bubbleH; // 名字行 + 气泡
  return extra + 8 + Math.max(32, colH);
}

/** 估算单行高度（px）——与 MessageList.renderRow 的渲染分支一一对应 */
export function estimateFlatRowHeight(row: FlatRow, opts: HeightEstimateOptions): number {
  const height = row.group !== null ? estimateGroupRowHeight(row, opts) : estimateIndependentRowHeight(row, opts);
  return Math.max(0, Math.round(height));
}

/**
 * 估算整份时间线的逐行高度数组（与 flatRows 等长、同序，供 Virtuoso
 * `heightEstimates` 直接消费）。纯函数；调用方在 flatRows / 宽度变化时 memo。
 */
export function estimateTimelineHeights(
  rows: readonly FlatRow[],
  opts: HeightEstimateOptions,
): number[] {
  const out: number[] = new Array<number>(rows.length);
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row === undefined) {
      out[i] = 0;
      continue;
    }
    out[i] = estimateFlatRowHeight(row, opts);
  }
  return out;
}
