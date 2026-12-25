// renderer/src/components/im/RichComposer.tsx
//
// 内联 pill 富输入块的编辑面（spec 2026-09-17-rich-composer-inline-pills-design §2/§4）：
//   非受控 contentEditable div——五类引用（agent/文件/任务/技能/命令）是文字流中的
//   原子 pill span（contenteditable=false + data-kind/id/label + 后随 ZWSP 文本节点
//   作光标落点）。DOM 只经 insertPill/setSegments/clear/用户输入变动，React 绝不
//   传 children / 不用 dangerouslySetInnerHTML 管内容。
//   本组件独立交付（Task 3 才接入 MentionInput）；序列化纯函数层在 composer-segments.ts。
import { forwardRef, useImperativeHandle, useRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Folder, Image as ImageIcon } from 'lucide-react';
import type { ComposerSegment, PillKind, PillSeg } from './composer-segments';

/** pill 后随的零宽空格——光标落点；getSegments / 光标前文本一律剥离 */
const ZWSP = '\u200b';

/** pill 公共类（原子块视觉契约；Tailwind 类需静态字符串书写保证生成）。
 *  align-middle（实测 bug 5，2026-11-05）：inline-flex 的基线取自首个 flex
 *  item——图片 pill 首项是图标盒（无文字，基线=底缘），文本 pill 首项是文字
 *  （基线≈文字基线），两类基线差 ~3px → 图片 pill 视觉抬高。改垂直中线对齐，
 *  各类 pill 等高（leading-5）→ 互相对齐与内部构成无关 */
const PILL_BASE_CLASS =
  'rounded px-1.5 text-xs leading-5 inline-flex items-center align-middle select-none';

/**
 * 八类 pill 语义底色（全语义 token，spec D-2 填充底色式）。
 * folder 与 file 同底色（bg-surface-active text-secondary），前缀 Folder 图标使用
 * text-icon-folder（2026-12-13 文件夹引用 Task 9 已批准预览定值）。
 * image 与 file 同底色（bg-surface-active——图片本质也是 workspace 文件引用），
 * 区分度交给 text-accent + 前缀 Image 图标：四种 status tint 已被
 * skill/command/task 占用，剩 error-tint 语义是「错误」不适用（spec §10 缩略图
 * 属中性内容呈现，红色会误读为失败态）。
 * session 临时值 = file 底色（Task 10 预览门禁定稿，2026-09-30 spec §6）。
 */
const PILL_CLASS: Record<PillKind, string> = {
  agent: 'bg-accent-600/10 text-accent-600 dark:text-accent-300',
  file: 'bg-surface-active text-secondary',
  folder: 'bg-surface-active text-secondary',
  skill: 'bg-status-violet-tint text-status-violet',
  command: 'bg-status-warning-tint text-status-warning',
  task: 'bg-status-success-tint text-status-success',
  image: 'bg-surface-active text-accent-600 dark:text-accent-300',
  session: 'bg-surface-active text-secondary',
};

/** 选中态追加（两段式 Backspace 高亮 / 点击选中；data-selected="1" 同时落 DOM） */
const PILL_SELECTED_CLASS = 'ring-1 ring-accent-500';

/** 编辑器基类：placeholder 用 :empty 伪元素呈现；disabled 态条件追加 opacity-50（div 无 disabled 属性） */
const ROOT_CLASS =
  'w-full min-h-[3.125rem] max-h-48 overflow-y-auto bg-transparent px-3.5 pt-2.5 text-sm text-primary focus:outline-none empty:before:content-[attr(data-placeholder)] empty:before:text-disabled disabled:opacity-50';

/**
 * image pill 的内联图标（lucide-react 是 React 组件，而 pill DOM 是本组件
 * imperative 构建的——模块级一次性静态渲染出 svg 字符串，逐 pill 复用；
 * 缩略图留气泡侧（Task 10），composer 内不做逐 pill 图片读取 IPC）。
 */
const IMAGE_PILL_ICON = renderToStaticMarkup(
  <span className="inline-flex shrink-0 mr-0.5">
    <ImageIcon size={12} strokeWidth={1.75} aria-hidden />
  </span>,
);

