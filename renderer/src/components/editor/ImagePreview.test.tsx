// renderer/src/components/editor/ImagePreview.test.tsx
//
// 图片预览测试（设计 2026-12-25 文件模块优化 §5.10 / §5.14）：
// src 为 momoFileUrl 编码结果；onError 显示失败态「图片无法加载」+ 路径。
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ImagePreview } from './ImagePreview';
import { momoFileUrl } from '../../lib/momo-file-url';

describe('ImagePreview', () => {
  it('img 的 src 为 momoFileUrl 编码结果、alt 为 filePath', () => {
    render(<ImagePreview workspaceId="ws-1" filePath="assets/图.png" />);
    const img = screen.getByRole('img');
    expect(img.getAttribute('src')).toBe(momoFileUrl('ws-1', 'assets/图.png'));
    expect(img.getAttribute('src')).toBe(
      'momo-file://workspace/ws-1/assets/%E5%9B%BE.png',
    );
    expect(img.getAttribute('alt')).toBe('assets/图.png');
    expect(img.className).toContain('max-w-full');
    expect(img.className).toContain('max-h-full');
    expect(img.className).toContain('object-contain');
  });

  it('onError 显示失败态「图片无法加载」与路径', () => {
    const { container } = render(
      <ImagePreview workspaceId="ws-1" filePath="assets/图.png" />,
    );
    fireEvent.error(screen.getByRole('img'));
    expect(screen.getByText('图片无法加载')).toBeInTheDocument();
    expect(screen.getByText('assets/图.png')).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
  });

  it('失败态使用 ImageOff 图标，外层为居中容器', () => {
    const { container } = render(
      <ImagePreview workspaceId="ws-1" filePath="assets/图.png" />,
    );
    fireEvent.error(screen.getByRole('img'));
    const wrapper = container.querySelector('[data-testid="image-preview"]');
    expect(wrapper).not.toBeNull();
    expect(wrapper!.className).toContain('bg-canvas');
    expect(wrapper!.className).toContain('p-6');
    expect(wrapper!.querySelector('svg')).not.toBeNull();
  });

  it('换 filePath / workspaceId 后失败态复位并显示新图', () => {
    const { rerender, container } = render(
      <ImagePreview workspaceId="ws-1" filePath="assets/坏图.png" />,
    );
    fireEvent.error(screen.getByRole('img'));
    expect(screen.getByText('图片无法加载')).toBeInTheDocument();

    rerender(<ImagePreview workspaceId="ws-1" filePath="assets/好图.png" />);
    expect(screen.queryByText('图片无法加载')).toBeNull();
    const img = screen.getByRole('img');
    expect(img.getAttribute('src')).toBe('momo-file://workspace/ws-1/assets/%E5%A5%BD%E5%9B%BE.png');
    expect(img.getAttribute('alt')).toBe('assets/好图.png');

    fireEvent.error(img);
    expect(screen.getByText('图片无法加载')).toBeInTheDocument();
    rerender(<ImagePreview workspaceId="ws-2" filePath="assets/好图.png" />);
    expect(screen.queryByText('图片无法加载')).toBeNull();
    expect(container.querySelector('img')!.getAttribute('src')).toBe(
      'momo-file://workspace/ws-2/assets/%E5%A5%BD%E5%9B%BE.png',
    );
  });
});
