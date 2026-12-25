// renderer/src/components/im/MarkdownBody.tsx
//
// 消息正文统一渲染入口（spec 方案二收敛点）：MessageBubble / AgentStreamBubble /
// ThinkingSection 调用点共用——SafeAnchor 链接拦截、
// CodeBlock 代码块、表格滚动容器全调用点一致，杜绝「修了这处漏那处」。
//
// 块级/行内 code 判定：覆写 pre 组件（块级代码由 CodeBlock 接管，直接消费
// hast 节点），code 组件只对行内代码生效——规避 react-markdown v10 移除
// inline prop 后的 className 误判问题。
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { memo } from 'react';
import type { AnchorHTMLAttributes, ImgHTMLAttributes, MouseEvent, ReactNode } from 'react';
import type { Element } from 'hast';
import { CodeBlock } from './CodeBlock';
import { momoFileUrl } from '../../lib/momo-file-url';
import { resolveWorkspaceRelative } from '../../lib/workspace-relative';

/** 文件预览上下文（仅 MarkdownPreview 传入）：覆写 img / a，缺省不传走现状 */
export interface MarkdownFileContext {
  workspaceId: string;
  filePath: string;
  onOpenFile: (workspaceId: string, relPath: string) => void;
}

/** 协议/scheme 判定：`data:` / `blob:` / `http:` 等与原样渲染分支共用 */
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

/**
 * S2 链接拦截：统一 preventDefault + window.open → 主进程 setWindowOpenHandler
 * 拒绝新窗口并转 shell.openExternal 走系统浏览器。
 */
export function SafeAnchor(props: AnchorHTMLAttributes<HTMLAnchorElement>): JSX.Element {
  const { href, children, target: _target, rel: _rel, onClick: _onClick, ...rest } = props;
  const handleClick = (event: MouseEvent<HTMLAnchorElement>): void => {
    event.preventDefault();
    if (typeof href === 'string' && href.length > 0) {
      window.open(href, '_blank', 'noopener,noreferrer');
    }
  };
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" onClick={handleClick} {...rest}>
      {children as ReactNode}
    </a>
  );
}

/** 从 hast 节点递归提取纯文本 */
function hastText(node: Element): string {
  let out = '';
  for (const child of node.children) {
    if (child.type === 'text') out += child.value;
    else if (child.type === 'element') out += hastText(child);
  }
  return out;
}

/** 从 pre 的 hast 节点提取 code 子元素的语言标注与代码文本 */
function extractCode(node: Element): { code: string; lang: string } {
  const codeEl = node.children.find(
    (c): c is Element => c.type === 'element' && c.tagName === 'code',
  );
  if (codeEl === undefined) return { code: hastText(node), lang: '' };
  const cls = codeEl.properties?.className;
  const langClass = Array.isArray(cls)
    ? cls.find((c): c is string => typeof c === 'string' && c.startsWith('language-'))
    : undefined;
  return {
    code: hastText(codeEl),
    lang: langClass !== undefined ? langClass.slice('language-'.length) : '',
  };
}

type MarkdownAnchorProps = AnchorHTMLAttributes<HTMLAnchorElement> & { node?: Element };
type MarkdownImageProps = ImgHTMLAttributes<HTMLImageElement> & { node?: Element };