/**
 * folder pill 的内联静态图标（与 IMAGE_PILL_ICON 同机制，Task 9 已批准预览定值）：
 * 文件夹图标着色使用语义 token text-icon-folder，文本展示去尾斜杠相对路径 + '/'。
 */
const FOLDER_PILL_ICON = renderToStaticMarkup(
  <span className="inline-flex shrink-0 mr-0.5 text-icon-folder">
    <Folder size={12} strokeWidth={1.75} aria-hidden />
  </span>,
);

/** 剥除首尾空白与多余尾斜杠（folder pill 显示文本防叠双斜杠） */
function stripTrailingSlashes(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

/** pill 显示文本：命令无前缀图标（D-3——斜杠本身即前缀标识），无 emoji 图标 */
function pillDisplayText(pill: PillSeg): string {
  switch (pill.kind) {
    case 'agent':
      return `@${pill.label}`;
    case 'file':
      return pill.label; // label = 文件路径
    case 'folder': {
      const stripped = stripTrailingSlashes(pill.label);
      return stripped === '' ? '' : `${stripped}/`; // 预览定值：与 file pill 不带 @ 对称，尾补单一 '/'
    }
    case 'task':
      return `#${pill.id} ${pill.label}`;
    case 'skill':
      return pill.label;
    case 'command':
      return `/${pill.id}`;
    case 'image':
      return pill.label; // label = 文件名（图标由 IMAGE_PILL_ICON 承担前缀标识）
    case 'session':
      return `@${pill.label}`;
  }
}

/** 建 pill DOM 节点（data-* 是 getSegments 反向提取的契约） */
function buildPillNode(pill: PillSeg): HTMLSpanElement {
  const span = document.createElement('span');
  // 直接落 attribute（property 赋值在部分环境不反射——attribute 是最可靠的原子块契约）
  span.setAttribute('contenteditable', 'false');
  span.dataset.kind = pill.kind;
  span.dataset.id = pill.id;
  span.dataset.label = pill.label;
  if (pill.kind === 'image') {
    // w/h 落 DOM：getSegments 反向提取后随序列化进 context.images（token 估算消费）
    if (typeof pill.w === 'number') span.dataset.w = String(pill.w);
    if (typeof pill.h === 'number') span.dataset.h = String(pill.h);
  }
  span.className = `${PILL_BASE_CLASS} ${PILL_CLASS[pill.kind]}`;
  if (pill.kind === 'image') {
    span.innerHTML = IMAGE_PILL_ICON;
    span.append(document.createTextNode(pillDisplayText(pill)));
  } else if (pill.kind === 'folder') {
    span.innerHTML = FOLDER_PILL_ICON;
    span.append(document.createTextNode(pillDisplayText(pill)));
  } else {
    span.textContent = pillDisplayText(pill);
  }
  return span;
}

function isPill(node: Node | null | undefined): node is HTMLSpanElement {
  return node instanceof HTMLSpanElement && node.dataset.kind !== undefined;
}

/**
 * 读侧非文本节点的纯文本折叠（换行 / 粘贴 textarea 对等，getSegments 与
 * caretContext 共用）：<br> → '\n'；嵌套 pill → 单空格（与光标前文本折叠一致）；
 * 其它元素递归取内部文本（纯文本化，不带格式）；div/p 折叠文本非空时尾补 '\n'
 * （简化语义——不做完整 HTML 块级模型）。产出不剥 ZWSP，由调用方统一剥。
 */
function elementPlainText(node: Element): string {
  if (isPill(node)) return ' ';
  if (node.tagName === 'BR') return '\n';
  let text = '';
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      text += child.textContent ?? '';
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      text += elementPlainText(child as Element);
    }
  }
  if ((node.tagName === 'DIV' || node.tagName === 'P') && text !== '') text += '\n';
  return text;
}

