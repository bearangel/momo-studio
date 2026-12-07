// electron/tests/agent/tools/background-output.test.ts
//
// 验证 bash 后台命令两种输出源的统一读取接口（BgStream）：
//   - createMemoryTail：到点转后台的命令沿用管道——数据推进内存，保留
//     「未读新输出」（readNew 消费，超出上限丢最旧的并留 note）与
//     「最近窗口」（detectWindow 查询，不受读进度影响）
//   - createFileTail：显式后台的命令直接写日志文件——按「已读字节数」游标续读，
//     文件比游标小（被清零触发滚动上限）时游标复位并留 note
//   - readFileHead：读文件头部，最多 maxChars 个 UTF-16 码元，多字节字符不在中间截断
//
// 保真度要点（momo-test-rules）：
//   - 全程真实 Buffer 与真实临时文件（os.tmpdir() 下 mkdtempSync，用完删除），
//     不 mock 文件系统——游标续读、清零复位、字节边界都是真实 fs 行为
//   - 多字节用例手写 UTF-8 字节序列（0xe4 0xb8 0xad = 「中」），锁的是
//     解码器跨数据块拼接，不是字符串拼接
//   - note 的交付语义是「跟着下一次带回内容的读取一起交付、交付一次就清掉」，
//     所以涉及 note 的断言与 text 断言取自同一次 readNew

import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createFileTail,
  createMemoryTail,
  readFileHead,
} from '../../../src/main/agent/tools/background-output';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'momo-bg-output-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('createMemoryTail', () => {
  it('分块推入后一次读出；读完再读为空', () => {
    const t = createMemoryTail(10);
    t.push(Buffer.from('he'));
    t.push(Buffer.from('llo'));
    expect(t.readNew(10)).toEqual({ text: 'hello', hasMore: false, note: null });
    expect(t.hasUnread()).toBe(false);
    expect(t.readNew(10).text).toBe('');
  });

  it('多字节字符跨数据块不乱码', () => {
    const t = createMemoryTail(10);
    // 「中」的 UTF-8 是 e4 b8 ad（任务书原稿写 e3 b8 ad 是笔误——那是另一个字「㸭」）
    t.push(Buffer.from([0xe4]));
    t.push(Buffer.from([0xb8, 0xad]));
    expect(t.readNew(10).text).toBe('中');
  });

  it('end 冲出不完整尾字节不抛', () => {
    const t = createMemoryTail(10);
    t.push(Buffer.from([0xe3]));
    expect(() => t.end()).not.toThrow();
  });

  it('超过上限丢最旧的并说明', () => {
    const t = createMemoryTail(10);
    t.push(Buffer.from('a'.repeat(25)));
    // note 与 text 来自同一次 readNew（说明跟着带回内容的读取交付）
    const r = t.readNew(10);
    expect(r.note).toContain('已丢弃');
    expect(r.text).toBe('a'.repeat(10));
  });

  it('readNew 按上限分次交付', () => {
    const t = createMemoryTail(10);
    t.push(Buffer.from('abcde'));
    expect(t.readNew(3)).toMatchObject({ text: 'abc', hasMore: true });
    expect(t.readNew(10)).toMatchObject({ text: 'de', hasMore: false });
  });

  it('detectWindow 取最近窗口；读走未读输出后仍查得到', () => {
    const t = createMemoryTail(10);
    t.push(Buffer.from('abcdef'));
    expect(t.detectWindow(4)).toBe('cdef');
    t.readNew(10);
    expect(t.detectWindow(4)).toBe('cdef');
  });
});

describe('createFileTail', () => {
  it('游标续读', () => {
    const file = join(dir, 'bg.log');
    writeFileSync(file, 'hello world', 'utf8');
    const t = createFileTail(file);
    expect(t.readNew(5)).toMatchObject({ text: 'hello', hasMore: true });
    expect(t.readNew(100)).toMatchObject({ text: ' world', hasMore: false });
    expect(t.hasUnread()).toBe(false);
  });

  it('文件被清零后游标复位', () => {
    const file = join(dir, 'bg.log');
    writeFileSync(file, 'hello', 'utf8');
    const t = createFileTail(file);
    expect(t.readNew(5).text).toBe('hello');
    truncateSync(file, 0);
    writeFileSync(file, 'z', 'utf8');
    // note 与 text 来自同一次 readNew（说明跟着带回内容的读取交付）
    const r = t.readNew(10);
    expect(r.text).toBe('z');
    expect(r.note).toContain('滚动上限');
  });

  it('detectWindow 读文件末尾，不把多字节字符截成半个', () => {
    const file = join(dir, 'bg.log');
    writeFileSync(file, '中文中文中文', 'utf8');
    const t = createFileTail(file);
    expect(t.detectWindow(3)).toBe('文中文');
  });
});

describe('readFileHead', () => {
  it('按上限截断，多字节不产生半个字符', () => {
    const file = join(dir, 'bg.log');
    writeFileSync(file, '中文中文中文', 'utf8');
    expect(readFileHead(file, 4)).toEqual({ text: '中文中文', truncated: true });
    expect(readFileHead(file, 100)).toEqual({ text: '中文中文中文', truncated: false });
  });
});
