// renderer/src/lib/momo-file-url.test.ts
//
// momo-file:// URL 构造器测试 + 与主进程 protocol.ts 的跨进程契约锁
// （设计 2026-12-25 文件模块优化 §5.7）。
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { MOMO_FILE_SCHEME, MOMO_FILE_HOST, momoFileUrl } from './momo-file-url';

// renderer 是 ESM（无 __dirname）；renderer vitest 的 cwd 是 renderer 根
// （先例 stream.store.test.ts:484）。
const electronProtocolSource = readFileSync(
  path.join(process.cwd(), '../electron/src/main/files/protocol.ts'),
  'utf-8',
);

describe('momoFileUrl（momo-file:// URL 构造器）', () => {
  it('中文与空格逐段 percent 编码', () => {
    expect(momoFileUrl('ws-1', 'docs/中文 图片.png')).toBe(
      'momo-file://workspace/ws-1/docs/%E4%B8%AD%E6%96%87%20%E5%9B%BE%E7%89%87.png',
    );
  });

  it('保留字 # ? 逐段编码（不会被当成 fragment / query 切掉）', () => {
    expect(momoFileUrl('ws-1', 'a#b?c.png')).toBe('momo-file://workspace/ws-1/a%23b%3Fc.png');
  });

  it("丢弃空段与 '.' 段（./ 前缀与 // 折叠）", () => {
    expect(momoFileUrl('ws-1', './docs//x.html')).toBe('momo-file://workspace/ws-1/docs/x.html');
  });

  it('多级相对路径逐段保留', () => {
    expect(momoFileUrl('ws-abc', 'a/b/c.md')).toBe('momo-file://workspace/ws-abc/a/b/c.md');
    expect(momoFileUrl('ws-abc', './/./a/./b.html')).toBe('momo-file://workspace/ws-abc/a/b.html');
  });

  it('编码后的每段可逐段 decode 回原路径（与主进程 decodeSegments 同口径）', () => {
    const url = new URL(momoFileUrl('ws-1', 'docs/中文 图片 #1.png'));
    expect(url.protocol).toBe('momo-file:');
    expect(url.host).toBe(MOMO_FILE_HOST);
    const segments = url.pathname.slice(1).split('/').map((seg) => decodeURIComponent(seg));
    expect(segments).toEqual(['ws-1', 'docs', '中文 图片 #1.png']);
  });

  it('常量字面量自锁：scheme / host 不得单边改值（主进程按字面值解析）', () => {
    expect(MOMO_FILE_SCHEME).toBe('momo-file');
    expect(MOMO_FILE_HOST).toBe('workspace');
  });
});

describe('跨进程契约锁：protocol.ts 与 renderer momo-file-url.ts 同值', () => {
  it('主进程 protocol.ts 的 MOMO_FILE_SCHEME / MOMO_FILE_HOST 与 renderer 常量一致', () => {
    const scheme = electronProtocolSource.match(/export const MOMO_FILE_SCHEME = '([^']+)';/);
    const host = electronProtocolSource.match(/export const MOMO_FILE_HOST = '([^']+)';/);
    expect(scheme).not.toBeNull();
    expect(host).not.toBeNull();
    expect(MOMO_FILE_SCHEME).toBe(scheme![1]);
    expect(MOMO_FILE_HOST).toBe(host![1]);
    // 字面量自锁：主进程与 renderer 一起漂移时上面的镜像锁不会红，这里钉住约定值
    expect(MOMO_FILE_SCHEME).toBe('momo-file');
    expect(MOMO_FILE_HOST).toBe('workspace');
  });
});
