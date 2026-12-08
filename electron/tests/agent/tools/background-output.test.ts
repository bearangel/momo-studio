// electron/tests/agent/tools/background-output.test.ts
//
// 验证 bash 后台命令两种输出源的统一读取接口（BgStream）：
//   - createMemoryTail：到点转后台的命令沿用管道——数据推进内存，保留
//     「未读新输出」（readNew 消费，超出上限丢最旧的并留 note）与
//     「最近窗口」（detectWindow 查询，不受读进度影响）
//   - createFileTail：显式后台的命令直接写日志文件——按「已读字节数」游标续读，
//     游标按实际消费的字节数推进（日志是 stdout 的原始字节，无效字节不解成宽码元
//     反推游标）；文件比游标小（被清零触发滚动上限）时游标复位并留说明
//   - readFileHead：读文件头部，最多 maxChars 个 UTF-16 码元，多字节字符不在中间截断
//
// 读取契约（评审修复后）：hasUnread() / hasMore 只在「还有可交付的完整字符」时为
// true——只剩残缺尾字节（写入停在半个字符上）时都是 false；空读取不等于没有未读，
// 调用方有没有新输出一律问 hasUnread()。
//
// 保真度要点（momo-test-rules）：
//   - 全程真实 Buffer 与真实临时文件（os.tmpdir() 下 mkdtempSync，用完删除），
//     不 mock 文件系统——游标续读、清零复位、字节边界都是真实 fs 行为
//   - 多字节 / 无效字节用例手写字节序列（0xe4 0xb8 0xad = 「中」；0xff 是非法
//     UTF-8 字节），锁的是解码器跨数据块拼接与字节游标，不是字符串拼接
//   - note 的交付语义是「跟着下一次带回内容的读取一起交付、交付一次就清」，
//     所以涉及 note 的断言与 text 断言取自同一次 readNew

