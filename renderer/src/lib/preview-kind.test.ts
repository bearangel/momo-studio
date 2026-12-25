// renderer/src/lib/preview-kind.test.ts
//
// 预览类型判定单源测试 + 与主进程 ipc.handlers.ts 的 IMAGE_EXTENSIONS 跨进程契约锁
// （设计 2026-12-25 文件模块优化 §5.5 / §5.6）。
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { IMAGE_EXTENSIONS, previewKindOf } from './preview-kind';

// renderer 是 ESM（无 __dirname）；renderer vitest 的 cwd 是 renderer 根
// （先例 stream.store.test.ts:484）。
const electronIpcHandlersSource = readFileSync(
  path.join(process.cwd(), '../electron/src/main/files/ipc.handlers.ts'),
  'utf-8',
);

describe('previewKindOf（末段文件名扩展名 → 预览类型，大小写不敏感）', () => {
  it('Markdown：md / markdown', () => {
    expect(previewKindOf('README.MD')).toBe('markdown');
    expect(previewKindOf('notes.markdown')).toBe('markdown');
    expect(previewKindOf('docs/说明.md')).toBe('markdown');
  });

  it('HTML：html / htm', () => {
    expect(previewKindOf('docs/a.html')).toBe('html');
    expect(previewKindOf('index.HTM')).toBe('html');
  });

  it('SVG', () => {
    expect(previewKindOf('icon.svg')).toBe('svg');
    expect(previewKindOf('assets/logo.SVG')).toBe('svg');
  });

  it('图片扩展名全部归 image（IMAGE_EXTENSIONS 逐项、大小写不敏感）', () => {
    for (const ext of IMAGE_EXTENSIONS) {
      expect(previewKindOf(`photo.${ext}`)).toBe('image');
      expect(previewKindOf(`photo.${ext.toUpperCase()}`)).toBe('image');
    }
    expect(previewKindOf('photo.JPG')).toBe('image');
    expect(previewKindOf('dir/pic.avif')).toBe('image');
  });

  it('其它扩展名与无扩展名 → undefined', () => {
    expect(previewKindOf('a.tar.gz')).toBeUndefined();
    expect(previewKindOf('Makefile')).toBeUndefined();
    expect(previewKindOf('.md')).toBeUndefined();
    expect(previewKindOf('notes.txt')).toBeUndefined();
    expect(previewKindOf('script.ts')).toBeUndefined();
    expect(previewKindOf('')).toBeUndefined();
    expect(previewKindOf('dir.svgz')).toBeUndefined();
  });

  it("只认末段文件名：目录名里的扩展名不算，'.' 落在首字符视为无扩展名", () => {
    expect(previewKindOf('dir.md/file')).toBeUndefined();
    expect(previewKindOf('a/.md')).toBeUndefined();
    expect(previewKindOf('.hidden.md')).toBe('markdown');
  });

  it('兼容 Windows 反斜杠分隔符（取末段为准，与主进程 imageExtensionOf 同口径）', () => {
    expect(previewKindOf('C:\\docs\\a.HTML')).toBe('html');
    expect(previewKindOf('C:\\docs\\photo.JPG')).toBe('image');
  });
});

describe('IMAGE_EXTENSIONS 字面量与跨进程契约锁', () => {
  it('字面值锁定（设计 §5.5 表格）', () => {
    expect(IMAGE_EXTENSIONS).toEqual([
      'png',
      'jpg',
      'jpeg',
      'gif',
      'webp',
      'bmp',
      'ico',
      'avif',
    ]);
  });

  it('主进程 ipc.handlers.ts 的 IMAGE_EXTENSIONS 与 renderer 同序同值', () => {
    const block = electronIpcHandlersSource.match(
      /export const IMAGE_EXTENSIONS(?::[^=]+)?\s*=\s*\[([\s\S]*?)\];/,
    );
    expect(block).not.toBeNull();
    const body = block![1] ?? '';
    const mainExtensions = [...body.matchAll(/'([^']*)'/g)].map((m) => m[1] ?? '');
    expect(mainExtensions).toEqual(IMAGE_EXTENSIONS);
  });
});