/** decodeURIComponent 成功则用解码结果；畸形编码（如孤立 %）保持原样 */
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** 拆路径与 ?query/#fragment（解码只作用于路径部分，查询 / 片段原样保留） */
function splitPathSuffix(value: string): { path: string; suffix: string } {
  const cut = value.search(/[?#]/);
  if (cut === -1) return { path: value, suffix: '' };
  return { path: value.slice(0, cut), suffix: value.slice(cut) };
}

/**
 * fileContext 下的图片：scheme / protocol-relative 原样；绝对路径不渲染；
 * 相对路径解码一次（上游 mdast-util-to-hast 的 normalizeUri 先把非 ASCII percent-encode，
 * 作者手写的 %XX 也在这里还原）后落回工作空间 → momoFileUrl 再单次编码。
 */
function FileContextImage({
  fileContext,
  src,
  alt,
  title,
  node: _node,
  ...rest
}: MarkdownImageProps & { fileContext: MarkdownFileContext }): JSX.Element | null {
  if (typeof src !== 'string' || src.length === 0) return null;
  if (SCHEME_RE.test(src) || src.startsWith('//')) {
    return <img src={src} alt={alt} title={title} {...rest} />;
  }
  if (src.startsWith('/')) return null;
  const { path } = splitPathSuffix(src);
  const decodedPath = safeDecode(path);
  const resolved = resolveWorkspaceRelative(fileContext.filePath, decodedPath);
  if (resolved === null) return null;
  return (
    <img
      src={momoFileUrl(fileContext.workspaceId, resolved)}
      alt={alt}
      title={title}
      {...rest}
    />
  );
}

/**
 * fileContext 下的链接：# 锚点不拦截（fragment 解码还原成与标题 slug id 同字面）、
 * http(s)/mailto 走 SafeAnchor、相对路径解码一次后调 onOpenFile、其它只 preventDefault。
 */
function FileContextAnchor({
  fileContext,
  href,
  children,
  node: _node,
  ...rest
}: MarkdownAnchorProps & { fileContext: MarkdownFileContext }): JSX.Element {
  const { workspaceId, filePath, onOpenFile } = fileContext;
  if (typeof href === 'string' && href.startsWith('#')) {
    // 上游 normalizeUri 会把 `#跳转目标` 编码成 `#%E8…`；解码后 href 与标题 id 同为字面文本
    const decodedHref = `#${safeDecode(href.slice(1))}`;
    return (
      <a href={decodedHref} {...rest}>
        {children as ReactNode}
      </a>
    );
  }
  if (typeof href === 'string' && /^(https?:|mailto:)/i.test(href)) {
    return (
      <SafeAnchor href={href} {...rest}>
        {children as ReactNode}
      </SafeAnchor>
    );
  }
  let resolved: string | null = null;
  let renderHref: string | undefined = href;
  if (typeof href === 'string') {
    const { path, suffix } = splitPathSuffix(href);
    // 带 scheme 的路径不解码（javascript: 已被 urlTransform 清空；其它 scheme 解析为 null 只拦截）
    const decodedPath = SCHEME_RE.test(path) ? path : safeDecode(path);
    if (SCHEME_RE.test(decodedPath) || decodedPath.startsWith('//') || decodedPath.length === 0) {
      // 解码后出现 scheme / 协议相对 / 空路径：不渲染解码后的 href——urlTransform 只在原始串上
      // 做 scheme 检查，解码会把已清掉的危险 scheme（如 javascript%3A）重新带回 DOM，
      // 非主键点击会被 Electron 的 setWindowOpenHandler 转给 shell.openExternal
      renderHref = undefined;
      resolved = null;
    } else {
      renderHref = `${decodedPath}${suffix}`;
      resolved = resolveWorkspaceRelative(filePath, decodedPath);
    }
  }
  return (
    <a
      href={renderHref}
      {...rest}
      onClick={(event: MouseEvent<HTMLAnchorElement>) => {
        event.preventDefault();
        if (resolved !== null) onOpenFile(workspaceId, resolved);
      }}
    >
      {children as ReactNode}
    </a>
  );
}

/**
 * react-markdown 默认 urlTransform 会清空 data: / blob:；fileContext 下对图片 src 放行。
 * 相对路径与 #fragment 按默认策略原样放行、javascript: 等危险 scheme 仍由默认策略清空；
 * 注意上游 mdast-util-to-hast 的 normalizeUri 会先把非 ASCII 字符 percent-encode，
 * 还原由 FileContextImage / FileContextAnchor 收到 URL 后做一次 decode 完成。
 */
function fileContextUrlTransform(value: string, key: string): string {
  if (key === 'src' && /^(data:|blob:)/i.test(value)) return value;
  return defaultUrlTransform(value);
}

interface MdNode {
  type: string;
  value?: string;
  alt?: string;
  depth?: number;
  children?: MdNode[];
  data?: { hProperties?: Record<string, unknown> };
}

/** 取 mdast 节点纯文本（标题 slug 用） */
function mdastText(node: MdNode): string {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value ?? '';
  if (node.type === 'image') return node.alt ?? '';
  return (node.children ?? []).map(mdastText).join('');
}

/** 标题 slug（GFM / GitHub 常见规则）：trim → 小写 → 去标点（保留字母 / 数字 / 中文 / 空格 / - / _）→ 空格换 - */
function headingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

/** remark 插件：给标题写唯一 slug id（同文档内重复标题按 -1 / -2 递增）到 data.hProperties.id */
function remarkHeadingIds(): (tree: unknown) => void {
  return (tree: unknown): void => {
    const seen = new Map<string, number>();
    const used = new Set<string>();
    const visit = (node: MdNode): void => {
      if (node.type === 'heading' && typeof node.depth === 'number') {
        const base = headingSlug(mdastText(node));
        let suffix = seen.get(base) ?? 0;
        let id = suffix === 0 ? base : `${base}-${suffix}`;
        // 与既有显式同名标题（如 `A` + `A-1` + 再一个 `A`）冲突时继续递增
        while (used.has(id)) {
          suffix += 1;
          id = `${base}-${suffix}`;
        }
        seen.set(base, suffix + 1);
        used.add(id);
        node.data = {
          ...node.data,
          hProperties: { ...(node.data?.hProperties ?? {}), id },
        };
        return;
      }
      for (const child of node.children ?? []) visit(child);
    };
    visit(tree as MdNode);
  };
}

interface Props {
  children: string;
  /** 流式性能保护：true 时代码块纯文本渲染（流式中的活跃段传 true） */
  deferHighlight?: boolean;
  /** 缺省 'chat'（现状逐字不变）；'document'：外层 'md-body md-document overflow-hidden min-w-0'（不套聊天的紧凑段落规则） */
  variant?: 'chat' | 'document';
  /** 仅提供时覆写 img / a；缺省走现状组件表 */
  fileContext?: MarkdownFileContext;
}

/**
 * A3 Markdown 减负第一层（spec 2026-12-13 §2.4 A3；原 P1 设计 §3.3 逐字
 * 沿用）：React.memo——聊天调用点的 props 仍为原始值（content 字符串 +
 * deferHighlight 布尔），同内容重渲染不再重复 parse；文件预览的 fileContext
 * 由 MarkdownPreview useMemo 稳定引用。防重渲染不防重挂（重挂的懒水合归
 * LazyMarkdownBody）。命名导出保持——全部既有调用点与测试 mock 不改。
 */
export const MarkdownBody = memo(function MarkdownBody({
  children,
  deferHighlight,
  variant = 'chat',
  fileContext,
}: Props) {
  const components: Components = {
    a:
      fileContext !== undefined
        ? (props) => <FileContextAnchor fileContext={fileContext} {...props} />
        : SafeAnchor,
    pre: ({ node }) => {
      if (node === undefined) return <pre>{children}</pre>;
      const { code, lang } = extractCode(node);
      return <CodeBlock code={code.replace(/\n$/, '')} lang={lang} deferHighlight={deferHighlight} />;
    },
    table: ({ children: tableChildren }) => (
      <div className="md-table-wrap">
        <table>{tableChildren}</table>
      </div>
    ),
  };
  if (fileContext !== undefined) {
    components.img = (props) => <FileContextImage fileContext={fileContext} {...props} />;
  }
  const className =
    variant === 'document'
      ? 'md-body md-document overflow-hidden min-w-0'
      : 'md-body overflow-hidden min-w-0 [&_p]:my-0 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0';
  // 标题 slug id 只在文件预览（document 或 fileContext）生效；缺省 chat 调用方 DOM 不变
  const remarkPlugins =
    variant === 'document' || fileContext !== undefined
      ? [remarkGfm, remarkHeadingIds]
      : [remarkGfm];
  return (
    <div className={className}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        components={components}
        urlTransform={fileContext !== undefined ? fileContextUrlTransform : undefined}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
});