import { appendFileSync, chmodSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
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

// chmod 语义（win32 无完整权限位、root 越权）不可造的用例用 itEacc 跳过——汇总行
// 如实显示 skipped，而不是在体内早退成「pass」（2026-12-08 整分支复审改准）
const itEacc =
  process.platform !== 'win32' && !(typeof process.getuid === 'function' && process.getuid() === 0)
    ? it
    : it.skip;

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
    t.push(Buffer.from([0xe4]));
    expect(() => t.end()).not.toThrow();
    expect(t.readNew(10).text).toBe('\uFFFD'); // 冲出的残字节解成替换符交付，不再留在解码器手里
  });

  it('多次溢出只有一句说明（丢弃字节数累计更新、句子不叠加）', () => {
    const t = createMemoryTail(10);
    t.push(Buffer.from('a'.repeat(25))); // 溢出一次：丢 15 字节
    expect(t.readNew(10).note).toBe('（更早的约 15 字节输出已丢弃）');
    t.push(Buffer.from('b'.repeat(25))); // 再溢出一次：累计丢 30 字节
    const r = t.readNew(10);
    expect(r.note).toBe('（更早的约 30 字节输出已丢弃）'); // 计数累计成一句，不逐次叠句
    expect(r.note?.split('（更早的').length).toBe(2); // 只有句首一处「（更早的」——没有第二句
  });

  it('超过上限丢最旧的并说明（按累计字节数生成一句）', () => {
    const t = createMemoryTail(10);
    t.push(Buffer.from('a'.repeat(25)));
    // note 与 text 来自同一次 readNew（说明跟着带回内容的读取交付）
    const r = t.readNew(10);
    expect(r.note).toBe('（更早的约 15 字节输出已丢弃）');
    expect(r.text).toBe('a'.repeat(10));
  });

  it('readNew 按上限分次交付', () => {
    const t = createMemoryTail(10);
    t.push(Buffer.from('abcde'));
    expect(t.readNew(3)).toMatchObject({ text: 'abc', hasMore: true });
    expect(t.readNew(10)).toMatchObject({ text: 'de', hasMore: false });
  });

  it('推入半个字符时 hasUnread 是 false，补齐后变 true', () => {
    const t = createMemoryTail(10);
    t.push(Buffer.from([0xe4]));
    expect(t.hasUnread()).toBe(false);
    t.push(Buffer.from([0xb8, 0xad]));
    expect(t.hasUnread()).toBe(true);
    expect(t.readNew(10).text).toBe('中');
  });

  it('detectWindow 取最近窗口；读走未读输出后仍查得到', () => {
    const t = createMemoryTail(10);
    t.push(Buffer.from('abcdef'));
    expect(t.detectWindow(4)).toBe('cdef');
    t.readNew(10);
    expect(t.detectWindow(4)).toBe('cdef');
  });

  it('seedWindow 只进检测窗口：readNew 读不到、hasUnread 不变；与后续 push 的输出同窗可见', () => {
    const t = createMemoryTail(64);
    t.seedWindow('Permission denied');
    expect(t.detectWindow(64)).toContain('Permission denied');
    expect(t.hasUnread()).toBe(false);
    expect(t.readNew(10).text).toBe('');
    t.push(Buffer.from('ok'));
    expect(t.detectWindow(64)).toContain('Permission denied');
    expect(t.detectWindow(64)).toContain('ok');
    expect(t.readNew(10).text).toBe('ok'); // 种子不占未读区：push 的输出才可读
  });

  it('seedWindow：空串 no-op；超过 capChars 只留最近窗口', () => {
    const t = createMemoryTail(4);
    t.seedWindow(''); // 空串 no-op（不抛、窗口不变）
    t.seedWindow('abcdefgh'); // 8 码元超 capChars 4 → 只留最近 4 个
    expect(t.detectWindow(4)).toBe('efgh');
    expect(t.hasUnread()).toBe(false); // 种子不进未读区
  });

  it('说明只交付一次：带说明的读取之后，再读 note 是 null', () => {
    const t = createMemoryTail(10);
    t.push(Buffer.from('a'.repeat(25)));
    expect(t.readNew(10).note).toBe('（更早的约 15 字节输出已丢弃）');
    expect(t.readNew(10).note).toBeNull();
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

  it('游标按字节走：读到多字节字符不截半个', () => {
    const file = join(dir, 'bg.log');
    writeFileSync(file, '中文ab', 'utf8');
    const t = createFileTail(file);
    expect(t.readNew(3)).toMatchObject({ text: '中文a', hasMore: true });
    expect(t.readNew(10)).toMatchObject({ text: 'b', hasMore: false });
    expect(t.hasUnread()).toBe(false);
  });

  it('文件尾停在半个字符上：不算未读，补齐后可读', () => {
    const file = join(dir, 'bg.log');
    writeFileSync(file, Buffer.from([0x61, 0x62, 0xe4, 0xb8])); // 'ab' + 半个「中」
    const t = createFileTail(file);
    expect(t.readNew(10)).toMatchObject({ text: 'ab', hasMore: false });
    expect(t.hasUnread()).toBe(false);
    appendFileSync(file, Buffer.from([0xad]));
    expect(t.hasUnread()).toBe(true);
    expect(t.readNew(10)).toMatchObject({ text: '中', hasMore: false });
  });

  it('文件不存在：不抛，读为空且无未读', () => {
    const file = join(dir, 'missing.log');
    const t = createFileTail(file);
    expect(() => t.hasUnread()).not.toThrow();
    expect(t.hasUnread()).toBe(false);
    expect(t.readNew(10)).toEqual({ text: '', hasMore: false, note: null });
  });

  it('文件被清零后游标复位并说明（整句）', () => {
    const file = join(dir, 'bg.log');
    writeFileSync(file, 'hello', 'utf8');
    const t = createFileTail(file);
    expect(t.readNew(5).text).toBe('hello');
    truncateSync(file, 0);
    writeFileSync(file, 'z', 'utf8');
    // note 与 text 来自同一次 readNew（说明跟着带回内容的读取交付）
    const r = t.readNew(10);
    expect(r.text).toBe('z');
    expect(r.note).toBe('（更早的输出超过滚动上限，已被清除）');
  });

  it('说明只交付一次：复位说明跟着第一次带回内容的读取，第二次是 null', () => {
    const file = join(dir, 'bg.log');
    writeFileSync(file, 'hello', 'utf8');
    const t = createFileTail(file);
    expect(t.readNew(5).text).toBe('hello');
    truncateSync(file, 0);
    writeFileSync(file, 'z', 'utf8');
    expect(t.readNew(10).note).toBe('（更早的输出超过滚动上限，已被清除）');
    expect(t.readNew(10).note).toBeNull();
  });

  it('无效字节（0xff）不把游标推过头，不误触发滚动上限复位', () => {
    const file = join(dir, 'bg.log');
    writeFileSync(file, Buffer.from([0xff, 0x68, 0x65, 0x6c, 0x6c, 0x6f])); // ff + "hello"
    const t = createFileTail(file);
    expect(t.readNew(10).text).toBe('\uFFFDhello');
    expect(t.readNew(10)).toEqual({ text: '', hasMore: false, note: null });
    expect(t.hasUnread()).toBe(false);
  });

  it('无效字节（0xff）不把游标推过头，后续字节不被跳过', () => {
    const file = join(dir, 'bg.log');
    writeFileSync(
      file,
      Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff]), Buffer.from('abcdefghijklmno', 'utf8')]),
    );
    const t = createFileTail(file);
    expect(t.readNew(5).text).toBe('\uFFFD'.repeat(5));
    expect(t.readNew(100).text).toBe('abcdefghijklmno');
    expect(t.hasUnread()).toBe(false);
  });

  it('detectWindow 读文件末尾，不把多字节字符截成半个；文件超过前沿余量（28 字节）时段首切在字符中间也不漏不脏', () => {
    // 30 字节 > 3*4+16=28 的前沿余量：段首真的切进字符中间（decodePrefix 解出
    // 段首替换符、被 takeLastUnits 裁掉）——短文件走不到这个分支
    const file = join(dir, 'bg.log');
    writeFileSync(file, '中文中文中文中文中文', 'utf8'); // 10 字（中文交替）× 3 字节 = 30 字节
    const t = createFileTail(file);
    // byteLen = min(30, 28)：段首丢「中」的前 2 字节，0xad 孤立续字节解出 1 个
    // 段首替换符，其后 9 个完整字（文中文中…文中）——替换符被 takeLastUnits 从
    // 前沿裁掉，窗口给出的是末尾 3 个完整字
    expect(t.detectWindow(3)).toBe('文中文');
  });

  it('hasUnread 对「字节数完整但值非法」的 3 字节尾判为可交付（探测窗口 4 码元；2 码元会漏报）', () => {
    // ed a0 80 是非法三字节序列（编码了代理码点），Node 的 StringDecoder 解出 3 个
    // 替换符；2 码元窗口「放不下」→ consumed=0 → 漏报成「没有可交付的完整字符」，
    // 这 3 个替换符在后续输出到来前对轮询方不可见。窗口取 4 才覆盖 ≤3 字节残尾
    // 任何解出结果的码元数。
    const file = join(dir, 'bg-bad-tail.log');
    writeFileSync(file, Buffer.from([0xed, 0xa0, 0x80]));
    const t = createFileTail(file);
    expect(t.hasUnread()).toBe(true);
    expect(t.readNew(10240).text).toBe('\uFFFD\uFFFD\uFFFD');
    expect(t.hasUnread()).toBe(false);
  });

  itEacc('读日志出错（EACCES）不再被吞成「没有新输出」：hasUnread 为 false、readNew 空、error() 给出错误码；权限恢复后自愈', () => {
    const file = join(dir, 'bg.log');
    writeFileSync(file, 'hello', 'utf8');
    const t = createFileTail(file);
    chmodSync(file, 0o000);
    try {
      // 读不到就没有可交付（false 与空读取不再互相矛盾——错误经 error() 浮出来）
      expect(t.hasUnread()).toBe(false);
      expect(t.readNew(10)).toEqual({ text: '', hasMore: false, note: null });
      expect(t.error()).toBe('EACCES');
      // 自愈：权限恢复后下一次探测（hasUnread）成功、错误记录被清，照常可读
      chmodSync(file, 0o644);
      expect(t.hasUnread()).toBe(true);
      expect(t.error()).toBeNull();
      expect(t.readNew(10).text).toBe('hello');
    } finally {
      chmodSync(file, 0o644); // 断言失败中断时也要保 afterEach 能删目录
    }
  });

  it('文件不在（ENOENT）不算错误：error() 为 null', () => {
    const t = createFileTail(join(dir, 'missing.log'));
    expect(t.hasUnread()).toBe(false);
    expect(t.readNew(10)).toEqual({ text: '', hasMore: false, note: null });
    expect(t.error()).toBeNull();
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
