// electron/tests/journal/journal-root.test.ts
//
// removeJournalRoot 的行为锁（设计 2026-12-19 工作空间删除收尾 §5.2 ③ 第 3 步）：
// 工作空间删除后，它的变更日志快照目录 <userData>/journal/<workspaceId>/ 整个删掉。
//
// 夹具：AP_USER_DATA_DIR 指向本文件级临时目录（beforeEach 建、afterEach 删并清 env），
// 不建库——本函数只动文件系统，不调 runMigrations / getDb。走真实文件系统：
// 「删到哪一层」「别的空间还在不在」只有真 rmSync 说得清，mock fs 会把越界删除
// 掩盖成绿（momo-test-rules 铁律 1 + 5）；唯一的 fs 桩是跨平台的「rmSync 抛错」
// 兜底用例（Windows / root 下造不出真实的权限失败）。
//
// 断言清单：
//   1) 只删该空间那一层目录（含 objects 之外的内容）；别的空间、journal 根下的其它
//      条目、journal 根本身都不动；删完再删返回 false
//   2) 目录不存在返回 false、不抛、不顺手建目录
//   3) 工作空间 id 含路径分隔符时拒绝（防目录穿越）——journal 根的上级无变化
//   4) 白名单边界：空串 / 单个点号（拼出来是 journal 根——全部空间的快照）、
//      上级目录（拼出来是 <userData> 本身）、下级分隔符、反斜杠、空格一律拒绝
//   5) 删除失败（真实只读目录 → rmSync 抛错；跨平台桩）返回 false、只 warn、不向外抛
//      （后收尾段尽力而为，失败不能反过来打断工作空间删除）

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { removeJournalRoot, resolveJournalRoot } from '../../src/main/journal/store';
import { logger } from '../../src/main/logger';

const tmpRoot = path.join(os.tmpdir(), `ap-journal-root-${process.pid}-${Date.now()}`);

/** journal 根：<userData>/journal（独立手拼——被测函数的目标路径由它自己拼，断言不借它的手） */
const journalRoot = (): string => path.join(tmpRoot, 'journal');
/** 某空间的快照目录：<journal>/<workspaceId> */
const wsDir = (workspaceId: string): string => path.join(journalRoot(), workspaceId);

/** 在 <journal>/<ws>/objects/ab/ 下写一个 blob 文件。路径经生产的 resolveJournalRoot 取——
 *  写入口（store.writeBlob）与本函数的删除目标必须指向同一棵树，这里把两者对上 */
function writeBlobFile(workspaceId: string): string {
  const file = path.join(resolveJournalRoot(workspaceId), 'ab', 'abc');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'blob');
  return file;
}

/** 递归列出 root 下的全部相对路径（目录带尾斜杠）——「前后无变化」对比用 */
function listTree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const relPath = rel === '' ? name : `${rel}/${name}`;
      if (fs.statSync(full).isDirectory()) {
        out.push(`${relPath}/`);
        walk(full, relPath);
      } else {
        out.push(relPath);
      }
    }
  };
  walk(root, '');
  return out;
}

/** EACCES / EPERM 语义在本环境不可造（Windows 无完整 POSIX 权限位、root 越权写）——
 *  真实只读目录的失败夹具跳过，改由跨平台桩用例覆盖 */