/** Task 3 依赖的 handle 契约（签名与 brief 逐字一致；Task 11 补充 deleteBeforeCaret） */
export interface RichComposerHandle {
  focus(): void;
  moveCaretToEnd(): void;
  insertPill(pill: PillSeg, replaceLen: number): void;
  insertTextAtEnd(text: string): void;
  replaceBeforeCaret(replaceLen: number, text: string): void;
  /**
   * 静默删除光标前 deleteLen 个字符（只发 onSegmentsChange、不触发 onInputText）：
   * 供手动 @ 钻入含空格目录时清除 `@query` 局部文本并平滑切入限定文件浏览器（R1）。
   */
  deleteBeforeCaret(deleteLen: number): void;
  getSegments(): ComposerSegment[];
  setSegments(segs: ComposerSegment[]): void;
  clear(): void;
}

export interface RichComposerProps {
  disabled: boolean;
  placeholder: string;
  ariaLabel: string;
  /** beforeCaret：光标前文本（pill 折叠单空格、剥 ZWSP——供触发检测）；allText：全文同规则 */
  onInputText(beforeCaret: string, allText: string): void;
  /**
   * 全量 segments 变更上抛（2026-11-19 草稿仓）：输入/pill 插删/重建/清空等
   * 一切内容变更后发出。上层（MentionInput）以此维护写穿镜像——组件卸载后
   * rootRef 已置 null，getSegments 读不到 DOM，存稿只能来自镜像。
   */
  onSegmentsChange?(segs: ComposerSegment[]): void;
  onEnter(): void;
  onEscape(): void;
  /**
   * 图片粘贴/拖入上抛（2026-09-26 多模态 spec §10）：paste 与 drop 的
   * clipboardData/DataTransfer files 中 type 以 image/ 开头者一次性收齐上抛
   * （含 preventDefault）；无图片命中或未提供时默认粘贴行为不变。
   */
  onPasteImage?(files: File[]): void;
  /**
   * 拖拽全文件上抛（2026-11-05 拖拽泛化，预览方案 C）：drop 的 dataTransfer
   * files 非空即整体上抛（含 preventDefault；图片/普通文件分流在上层
   * MentionInput——图片走降采样管线，其余走 importFile 导入）。未提供时回落
   * 旧行为：仅 image/* 走 onPasteImage。粘贴（paste）保持仅图片——外部文件的
   * 主手势是拖拽与文件选择器，粘贴非图片文件无既定语义。
   */
  onDropFiles?(files: File[]): void;
  /**
   * 菜单键盘导航接管（2026-09-26 输入框可用性 P0；2026-12-13 Task 11 扩展 ArrowRight）：
   * ArrowUp/ArrowDown/Tab 与「光标位于末尾时的 ArrowRight」先经上层（MentionInput 菜单）
   * 裁决——返回 true = 菜单已消费（移动高亮 / 选中条目 / 钻入目录），本组件 preventDefault；
   * 返回 false / 未提供 / 光标不在末尾的 ArrowRight = 保留编辑器默认行为。组合态守卫在前，
   * IME 组字期间永不派发。
   */
  onNavigate?(key: 'ArrowUp' | 'ArrowDown' | 'Tab' | 'ArrowRight'): boolean;
}

