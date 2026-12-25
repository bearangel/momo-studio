// renderer/src/components/editor/SvgPreview.test.tsx
//
// SVG 预览测试（设计 2026-12-25 文件模块优化 §5.10 / §5.14）：
// content → Blob → URL.createObjectURL → img；内容更新重建并 revoke 旧 URL；
// 卸载 revoke；onError 失败态「SVG 无法显示」+ 路径；改 content 后失败态复位。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { SvgPreview } from './SvgPreview';

const createObjectURL = vi.fn((_blob: Blob) => 'blob:svg-1');
const revokeObjectURL = vi.fn();
let origCreate: typeof URL.createObjectURL;
let origRevoke: typeof URL.revokeObjectURL;

beforeEach(() => {
  origCreate = URL.createObjectURL;
  origRevoke = URL.revokeObjectURL;
  URL.createObjectURL = createObjectURL as unknown as typeof URL.createObjectURL;
  URL.revokeObjectURL = revokeObjectURL as unknown as typeof URL.revokeObjectURL;
  createObjectURL.mockClear();
  createObjectURL.mockImplementation(() => 'blob:svg-1');
  revokeObjectURL.mockClear();
});

afterEach(() => {
  // 先卸载组件（effect cleanup 还需要 URL.revokeObjectURL），再还原原始实现
  cleanup();
  if (origCreate === undefined) delete (URL as { createObjectURL?: unknown }).createObjectURL;
  else URL.createObjectURL = origCreate;
  if (origRevoke === undefined) delete (URL as { revokeObjectURL?: unknown }).revokeObjectURL;
  else URL.revokeObjectURL = origRevoke;
});

describe('SvgPreview', () => {
  it('img 的 src 为 createObjectURL 返回的 blob URL，按 image/svg+xml 建 Blob', () => {
    render(<SvgPreview content="<svg></svg>" filePath="icon.svg" />);
    const img = screen.getByRole('img');
    expect(img.getAttribute('src')).toBe('blob:svg-1');
    expect(img.getAttribute('alt')).toBe('icon.svg');
    expect(img.className).toContain('object-contain');
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    const call = createObjectURL.mock.calls[0];
    expect(call).toBeDefined();
    const blob = call![0];
    expect(blob.type).toBe('image/svg+xml');
    expect(blob.size).toBe('<svg></svg>'.length);
  });

  it('content 变化时 revoke 旧 URL 并换用新 URL', () => {
    const { rerender } = render(<SvgPreview content="<svg>1</svg>" filePath="icon.svg" />);
    expect(screen.getByRole('img').getAttribute('src')).toBe('blob:svg-1');
    createObjectURL.mockReturnValueOnce('blob:svg-2');
    rerender(<SvgPreview content="<svg>2</svg>" filePath="icon.svg" />);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:svg-1');
    expect(screen.getByRole('img').getAttribute('src')).toBe('blob:svg-2');
    expect(createObjectURL).toHaveBeenCalledTimes(2);
  });

  it('卸载时 revoke 当前 URL', () => {
    const { unmount } = render(<SvgPreview content="<svg></svg>" filePath="icon.svg" />);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:svg-1');
  });

  it('onError 显示失败态「SVG 无法显示」与路径，改 content 后复位', () => {
    const { rerender, container } = render(
      <SvgPreview content="<svg>bad</svg>" filePath="assets/坏图.svg" />,
    );
    fireEvent.error(screen.getByRole('img'));
    expect(screen.getByText('SVG 无法显示')).toBeInTheDocument();
    expect(screen.getByText('assets/坏图.svg')).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();

    rerender(<SvgPreview content="<svg>good</svg>" filePath="assets/坏图.svg" />);
    expect(screen.queryByText('SVG 无法显示')).toBeNull();
    expect(container.querySelector('img')).not.toBeNull();
  });
});
