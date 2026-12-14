// electron/tests/files/file-io/index.test.ts
//
// FileIo 主进程单例与默认通道同步（Task 6）：单例同一性、direct/proxy 通道
// 设定、teardown 复位。全用例零 DB——设置以 raw 注入（syncFileIoDefaults(raw?)）。
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __closeFileIoForTest,
  getFileIoService,
  syncFileIoDefaults,
} from '../../../src/main/files/file-io/index';
import {
  __resetFileIndexManagerForTest,
  getFileIndexManager,
} from '../../../src/main/files/index/file-index-manager';
import { getDefaultContentIoForTest } from '../../../src/main/files/workspace-fs';
import { DirectContentIo, ProxyContentIo } from '../../../src/main/files/file-io/content-io';

afterEach(async () => {
  __closeFileIoForTest();
  await __resetFileIndexManagerForTest();
});

describe('FileIo 单例与默认通道同步', () => {
  it('getFileIoService 返回同一实例', () => {
    expect(getFileIoService()).toBe(getFileIoService());
  });

  it('direct 设置 → 默认通道为 DirectContentIo 且同步 FileIndexManager 模式为 direct', () => {
    const spy = vi.spyOn(getFileIndexManager(), 'setFileIoMode');
    syncFileIoDefaults({ mode: 'direct' });
    expect(getDefaultContentIoForTest()).toBeInstanceOf(DirectContentIo);
    expect(spy).toHaveBeenCalledWith('direct');
  });

  it('proxy 设置 → 默认通道为 ProxyContentIo（包住单例）且同步 FileIndexManager 模式为 proxy', () => {
    const spy = vi.spyOn(getFileIndexManager(), 'setFileIoMode');
    syncFileIoDefaults({ mode: 'proxy' });
    expect(getDefaultContentIoForTest()).toBeInstanceOf(ProxyContentIo);
    expect(spy).toHaveBeenCalledWith('proxy');
  });

  it('__closeFileIoForTest 清空单例与默认通道', () => {
    const first = getFileIoService();
    __closeFileIoForTest();
    expect(getFileIoService()).not.toBe(first);
  });
});