export const RichComposer = forwardRef<RichComposerHandle, RichComposerProps>(
    function RichComposer(
      { disabled, placeholder, ariaLabel, onInputText, onSegmentsChange, onEnter, onEscape, onPasteImage, onDropFiles, onNavigate },
      ref,
    ) {
    const rootRef = useRef<HTMLDivElement>(null);
    /** IME 组字标记：compositionstart~end 之间不触发 onInputText、按键拦截逻辑跳过 */
    const composingRef = useRef(false);

    /** 光标落到指定节点末尾（文本节点取 length，元素取 childNodes.length） */
    const setCaretEndOf = (node: Node): void => {
      const sel = window.getSelection();
      if (!sel) return;
      const range = document.createRange();
      const end = node.nodeType === Node.TEXT_NODE ? (node as Text).length : node.childNodes.length;
      range.setStart(node, end);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    };

    const moveCaretToEnd = (): void => {
      const root = rootRef.current;
      const sel = window.getSelection();
      if (!root || !sel) return;
      const range = document.createRange();
      range.selectNodeContents(root);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    };

    /** 末尾追加 pill + ZWSP，返回 ZWSP 节点（光标落点） */
    const appendPillNode = (root: HTMLDivElement, pill: PillSeg): Text => {
      const zwsp = document.createTextNode(ZWSP);
      root.append(buildPillNode(pill), zwsp);
      return zwsp;
    };

    /**
     * 光标上下文：遍历 root——文本节点累加文字、pill 节点折叠为单个空格
     * （防 pill 文字与 @ 局部粘连误触发），统一剥 ZWSP。
     * 无有效选区时 before 兜底 = all（追加末尾语义，绝不让 getSelection 空态炸组件）。
     */
    const caretContext = (): { before: string; all: string } => {
      const root = rootRef.current;
      if (!root) return { before: '', all: '' };
      const sel = window.getSelection();
      let startContainer: Node | null = null;
      let startOffset = 0;
      if (sel && sel.rangeCount > 0) {
        const r = sel.getRangeAt(0);
        if (root.contains(r.startContainer)) {
          startContainer = r.startContainer;
          startOffset = r.startOffset;
        }
      }
      let before = '';
      let all = '';
      let past = false;
      // entries 元组解构在 noUncheckedIndexedAccess 下仍是完整元素类型
      for (const [i, node] of Array.from(root.childNodes).entries()) {
        // 光标在 root 元素层：offset 起的节点都在光标后
        if (startContainer === root && !past && i >= startOffset) past = true;
        if (isPill(node)) {
          if (!past) before += ' ';
          all += ' ';
          continue;
        }
        if (node.nodeType === Node.TEXT_NODE) {
          const raw = node.textContent ?? '';
          if (!past) {
            if (node === startContainer) {
              before += raw.slice(0, startOffset);
              past = true;
            } else {
              before += raw;
            }
          }
          all += raw;
        } else if (node instanceof Element) {
          // <br> / 粘贴产生的元素：纯文本折叠（换行保真，与 getSegments 同规则）
          const raw = elementPlainText(node);
          if (!past) before += raw;
          all += raw;
        }
      }
      if (startContainer === null) before = all;
      return { before: before.replaceAll(ZWSP, ''), all: all.replaceAll(ZWSP, '') };
    };

    const emitInput = (): void => {
      const { before, all } = caretContext();
      onInputText(before, all);
      onSegmentsChange?.(getSegments());
    };

    /** 全量 segments 变更上抛（写穿镜像用——上层卸载存稿时 rootRef 已死，读不到 DOM） */
    const emitSegments = (): void => {
      onSegmentsChange?.(getSegments());
    };

    const getSegments = (): ComposerSegment[] => {
      const root = rootRef.current;
      if (!root) return [];
      const segs: ComposerSegment[] = [];
      for (const node of Array.from(root.childNodes)) {
        if (node.nodeType === Node.TEXT_NODE) {
          const text = (node.textContent ?? '').replaceAll(ZWSP, '');
          if (text === '') continue; // ZWSP-only 节点剥空跳过
          const last = segs[segs.length - 1];
          if (last !== undefined && last.type === 'text') last.text += text; // 相邻文本节点合并
          else segs.push({ type: 'text', text });
        } else if (isPill(node)) {
          const seg: PillSeg = {
            type: 'pill',
            kind: node.dataset.kind as PillKind,
            id: node.dataset.id ?? '',
            label: node.dataset.label ?? '',
          };
          if (seg.kind === 'image') {
            // 外来源粘贴可携带伪造 data-*：非正整数一律不采信（serialize 层二次防御）
            const w = Number(node.dataset.w);
            const h = Number(node.dataset.h);
            if (Number.isInteger(w) && w > 0) seg.w = w;
            if (Number.isInteger(h) && h > 0) seg.h = h;
          }
          segs.push(seg);
        } else if (node instanceof Element) {
          // <br> / 粘贴产生的元素：纯文本折叠并入文本流（相邻文本段合并协议同前）
          const text = elementPlainText(node).replaceAll(ZWSP, '');
          if (text === '') continue; // 空元素（如空 div）不产生内容
          const last = segs[segs.length - 1];
          if (last !== undefined && last.type === 'text') last.text += text;
          else segs.push({ type: 'text', text });
        }
      }
      return segs;
    };

    /** 重建 DOM（清空后逐段建节点；不经过 React children） */
    const setSegments = (segs: ComposerSegment[]): void => {
      const root = rootRef.current;
      if (!root) return;
      root.textContent = '';
      for (const seg of segs) {
        if (seg.type === 'text') root.append(document.createTextNode(seg.text));
        else appendPillNode(root, seg);
      }
      emitSegments();
    };

    const clear = (): void => {
      if (rootRef.current) rootRef.current.textContent = '';
      emitSegments();
    };

    /**
     * 在光标处删除最近 replaceLen 个触发字符（文本节点 deleteData，
     * offset < replaceLen 时防御性钳 0）→ 插 pill + ZWSP → 光标落 ZWSP 后；
     * 无有效选区时追加末尾。
     */
    const insertPill = (pill: PillSeg, replaceLen: number): void => {
      const root = rootRef.current;
      if (!root) return;
      const sel = window.getSelection();
      let c: Node | null = null;
      let offset = 0;
      if (sel && sel.rangeCount > 0) {
        const r = sel.getRangeAt(0);
        if (root.contains(r.startContainer)) {
          c = r.startContainer;
          offset = r.startOffset;
        }
      }
      if (c === null) {
        const zwsp = appendPillNode(root, pill);
        setCaretEndOf(zwsp);
        emitSegments();
        return;
      }
      // 删除光标前 replaceLen 个触发字符
      if (c.nodeType === Node.TEXT_NODE && offset > 0 && replaceLen > 0) {
        const t = c as Text;
        const take = Math.min(replaceLen, offset);
        t.deleteData(offset - take, take);
        offset -= take;
      }
      const span = buildPillNode(pill);
      const zwsp = document.createTextNode(ZWSP);
      if (c.nodeType === Node.TEXT_NODE) {
        const t = c as Text;
        if (offset >= t.length) {
          t.after(span, zwsp);
        } else {
          const tail = t.splitText(offset);
          tail.before(span, zwsp);
        }
      } else if (c === root) {
        // root 元素层光标（moveCaretToEnd / insertTextAtEnd 后的形态）：
        // 触发局部在前一个子节点（若为文本节点）的尾部；前兄弟是 pill 等元素时无字符可删。
        // 空文本节点留待 getSegments 剥空清理——避免 offset 位移复杂化。
        if (replaceLen > 0 && offset > 0) {
          const prev = root.childNodes[offset - 1];
          if (prev !== undefined && prev.nodeType === Node.TEXT_NODE) {
            const pt = prev as Text;
            const take = Math.min(replaceLen, pt.length);
            if (take > 0) pt.deleteData(pt.length - take, take);
          }
        }
        const refNode = root.childNodes[offset];
        if (refNode !== undefined) {
          root.insertBefore(span, refNode);
          root.insertBefore(zwsp, refNode);
        } else {
          root.append(span, zwsp);
        }
      } else {
        // 选区在异常容器（防御）——追加末尾
        root.append(span, zwsp);
      }
      setCaretEndOf(zwsp);
      emitSegments();
    };

    /** 末尾追加文字：末可见字符非空白且非开头时补一个空格防粘连 + 光标到末尾 + 触发 onInputText */
    const insertTextAtEnd = (text: string): void => {
      const root = rootRef.current;
      if (!root || text === '') return;
      let insert = text;
      const last = root.lastChild;
      if (last && last.nodeType === Node.TEXT_NODE) {
        const visible = (last.textContent ?? '').replaceAll(ZWSP, '');
        if (visible.length > 0 && !/\s$/.test(visible)) insert = ` ${text}`;
        (last as Text).appendData(insert);
      } else {
        // 空编辑器，或末节点异常（协议下 pill 后必有 ZWSP 文本节点）——新建文本节点
        root.append(document.createTextNode(insert));
      }
      moveCaretToEnd();
      emitInput();
    };

    /**
     * 用纯文本替换光标前 replaceLen 个字符（2026-11-11 目录钻入）：把触发局部
     * `@shell` 就地重写为 `@shell/`，光标落新文本末尾并补发 onInputText——
     * 上层触发检测据此把菜单过滤词换成目录前缀（菜单保持打开）。
     * 采用整节点 data 重写而非 insertData（jsdom 对 deleteData 后的 insertData
     * 抛 IndexSizeError，真机语义等价且更少 DOM 操作）；选区丢失或光标不在
     * 文本节点时回退 insertTextAtEnd。
     */
    const replaceBeforeCaret = (replaceLen: number, text: string): void => {
      const root = rootRef.current;
      if (!root || text === '') return;
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) {
        insertTextAtEnd(text);
        return;
      }
      const range = sel.getRangeAt(0);
      if (!root.contains(range.startContainer) || range.startContainer.nodeType !== Node.TEXT_NODE) {
        insertTextAtEnd(text);
        return;
      }
      const node = range.startContainer as Text;
      const caretAt = Math.min(range.startOffset, node.data.length);
      const start = Math.max(0, caretAt - replaceLen);
      node.data = `${node.data.slice(0, start)}${text}${node.data.slice(caretAt)}`;
      const caret = document.createRange();
      caret.setStart(node, start + text.length);
      caret.collapse(true);
      sel.removeAllRanges();
      sel.addRange(caret);
      emitInput();
    };

    /**
     * 静默删除光标前 deleteLen 个字符（2026-12-13 Task 11，R1）：
     * 仅同步 onSegmentsChange，不发 onInputText（防止 detectTrigger 误关即将切换的限定菜单）；
     * 若删除后编辑器已无有效内容则清空 DOM 以恢复 :empty 占位符。
     */
    const deleteBeforeCaret = (deleteLen: number): void => {
      const root = rootRef.current;
      if (!root || deleteLen <= 0) return;
      const sel = window.getSelection();
      let handled = false;
      if (sel && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        if (root.contains(range.startContainer)) {
          if (range.startContainer.nodeType === Node.TEXT_NODE) {
            const node = range.startContainer as Text;
            const caretAt = Math.min(range.startOffset, node.data.length);
            const start = Math.max(0, caretAt - deleteLen);
            node.data = `${node.data.slice(0, start)}${node.data.slice(caretAt)}`;
            const caret = document.createRange();
            caret.setStart(node, start);
            caret.collapse(true);
            sel.removeAllRanges();
            sel.addRange(caret);
            handled = true;
          } else if (range.startContainer === root && range.startOffset > 0) {
            const prev = root.childNodes[range.startOffset - 1];
            if (prev !== undefined && prev.nodeType === Node.TEXT_NODE) {
              const pt = prev as Text;
              const take = Math.min(deleteLen, pt.length);
              if (take > 0) pt.deleteData(pt.length - take, take);
              handled = true;
            }
          }
        }
      }
      // 选区丢失防御：若菜单按钮点击导致选区离开编辑区，回退删除末文本节点尾部触发局部
      if (!handled && root.lastChild !== null && root.lastChild.nodeType === Node.TEXT_NODE) {
        const last = root.lastChild as Text;
        const take = Math.min(deleteLen, last.length);
        if (take > 0) last.deleteData(last.length - take, take);
      }
      const segs = getSegments();
      const hasEffective = segs.some(
        (s) => s.type === 'pill' || (s.type === 'text' && s.text !== ''),
      );
      if (!hasEffective) root.textContent = '';
      emitSegments();
    };

    /**
     * 判断当前折叠光标是否位于编辑器全部有效内容的末尾（允许尾部存在 ZWSP）：
     * 仅在末尾时允许把 ArrowRight 交给菜单执行目录钻入，绝不拦截句中右移光标。
     */
    const isCaretAtEnd = (): boolean => {
      const root = rootRef.current;
      const sel = window.getSelection();
      if (!root || !sel || sel.rangeCount === 0) return false;
      const r = sel.getRangeAt(0);
      if (!r.collapsed || !root.contains(r.startContainer)) return false;
      const tail = document.createRange();
      tail.setStart(r.endContainer, r.endOffset);
      tail.setEnd(root, root.childNodes.length);
      const frag = tail.cloneContents();
      if (frag.querySelector('span[data-kind], br') !== null) return false;
      return (frag.textContent ?? '').replaceAll(ZWSP, '') === '';
    };

    const selectPill = (pill: HTMLSpanElement): void => {
      pill.dataset.selected = '1';
      pill.classList.add(...PILL_SELECTED_CLASS.split(' '));
    };

    const clearSelectedPills = (): void => {
      rootRef.current
        ?.querySelectorAll<HTMLSpanElement>('span[data-selected]')
        .forEach((p) => {
          delete p.dataset.selected;
          p.classList.remove(...PILL_SELECTED_CLASS.split(' '));
        });
    };

    const selectedPill = (): HTMLSpanElement | null =>
      rootRef.current?.querySelector<HTMLSpanElement>('span[data-selected]') ?? null;

    /** 删除 pill 连带其后 ZWSP（用户在 ZWSP 后打字时同一节点以 ZWSP 开头——只删首字符） */
    const removePill = (pill: HTMLSpanElement): void => {
      const next = pill.nextSibling;
      if (
        next !== null &&
        next.nodeType === Node.TEXT_NODE &&
        (next.textContent ?? '').startsWith(ZWSP)
      ) {
        (next as Text).deleteData(0, 1);
        if ((next.textContent ?? '') === '') next.remove();
      }
      pill.remove();
    };

    /** 光标是否紧邻 pill 之前（Backspace 目标判定）：
     *  文本节点 offset 0 且 previousSibling 为 pill，或所在文本节点为 pill 后的 ZWSP */
    const pillBeforeCaret = (): HTMLSpanElement | null => {
      const root = rootRef.current;
      const sel = window.getSelection();
      if (!root || !sel || sel.rangeCount === 0) return null;
      const range = sel.getRangeAt(0);
      if (!range.collapsed || !root.contains(range.startContainer)) return null;
      const c = range.startContainer;
      if (c === root) {
        const prev = root.childNodes[range.startOffset - 1] ?? null;
        return isPill(prev) ? prev : null;
      }
      if (c.nodeType === Node.TEXT_NODE) {
        const t = c as Text;
        const atStart = t.textContent === ZWSP || range.startOffset === 0;
        if (atStart && isPill(t.previousSibling)) return t.previousSibling;
      }
      return null;
    };

    const handleInput = (): void => {
      if (composingRef.current) return;
      // 视觉空但 DOM 脏自愈（实测 bug 4，2026-11-05）：Chromium 全选删除后
      // contenteditable 常残留 <br>/<div>/空节点——① data-placeholder 的 :empty
      // 失效（清空后占位符不回归）；② 后续「末尾追加」型插入（按钮选中/import）
      // 落在残留节点之后 = 跳行。<br> 折叠为 '\n' 文本段，纯空白=无有效内容。
      if (rootRef.current && rootRef.current.childNodes.length > 0) {
        const segs = getSegments();
        const hasEffective = segs.some(
          (s) => s.type === 'pill' || (s.type === 'text' && s.text.trim() !== ''),
        );
        if (!hasEffective) rootRef.current.textContent = '';
      }
      emitInput();
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
      // IME 组字守卫（isComposing / keyCode 229 双保险）：一切拦截逻辑跳过
      if (composingRef.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) {
        return;
      }
      // 菜单导航键优先裁决：消费即 preventDefault，未消费落回编辑器默认
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'Tab') {
        if (onNavigate?.(e.key)) {
          e.preventDefault();
          return;
        }
      }
      // 光标位于末尾且无修饰键时的 ArrowRight 交给菜单裁决（目录行钻入），句中光标与修饰键组合不拦截
      if (
        e.key === 'ArrowRight' &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.shiftKey &&
        isCaretAtEnd()
      ) {
        if (onNavigate?.('ArrowRight')) {
          e.preventDefault();
          return;
        }
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault(); // 阻止换行（Shift+Enter 走默认换行）
        onEnter();
        return;
      }
      if (e.key === 'Escape') {
        onEscape();
        return;
      }
      if (e.key === 'Backspace') {
        const pill = pillBeforeCaret();
        if (pill) {
          e.preventDefault();
          if (pill.dataset.selected === '1') {
            removePill(pill); // 第二次：整块删除（连带 ZWSP）
            emitInput(); // DOM 手术不触发原生 input——补发让上层（能力提示行等）即时感知
          } else {
            clearSelectedPills();
            selectPill(pill); // 第一次：仅高亮
          }
        } else {
          clearSelectedPills(); // 普通退格不清高亮会留 stale 选中态
        }
        return;
      }
      if (e.key === 'Delete') {
        const pill = selectedPill();
        if (pill) {
          e.preventDefault();
          removePill(pill);
          emitInput();
        }
      }
    };

    /** clipboardData / dataTransfer 里的图片文件提取（type 前缀判定，无则交还默认行为） */
    const extractImageFiles = (dt: DataTransfer | null): File[] =>
      dt === null ? [] : Array.from(dt.files).filter((f) => f.type.startsWith('image/'));

    const handlePaste = (e: React.ClipboardEvent<HTMLDivElement>): void => {
      if (!onPasteImage) return;
      const files = extractImageFiles(e.clipboardData);
      if (files.length === 0) return;
      e.preventDefault();
      onPasteImage(files);
    };

    const handleDrop = (e: React.DragEvent<HTMLDivElement>): void => {
      const all = Array.from(e.dataTransfer.files);
      if (all.length === 0) return;
      if (onDropFiles) {
        e.preventDefault();
        onDropFiles(all);
        return;
      }
      if (!onPasteImage) return;
      const files = extractImageFiles(e.dataTransfer);
      if (files.length === 0) return;
      e.preventDefault();
      onPasteImage(files);
    };

    const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>): void => {
      const target = e.target as HTMLElement;
      const pill = target.closest<HTMLSpanElement>('span[data-kind]');
      if (pill !== null && rootRef.current?.contains(pill)) {
        clearSelectedPills();
        selectPill(pill);
      } else {
        clearSelectedPills(); // 点击文字区清除选中态
        // 终审 I2：点编辑器=放弃菜单（与清选中态对称）。菜单开着时移动光标
        // （点击 / 方向键均无 input 事件，query 不变）后再选菜单项，
        // insertPill 的 replaceLen 与光标实况失联会静默吞字——点击时关菜单，
        // 「移动光标后选择」无从发生（onEscape 幂等，菜单已关时无副作用）
        onEscape();
      }
    };

    const handleCompositionStart = (): void => {
      composingRef.current = true;
    };

    // Chromium/Electron 事件序是 input(final) → compositionend：final input 到达时
    // composingRef 仍为 true 被 handleInput 跳过，之后不再有 input——若只清标记，
    // IME 回车提交的文本永远不触发检测（实测：中文输入法 @+拼音回车后菜单不过滤，
    // 手删一个字符才生效）。故此处清标记后主动补发 emitInput；即使个别环境
    // compositionend 后还有 final input 再来一次也无害——onInputText →
    // detectTrigger 幂等（同一 beforeCaret → 同一菜单状态）。
    const handleCompositionEnd = (): void => {
      composingRef.current = false;
      emitInput();
    };

    // 省略 deps（每次渲染重建 handle）：回调 props（onEnter 等）闭包永远新鲜，
    // Task 3 每渲染传新函数时不会调到过期闭包
    useImperativeHandle(ref, () => ({
      focus: () => rootRef.current?.focus(),
      moveCaretToEnd,
      insertPill,
      insertTextAtEnd,
      replaceBeforeCaret,
      deleteBeforeCaret,
      getSegments,
      setSegments,
      clear,
    }));

    return (
      <div
        ref={rootRef}
        role="textbox"
        aria-multiline
        aria-label={ariaLabel}
        data-placeholder={placeholder}
        contentEditable={!disabled}
        suppressContentEditableWarning
        className={disabled ? `${ROOT_CLASS} opacity-50` : ROOT_CLASS}
        onInput={handleInput}
        onKeyDown={handleKeyDown}
        onMouseDown={handleMouseDown}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
        onPaste={handlePaste}
        onDrop={handleDrop}
        onDragOver={(e) => e.preventDefault()}
      />
    );
  },
);