const eaccUnproducible =
  process.platform === 'win32' ||
  (typeof process.getuid === 'function' && process.getuid() === 0);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('removeJournalRoot：按工作空间删整个变更日志快照目录', () => {
  it('removeJournalRoot：删掉该空间的整个快照目录，别的空间的与 journal 根下其它内容不动', () => {
    writeBlobFile('ws-a');
    const blobB = writeBlobFile('ws-b');
    // 空间目录下 objects 之外的内容一并属于这个空间（整层删，不是只清 objects）
    fs.writeFileSync(path.join(wsDir('ws-a'), 'beside-objects.txt'), 'x');
    // journal 根下与空间目录平级的其它条目（配额计量会扫整个 journal 根）
    const sibling = path.join(journalRoot(), 'not-a-workspace.txt');
    fs.writeFileSync(sibling, 'keep me');

    expect(removeJournalRoot('ws-a')).toBe(true);

    expect(fs.existsSync(wsDir('ws-a'))).toBe(false); // 整个空间目录没了（含 beside-objects.txt）
    expect(fs.existsSync(blobB)).toBe(true); // 别的空间的 blob 还在
    expect(fs.readFileSync(blobB, 'utf-8')).toBe('blob');
    expect(fs.readFileSync(sibling, 'utf-8')).toBe('keep me'); // journal 根下的其它条目不动
    expect(fs.existsSync(journalRoot())).toBe(true); // journal 根本身保留

    // 删完再删：目录已不在 → false、不抛
    expect(() => removeJournalRoot('ws-a')).not.toThrow();
    expect(removeJournalRoot('ws-a')).toBe(false);
  });

  it('removeJournalRoot：目录不存在返回 false、不抛错', () => {
    // 形态一：整个 journal 根都不存在（从没记过账）
    expect(fs.existsSync(journalRoot())).toBe(false);
    expect(() => removeJournalRoot('ws-a')).not.toThrow();
    expect(removeJournalRoot('ws-a')).toBe(false);
    expect(fs.existsSync(journalRoot())).toBe(false); // 不顺手把目录建出来

    // 形态二：journal 根在（别的空间记过账）、该空间的目录不在
    const blobB = writeBlobFile('ws-b');
    expect(() => removeJournalRoot('ws-a')).not.toThrow();
    expect(removeJournalRoot('ws-a')).toBe(false);
    expect(fs.existsSync(wsDir('ws-a'))).toBe(false);
    expect(fs.existsSync(blobB)).toBe(true);
  });

  it('removeJournalRoot：工作空间 id 含路径分隔符时拒绝（防目录穿越）', () => {
    writeBlobFile('ws-b');
    // 越界目标：<userData>/x——'../x' 若被拼进路径，删的就是它
    const outside = path.join(tmpRoot, 'x');
    fs.mkdirSync(path.join(outside, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'nested', 'keep.txt'), 'keep me');
    // 夹具自检：不做校验直接拼路径时，'../x' 确实落在 journal 根之外
    expect(path.join(journalRoot(), '..', 'x')).toBe(outside);
    const before = listTree(tmpRoot); // 前列一次

    expect(removeJournalRoot('../x')).toBe(false);

    expect(listTree(tmpRoot)).toEqual(before); // 后列一次：journal 根的上级无变化
    expect(fs.readFileSync(path.join(outside, 'nested', 'keep.txt'), 'utf-8')).toBe('keep me');
    expect(fs.existsSync(wsDir('ws-b'))).toBe(true);
    // 对照：同一夹具下合法 id 真删——上面的 false 是拒绝，不是夹具删不动
    expect(removeJournalRoot('ws-b')).toBe(true);
    expect(fs.existsSync(wsDir('ws-b'))).toBe(false);
  });

  // 最危险的两个：空串与单个点号拼出来就是 journal 根（全部空间的快照），
  // 上级目录拼出来是 <userData> 本身——白名单的「至少一位」「不含点」就是防它们
  it.each([
    ['空串', ''],
    ['单个点号', '.'],
    ['上级目录', '..'],
    ['下级路径', 'ws-a/objects'],
    ['反斜杠（Windows 路径分隔符）', 'ws-a\\objects'],
    ['含空格', 'ws a'],
  ])('removeJournalRoot：不满足白名单的 id（%s）一律拒绝，磁盘无变化', (_label, badId) => {
    writeBlobFile('ws-a');
    writeBlobFile('ws-b');
    fs.writeFileSync(path.join(tmpRoot, 'state.db'), 'not really a db');
    // 「不校验直接拼路径」会落到的那一处也放上东西——去掉校验时这一处真会被删，
    // 每个坏 id 在每个平台上都红得起来（否则反斜杠 / 空格在 POSIX 上只是「路径不存在」）
    const unguarded = path.join(journalRoot(), badId, 'would-be-deleted.txt');
    fs.mkdirSync(path.dirname(unguarded), { recursive: true });
    fs.writeFileSync(unguarded, 'keep me');
    const before = listTree(tmpRoot);

    expect(removeJournalRoot(badId)).toBe(false);

    expect(listTree(tmpRoot)).toEqual(before);
    expect(fs.readFileSync(unguarded, 'utf-8')).toBe('keep me');
  });

  it.skipIf(eaccUnproducible)(
    'removeJournalRoot：目录删不掉（内含文件的目录只读，rmSync 抛错）→ 返回 false、只 warn、不向外抛',
    () => {
      writeBlobFile('ws-a');
      // 只锁空间目录本身：里面的 objects/ab 可删，但 objects 这一层的删除要写父目录 → 被拒
      fs.chmodSync(wsDir('ws-a'), 0o555);
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      try {
        let result: boolean | undefined;
        expect(() => {
          result = removeJournalRoot('ws-a');
        }).not.toThrow();
        expect(result).toBe(false);
        // 返回 false = 目录确实还在（没有被报成已删）
        expect(fs.existsSync(wsDir('ws-a'))).toBe(true);
        // 失败 warn 留痕：带工作空间 id 与错误（错误码随平台 / rmSync 内部次序而异，只锁非空）
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy.mock.calls[0]?.[1]).toMatchObject({
          workspaceId: 'ws-a',
          error: expect.stringMatching(/\S/),
        });
      } finally {
        warnSpy.mockRestore();
        fs.chmodSync(wsDir('ws-a'), 0o755); // 权限改回去，afterEach 才能删掉临时目录
      }
    },
  );

  it('removeJournalRoot：rmSync 抛错（跨平台桩——Windows / root 下造不出真实的权限失败）→ 返回 false、只 warn、不向外抛', () => {
    writeBlobFile('ws-a');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    // 仿真真实错误形状：rmSync 抛的是带 code 的 ErrnoException
    const rmSpy = vi.spyOn(fs, 'rmSync').mockImplementation(() => {
      throw Object.assign(new Error(`EACCES: permission denied, rm '${wsDir('ws-a')}'`), {
        code: 'EACCES',
      });
    });
    try {
      let result: boolean | undefined;
      expect(() => {
        result = removeJournalRoot('ws-a');
      }).not.toThrow();
      expect(result).toBe(false);
      // 删除调用只落在该空间的目录上（不是 journal 根、不是 userData）
      expect(rmSpy).toHaveBeenCalledTimes(1);
      expect(rmSpy.mock.calls[0]?.[0]).toBe(wsDir('ws-a'));
      expect(fs.existsSync(wsDir('ws-a'))).toBe(true);
      // 失败 warn 留痕：带工作空间 id 与错误
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[1]).toMatchObject({
        workspaceId: 'ws-a',
        error: expect.stringMatching(/EACCES/),
      });
    } finally {
      rmSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});
