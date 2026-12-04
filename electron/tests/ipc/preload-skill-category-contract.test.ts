// electron/tests/ipc/preload-skill-category-contract.test.ts
//
// 技能分类 / 内容 / 定位三通道的跨进程契约锁（技能库界面优化设计 2026-12-04 任务 6）。
//
// 做法与同目录 preload-oauth-channel-contract.test.ts 一致：不起真 Electron，读取
// 两份源码机械比对。preload 运行于 sandbox（window.ts sandbox: true），不能运行时
// 导入主进程模块——通道名与参数位置只能在 preload 与主进程 handler 各写一份，任何
// 一端单独改名 / 调换参数顺序都必须让本测试变红。
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const NEW_CHANNELS = [
  'resource:setSkillCategory',
  'resource:getSkillContent',
  'resource:revealSkillInFolder',
] as const;

function read(rel: string): string {
  return fs.readFileSync(path.join(__dirname, '../../..', rel), 'utf-8');
}

/** 截出主进程 handler 的形参表：`ipcMain.handle('channel', async (_evt, …))` */
function mainParams(channel: string): string[] {
  const src = read('electron/src/main/resource/ipc.handlers.ts');
  const match = src.match(
    new RegExp(`ipcMain\\.handle\\(\\s*'${channel}'\\s*,\\s*(?:async\\s*)?\\(([^)]*)\\)`),
  );
  if (!match) throw new Error(`主进程源码里没有 ${channel} 的 handler`);
  return match[1]!
    .split(',')
    .map((decl) => decl.trim())
    .filter((decl) => decl !== '');
}

/** 形参名：`id: string` / `category?: string | null` → `id` / `category` */
function paramName(decl: string): string {
  return decl.split(':')[0]!.trim().replace(/\?$/, '');
}

/** 截出 preload 里 `invoke('channel', …)` 的实参表（括号配对扫描，实参可含 new Uint8Array(buffer)） */
function preloadArgs(channel: string): string[] {
  const src = read('electron/src/preload/index.ts');
  const marker = `'${channel}'`;
  const start = src.indexOf(marker);
  if (start < 0) throw new Error(`preload 源码里没有 ${channel} 的 invoke`);
  let depth = 0;
  let end = -1;
  for (let i = start + marker.length; i < src.length; i += 1) {
    const ch = src[i]!;
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      if (depth === 0) {
        end = i;
        break;
      }
      depth -= 1;
    }
  }
  if (end < 0) throw new Error(`preload 里 ${channel} 的 invoke 调用没有闭合`);
  return splitTopLevel(src.slice(start + marker.length, end));
}

/** 按顶层逗号切分实参（括号 / 方括号 / 花括号内的逗号不切） */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part !== '');
}

describe('技能分类 / 内容 / 定位三通道跨进程契约', () => {
  it('三条新通道在 preload 与主进程 handler 两侧都注册，通道名逐字一致', () => {
    const handlerSrc = read('electron/src/main/resource/ipc.handlers.ts');
    const preloadSrc = read('electron/src/preload/index.ts');
    for (const channel of NEW_CHANNELS) {
      expect(handlerSrc).toContain(`'${channel}'`);
      expect(preloadSrc).toContain(`'${channel}'`);
    }
  });

  it('参数位置两侧对齐（preload 实参序 === handler 形参序，去掉 _evt）', () => {
    for (const channel of NEW_CHANNELS) {
      const handlerNames = mainParams(channel).slice(1).map(paramName);
      expect(preloadArgs(channel), channel).toEqual(handlerNames);
    }
  });

  it('既有创建入口的可选分类参数位置两侧一致（uploadSkill 第三参 / importGitRepoSkills 第二参）', () => {
    const uploadHandler = mainParams('resource:uploadSkill').slice(1).map(paramName);
    expect(uploadHandler).toEqual(['data', 'filename', 'category']);
    const uploadArgs = preloadArgs('resource:uploadSkill');
    expect(uploadArgs).toHaveLength(3);
    expect(uploadArgs[2]).toBe('category');

    const importHandler = mainParams('resource:importGitRepoSkills').slice(1).map(paramName);
    expect(importHandler).toEqual(['importId', 'category']);
    expect(preloadArgs('resource:importGitRepoSkills')).toEqual(['importId', 'category']);
  });

  it('renderer 类型面声明三个方法与 SkillContent（逐字段与主进程同形）', () => {
    const types = read('renderer/src/ipc/types.d.ts');
    expect(types).toContain(
      'setSkillCategory(id: string, category: string | null): Promise<void>',
    );
    expect(types).toContain('getSkillContent(id: string): Promise<SkillContent>');
    expect(types).toContain('revealSkillInFolder(id: string): Promise<{ ok: true }>');
    expect(types).toContain('interface SkillContent');
    expect(types).toContain('frontmatter: SkillFrontmatter | null;');
    expect(types).toContain('files: Array<{ path: string; size: number }>;');
    expect(types).toContain('filesTruncated: boolean;');
    expect(types).toContain('allowedTools?: string[];');
    expect(types).toContain('tags?: string[];');
  });
});
