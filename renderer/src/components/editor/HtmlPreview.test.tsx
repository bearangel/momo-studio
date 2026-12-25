// renderer/src/components/editor/HtmlPreview.test.tsx
//
// HTML 预览测试（设计 2026-12-25 文件模块优化 §5.8）：
// sandbox 属性精确等于 allow-scripts（无 allow-same-origin 等）、
// src 为 momo-file 协议编码 URL、reloadKey 经 data-reload-key 暴露。
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { HtmlPreview } from './HtmlPreview';
import { momoFileUrl } from '../../lib/momo-file-url';

describe('HtmlPreview', () => {
  it('iframe 的 sandbox 精确为 allow-scripts，不含 allow-same-origin', () => {
    render(<HtmlPreview workspaceId="ws-1" filePath="docs/页面.html" reloadKey={0} />);
    const iframe = screen.getByTestId('html-preview');
    expect(iframe.tagName).toBe('IFRAME');
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin');
  });

  it('src 为 momoFileUrl 编码结果、title 为 filePath', () => {
    render(<HtmlPreview workspaceId="ws-1" filePath="docs/页面.html" reloadKey={0} />);
    const iframe = screen.getByTestId('html-preview');
    expect(iframe.getAttribute('src')).toBe(momoFileUrl('ws-1', 'docs/页面.html'));
    expect(iframe.getAttribute('src')).toBe(
      'momo-file://workspace/ws-1/docs/%E9%A1%B5%E9%9D%A2.html',
    );
    expect(iframe.getAttribute('title')).toBe('docs/页面.html');
    expect(iframe.className).toContain('h-full');
    expect(iframe.className).toContain('w-full');
    expect(iframe.className).toContain('border-0');
  });

  it('reloadKey 反映到 data-reload-key', () => {
    const { rerender, container } = render(
      <HtmlPreview workspaceId="ws-1" filePath="docs/页面.html" reloadKey={0} />,
    );
    expect(container.querySelector('iframe')!.getAttribute('data-reload-key')).toBe('0');
    rerender(<HtmlPreview workspaceId="ws-1" filePath="docs/页面.html" reloadKey={1} />);
    const iframe = container.querySelector('iframe')!;
    expect(iframe.getAttribute('data-reload-key')).toBe('1');
  });

  it('reloadKey 变化时 iframe 重建为新节点，不变时复用同一节点', () => {
    const { rerender, container } = render(
      <HtmlPreview workspaceId="ws-1" filePath="docs/页面.html" reloadKey={0} />,
    );
    const first = container.querySelector('iframe')!;
    rerender(<HtmlPreview workspaceId="ws-1" filePath="docs/页面.html" reloadKey={0} />);
    expect(container.querySelector('iframe')).toBe(first);
    rerender(<HtmlPreview workspaceId="ws-1" filePath="docs/页面.html" reloadKey={1} />);
    const second = container.querySelector('iframe')!;
    expect(second).not.toBe(first);
    expect(second.getAttribute('data-reload-key')).toBe('1');
  });
});
